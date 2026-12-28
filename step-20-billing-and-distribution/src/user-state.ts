import { DurableObject, exports } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";
import { logFailure, toolError } from "./tool-result";

// Per-user state (step 11): one UserState Durable Object for each signed-in
// user in each company, holding what must survive between tool calls and be
// exactly right: the user's draft order and their count of recent write
// calls (the rate limit).
//
// Why a Durable Object, and not the places we already have:
// - Not the Worker's memory. The next tool call may reach another copy of the
//   Worker (book lesson 17.4), and the /mcp handler builds a fresh MCP server
//   for every request on purpose (src/index.ts).
// - Not Workers KV. KV can be up to a minute stale, so two quick calls could
//   both read an old count and both get past the limit.
// - Not Neon. A half-built draft isn't a business record, and a counter
//   written on every call would load the database for no reason.
// Every request for one name reaches the same single object, which runs one
// thing at a time, so its reads and writes are strongly consistent.
//
// The object holds state only. It never talks to Neon: names, prices and
// whether a product belongs to the company always come from the database,
// read by the tool under row-level security.

// ------------------------------------------------------------ the draft

// One line of a draft: a product and how many. IDs only: the product's name
// and price are read from Neon when the draft is shown or submitted.
export interface DraftLine {
  product_id: number;
  quantity: number;
}

export interface Draft {
  customer_id: number | null;
  // null: the order is dated the day it is submitted.
  order_date: string | null;
  lines: DraftLine[];
  // Goes up on every change, so a submit can tell whether the draft changed.
  version: number;
  // When the draft last changed (ms since 1970), or null if there is none.
  updated_at: number | null;
}

// What add_to_draft changes. A field left out stays as it is. A line SETS
// its product's quantity; quantity 0 takes the product off the draft.
export interface DraftChange {
  customer_id?: number;
  order_date?: string | null;
  lines?: DraftLine[];
}

// Why the object refused. Plain values, not exceptions: an exception thrown
// across RPC reaches the Worker without its stack, and these are expected
// outcomes the tool turns into a clear message.
export type DraftRefusal = "submitting" | "too_many_lines" | "empty" | "no_customer";
export type DraftResult = { ok: true; draft: Draft } | { ok: false; reason: DraftRefusal };

// The most lines a draft may hold: the same as create_order.
export const MAX_DRAFT_LINES = 20;

// How long a submit holds the draft. Saving an order takes a second or two;
// if the Worker dies halfway, the lock opens by itself after this.
export const SUBMIT_LOCK_MS = 2 * 60_000;

// A draft nobody has changed for this long is cleared by the object's alarm,
// so a forgotten half-built order doesn't sit there for ever.
export const DRAFT_TTL_MS = 24 * 60 * 60_000;

const EMPTY: Draft = { customer_id: null, order_date: null, lines: [], version: 0, updated_at: null };

// ------------------------------------------------------- the rate limit

// At most WRITE_LIMIT write-tool calls per user in any WRITE_WINDOW_MS: a
// sliding window, so there is no moment (such as the start of a minute) when
// a burst of 40 can slip through as 20 + 20.
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;

export type WriteSlot = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };

// Step 16: limits on reading too, per user, in the same sliding window. A
// read is cheap one at a time, but a script calling in a loop can spend the
// whole free allowance (Workers AI, Neon, Hyperdrive) for every company.
// Three kinds, each counted on its own:
// - read: every read-only tool (list_orders, get_sales_summary and the rest);
// - search: the two tools that call Workers AI for an embedding
//   (search_sales_policy, find_products), the most costly reads;
// - poll: events/poll and tasks/get, which clients call on a timer.
export const READ_LIMITS = { read: 60, search: 20, poll: 60 } as const;
export type ReadKind = keyof typeof READ_LIMITS;

export class UserState extends DurableObject<Env> {
  // True once the alarm has emptied this object's storage (deleteAll also
  // drops the tables), so the next call makes them again first.
  private tablesGone = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Each object has its own private SQLite database. The tables are made
    // once per object, before it answers its first call: blockConcurrencyWhile
    // holds every other call until this has finished.
    ctx.blockConcurrencyWhile(async () => this.createTables());
  }

  private createTables(): void {
    const sql = this.ctx.storage.sql;
    // The draft order: at most one row (id is always 1). version goes up on
    // every change, so a submit can tell whether the draft changed while the
    // order was being saved. submitting_since is set while a submit is in
    // progress, so a second submit at the same moment is refused.
    sql.exec(`
      CREATE TABLE IF NOT EXISTS draft (
        id               INTEGER PRIMARY KEY CHECK (id = 1),
        customer_id      INTEGER,
        order_date       TEXT,
        version          INTEGER NOT NULL DEFAULT 0,
        updated_at       INTEGER NOT NULL,
        submitting_since INTEGER
      )`);
    // The draft's lines: one row per product, so a product can't be on the
    // draft twice.
    sql.exec(`
      CREATE TABLE IF NOT EXISTS draft_lines (
        product_id INTEGER PRIMARY KEY,
        quantity   INTEGER NOT NULL CHECK (quantity > 0)
      )`);
    // When this user's recent write-tool calls happened (milliseconds since
    // 1970), for the per-user rate limit.
    sql.exec(`CREATE TABLE IF NOT EXISTS write_calls (at INTEGER NOT NULL)`);
    // The same for reads (step 16), one row per call, with its kind.
    sql.exec(`CREATE TABLE IF NOT EXISTS read_calls (kind TEXT NOT NULL, at INTEGER NOT NULL)`);
    // Confirmations this user has already used (step 16, src/confirm.ts), kept
    // until they would have expired anyway, so none can act twice.
    sql.exec(`CREATE TABLE IF NOT EXISTS used_confirmations (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`);
  }

  // This object's SQLite database, with its tables in place.
  private get sql(): SqlStorage {
    if (this.tablesGone) {
      this.createTables();
      this.tablesGone = false;
    }
    return this.ctx.storage.sql;
  }

  // Each method below is called by a tool through RPC. The SQL in each one
  // runs with no await in between: every sql.exec is synchronous, and
  // statements with no await between them run as one atomic step, before any
  // other call to this object is let in. That is what makes two calls at the
  // same moment safe (two submits, a change during a submit). The only await
  // comes after that step: setting the object's alarm (scheduleCleanup).

  // The user's draft, or an empty one.
  getDraft(): Draft {
    return this.readDraft();
  }

  // Applies a change from add_to_draft. Refused while a submit holds the
  // draft, so a line added at that moment can't be lost or ordered twice.
  // Every change moves the draft's clean-up alarm to 24 hours from now.
  async setDraft(change: DraftChange): Promise<DraftResult> {
    const now = Date.now();
    const sql = this.sql;
    if (this.isSubmitting(now)) return { ok: false, reason: "submitting" };

    // Work out the new lines first, and refuse before writing anything.
    const lines = new Map(this.readDraft().lines.map((l) => [l.product_id, l.quantity]));
    for (const line of change.lines ?? []) {
      if (line.quantity > 0) lines.set(line.product_id, line.quantity);
      else lines.delete(line.product_id);
    }
    if (lines.size > MAX_DRAFT_LINES) return { ok: false, reason: "too_many_lines" };

    sql.exec(
      `INSERT INTO draft (id, version, updated_at) VALUES (1, 0, ?)
       ON CONFLICT (id) DO NOTHING`,
      now,
    );
    if (change.customer_id !== undefined) sql.exec("UPDATE draft SET customer_id = ? WHERE id = 1", change.customer_id);
    if (change.order_date !== undefined) sql.exec("UPDATE draft SET order_date = ? WHERE id = 1", change.order_date);
    sql.exec("DELETE FROM draft_lines");
    for (const [productId, quantity] of lines) {
      sql.exec("INSERT INTO draft_lines (product_id, quantity) VALUES (?, ?)", productId, quantity);
    }
    sql.exec("UPDATE draft SET version = version + 1, updated_at = ? WHERE id = 1", now);
    const draft = this.readDraft();
    await this.scheduleCleanup();
    return { ok: true, draft };
  }

  // Deletes the draft (clear_draft). Refused while a submit holds it.
  async clearDraft(): Promise<{ ok: true } | { ok: false; reason: "submitting" }> {
    if (this.isSubmitting(Date.now())) return { ok: false, reason: "submitting" };
    this.deleteDraft();
    await this.scheduleCleanup();
    return { ok: true };
  }

  // The first half of submit_draft: checks the draft can become an order,
  // then holds it (submitting_since) and hands back a copy. A second submit
  // at the same moment finds it held and is refused, so one draft can't
  // become two orders.
  beginSubmit(): DraftResult {
    const now = Date.now();
    if (this.isSubmitting(now)) return { ok: false, reason: "submitting" };
    const draft = this.readDraft();
    if (draft.lines.length === 0) return { ok: false, reason: "empty" };
    if (draft.customer_id === null) return { ok: false, reason: "no_customer" };
    this.sql.exec("UPDATE draft SET submitting_since = ? WHERE id = 1", now);
    return { ok: true, draft };
  }

  // The second half, once the order is saved in Neon: deletes the draft, but
  // only if it is still the version that was submitted. Returns whether it
  // was deleted.
  async finishSubmit(version: number): Promise<boolean> {
    const draft = this.readDraft();
    if (draft.version !== version) {
      this.sql.exec("UPDATE draft SET submitting_since = NULL WHERE id = 1");
      return false;
    }
    this.deleteDraft();
    await this.scheduleCleanup();
    return true;
  }

  // When the order could not be saved: lets go of the draft, unchanged, so the
  // user can fix it and submit again.
  abortSubmit(version: number): void {
    this.sql.exec("UPDATE draft SET submitting_since = NULL WHERE id = 1 AND version = ?", version);
  }

  // Counts one write-tool call against the user's limit, or refuses it.
  // Forget, count, decide and record happen with no await in between, so
  // they are one atomic step: 25 calls arriving at the same moment are let
  // in one at a time, and exactly 20 get a slot. (Cloudflare's rate-limiting
  // binding can't promise that: its counts are approximate and per location.)
  async takeWriteSlot(): Promise<WriteSlot> {
    const now = Date.now();
    const sql = this.sql;
    sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    const { n, oldest } = sql.exec<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(at) AS oldest FROM write_calls").one();
    if (n >= WRITE_LIMIT) {
      // A slot frees up when the oldest call in the window leaves it.
      const waitMs = (oldest ?? now) + WRITE_WINDOW_MS - now;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
    }
    sql.exec("INSERT INTO write_calls (at) VALUES (?)", now);
    await this.scheduleCleanup();
    return { allowed: true, remaining: WRITE_LIMIT - n - 1 };
  }

  // The same sliding window for a read of one kind (step 16). Each kind has
  // its own count, so a client polling for events never uses up the
  // user's searches, and a burst of searches doesn't stop the polling.
  async takeReadSlot(kind: ReadKind): Promise<WriteSlot> {
    const now = Date.now();
    const limit = READ_LIMITS[kind];
    const sql = this.sql;
    sql.exec("DELETE FROM read_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    const { n, oldest } = sql
      .exec<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(at) AS oldest FROM read_calls WHERE kind = ?", kind)
      .one();
    if (n >= limit) {
      const waitMs = (oldest ?? now) + WRITE_WINDOW_MS - now;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) };
    }
    sql.exec("INSERT INTO read_calls (kind, at) VALUES (?, ?)", kind, now);
    await this.scheduleCleanup();
    return { allowed: true, remaining: limit - n - 1 };
  }

  // Marks a confirmation (src/confirm.ts) as used. True the first time, false
  // for every later try: the check and the insert are one atomic step, so two
  // calls with the same confirmation at the same moment can't both pass.
  async redeemConfirmation(nonce: string, expiresAt: number): Promise<boolean> {
    const sql = this.sql;
    sql.exec("DELETE FROM used_confirmations WHERE expires_at <= ?", Date.now());
    const seen = sql.exec<{ n: number }>("SELECT count(*) AS n FROM used_confirmations WHERE nonce = ?", nonce).one();
    if (seen.n > 0) return false;
    sql.exec("INSERT INTO used_confirmations (nonce, expires_at) VALUES (?, ?)", nonce, expiresAt);
    await this.scheduleCleanup();
    return true;
  }

  // ------------------------------------------------------------ the alarm

  // Runs when the object's alarm goes off, whether or not any request has
  // arrived: Cloudflare wakes the object just for this. It clears a draft
  // nobody has changed for DRAFT_TTL_MS and forgets write calls older than
  // the rate-limit window. If that leaves nothing, it deletes all of the
  // object's storage, so a user who has gone away costs nothing to keep.
  //
  // It is safe to run more than once (Cloudflare retries an alarm that
  // throws, and a test may run it twice): every step looks at what is stored
  // now and only removes what is already out of date.
  async alarm(): Promise<void> {
    const now = Date.now();
    const sql = this.sql;
    const draft = sql.exec<{ updated_at: number }>("SELECT updated_at FROM draft WHERE id = 1").toArray()[0];
    // A draft being submitted right now is left alone, however old: the
    // submit decides what happens to it. The next alarm looks again.
    if (draft && now - draft.updated_at >= DRAFT_TTL_MS && !this.isSubmitting(now)) this.deleteDraft();
    sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    sql.exec("DELETE FROM read_calls WHERE at <= ?", now - WRITE_WINDOW_MS);
    sql.exec("DELETE FROM used_confirmations WHERE expires_at <= ?", now);

    if (this.nextCleanupAt() !== null) {
      // Something is still here (a newer draft, recent calls): wake up again
      // when that is out of date.
      await this.scheduleCleanup();
      return;
    }
    // Nothing left: delete the alarm and all storage, tables included.
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.tablesGone = true;
  }

  // When this object next has something to clean up, or null if never:
  // a draft 24 hours after its last change (or, while a submit holds it,
  // once that lock has opened), otherwise the newest write call once it
  // has left the rate-limit window, or the last used confirmation once it
  // has expired, whichever is later.
  private nextCleanupAt(): number | null {
    const sql = this.sql;
    const draft = sql
      .exec<{ updated_at: number; since: number | null }>("SELECT updated_at, submitting_since AS since FROM draft WHERE id = 1")
      .toArray()[0];
    if (draft) {
      const expires = draft.updated_at + DRAFT_TTL_MS;
      return draft.since === null ? expires : Math.max(expires, draft.since + SUBMIT_LOCK_MS);
    }
    const { newest } = sql
      .exec<{ newest: number | null }>("SELECT max(at) AS newest FROM (SELECT at FROM write_calls UNION ALL SELECT at FROM read_calls)")
      .one();
    const { used } = sql.exec<{ used: number | null }>("SELECT max(expires_at) AS used FROM used_confirmations").one();
    const times = [newest === null ? null : newest + WRITE_WINDOW_MS, used].filter((t): t is number => t !== null);
    return times.length === 0 ? null : Math.max(...times);
  }

  // Sets the object's one alarm to the next clean-up, replacing any earlier
  // one, or deletes it if there is nothing to clean up. The time is worked
  // out and the alarm set in the same step as the change, so two calls can't
  // leave an alarm that belongs to an older state.
  private scheduleCleanup(): Promise<void> {
    const at = this.nextCleanupAt();
    return at === null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(at);
  }

  // ------------------------------------------------------------ helpers

  private readDraft(): Draft {
    const sql = this.sql;
    const row = sql
      .exec<{ customer_id: number | null; order_date: string | null; version: number; updated_at: number }>(
        "SELECT customer_id, order_date, version, updated_at FROM draft WHERE id = 1",
      )
      .toArray()[0];
    if (!row) return { ...EMPTY, lines: [] };
    const lines = sql.exec<{ product_id: number; quantity: number }>("SELECT product_id, quantity FROM draft_lines ORDER BY product_id").toArray();
    return { ...row, lines: lines.map((l) => ({ product_id: l.product_id, quantity: l.quantity })) };
  }

  // A submit holds the draft, and hasn't been holding it for too long.
  private isSubmitting(now: number): boolean {
    const row = this.sql.exec<{ since: number | null }>("SELECT submitting_since AS since FROM draft WHERE id = 1").toArray()[0];
    return row?.since != null && now - row.since < SUBMIT_LOCK_MS;
  }

  private deleteDraft(): void {
    this.sql.exec("DELETE FROM draft_lines");
    this.sql.exec("DELETE FROM draft");
  }
}

// The signed-in user's own UserState object.
//
// The name comes ONLY from the tenant context, which the /mcp route built from
// the verified token and the database (src/tenant.ts): "org:<orgId>:user:<userId>".
// It never comes from tool input, because the name IS the access check: a
// name a caller could choose would let them open someone else's draft. And
// the company is part of the name, so the same user ID in two companies (or
// one person in two companies) gets two separate objects.
//
// This is the only place that opens one (exports.UserState, this Worker's
// own class, declared in cloudflare.config.ts); tools call this
// function (test/user-state.test.ts checks that).
export function userStateOf(ctx: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return exports.UserState.getByName(tenantObjectName(ctx));
}

// The first line of every write tool (step 11): takes a slot from the user's
// rate limit, or returns the error to send back instead. A test lists every
// tool not marked readOnlyHint and checks each one calls this
// (test/rate-limit.test.ts), so a new write tool can't forget it.
//
// The limit is per user per company (the object's name), so one script
// can't flood the write tools, and one busy rep never slows anyone else down.
// If the object can't be reached, the call is refused too: a write never runs
// unchecked.
export async function checkWriteLimit(ctx: Pick<TenantContext, "orgId" | "userId">, tool: string) {
  let slot: WriteSlot;
  try {
    slot = await userStateOf(ctx).takeWriteSlot();
  } catch (error) {
    logFailure(`${tool} rate limit`, error);
    return toolError("Stockroom couldn't check your rate limit just now, so nothing was changed. Try the same call again in a moment.");
  }
  if (slot.allowed) return null;
  const s = slot.retryAfterSeconds;
  return toolError(
    `Rate limit reached: you have made ${WRITE_LIMIT} changes in the last minute, the most one user may make. Nothing was changed by this call. ` +
      `Wait ${s} second${s === 1 ? "" : "s"}, then make the same call again; don't retry before then. Reading tools (list_orders, view_draft and the others) still work.`,
  );
}

// The words every rate-limit refusal starts with, so the audit log
// (src/audit.ts) can tell a refusal from another error without guessing.
export const RATE_LIMITED = "Rate limit reached";

// The same check for reads (step 16), or the message to refuse with. Called
// for every read-only tool by guardCalls (src/call-guard.ts), so a new read
// tool can't forget it, and by events/poll and tasks/get. If the object can't
// be reached, the read still goes ahead: refusing every read because a counter
// is briefly away would hurt more than a short burst can.
export async function checkReadLimit(ctx: Pick<TenantContext, "orgId" | "userId">, kind: ReadKind, what: string): Promise<string | null> {
  let slot: WriteSlot;
  try {
    slot = await userStateOf(ctx).takeReadSlot(kind);
  } catch (error) {
    logFailure(`${what} read limit`, error);
    return null;
  }
  if (slot.allowed) return null;
  const s = slot.retryAfterSeconds;
  const which = { read: "reads", search: "searches", poll: "polls for events and tasks" }[kind];
  return (
    `${RATE_LIMITED}: you have made ${READ_LIMITS[kind]} ${which} in the last minute, the most one user may make. ` +
    `Wait ${s} second${s === 1 ? "" : "s"}, then make the same call again; don't retry before then.`
  );
}
