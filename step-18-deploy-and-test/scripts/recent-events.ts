// Shows the latest events in every tenant database, to confirm that an event
// you triggered was written (step 15). It reads the outbox directly, beside
// the server, so it tells you whether an event exists even if a client
// didn't show it.
//
//   npm run events:recent:production        the last 10 events in each database
//   npm run events:recent:production -- 25  the last 25
//
// It connects with the owner's connection strings in the git-ignored
// .env.step-18 (DATABASE_URL and TENANT_DATABASE_URL_<NAME>), which bypass
// row-level security, so it sees every company: run it only on your own
// machine. It prints hosts and company IDs, never a password, and only the
// payload fields that say what happened (no customer names).
//
// Whether an event was DELIVERED to a webhook is in the Worker's logs, as
// events.delivery lines: `npx cf workers tail learn-mcp-step-18`.

import { Client } from "pg";

const TENANT_KEY = /^TENANT_DATABASE_URL_([A-Z0-9_]{1,40})$/;

function targets(): { label: string; url: string }[] {
  const shared = process.env.DATABASE_URL;
  if (!shared?.startsWith("postgres")) throw new Error("DATABASE_URL is not set: see .env.step-18.");
  const dedicated = Object.entries(process.env).flatMap(([key, url]) => {
    const name = TENANT_KEY.exec(key)?.[1];
    return name && url ? [{ label: `HYPERDRIVE_${name}`, url }] : [];
  });
  return [{ label: "shared", url: shared }, ...dedicated];
}

type Row = { org_id: string; seq: string; name: string; occurred_at: Date; data: Record<string, unknown> };

// One line per event: what happened, never who bought it.
function describe(row: Row): string {
  const d = row.data;
  const money = (amount: unknown) => `${String(amount)}${d.currency ? ` ${String(d.currency)}` : ""}`;
  if (row.name === "order.created") return `${String(d.order_no)}, ${String(d.units)} units, ${money(d.order_total)}`;
  if (row.name === "sales.threshold_reached") return `${String(d.month)}: ${money(d.total)} >= target ${money(d.threshold)}, by ${String(d.order_no)}`;
  return "";
}

const limitArg = Number(process.argv[2] ?? 10);
const limit = Number.isInteger(limitArg) && limitArg > 0 && limitArg <= 100 ? limitArg : 10;

for (const target of targets()) {
  const client = new Client({ connectionString: target.url });
  await client.connect();
  try {
    console.log(`\n${target.label} (${new URL(target.url).host}): the last ${limit} events`);
    const { rows } = await client.query<Row>(
      `SELECT org_id, seq::text AS seq, name, occurred_at, data FROM event_outbox ORDER BY occurred_at DESC, seq DESC LIMIT $1`,
      [limit],
    );
    if (rows.length === 0) console.log("  (none yet)");
    for (const row of rows.reverse()) {
      console.log(`  ${row.occurred_at.toISOString()}  ${row.org_id}  #${row.seq}  ${row.name.padEnd(23)}  ${describe(row)}`);
    }
  } finally {
    await client.end();
  }
}
