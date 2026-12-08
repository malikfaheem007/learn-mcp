import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { companyForToken, needsCompanyPicker } from "../src/auth";
import { tenantKey } from "../src/tenant";
import { addMember, callTool, callWithToken, newIdentity, signedUp, textOf, tokenFor, tokenOf, type Identity } from "./helpers";
import { withOwner } from "./owner-db";

// The company tools (src/company-tools.ts): list_my_companies, the
// company's settings (Neon, cached in KV), and inviting and removing members
// (D1, through Better Auth's adapter), plus the company picker's rules
// (src/auth.ts).

// Adds an existing user to one more company, as accepting an invitation does.
async function alsoMemberOf(who: Identity, orgId: string, role: Identity["role"] = "member", name = "Second Company"): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(orgId, name, orgId, now),
    env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`).bind(
      crypto.randomUUID(),
      orgId,
      who.userId,
      role,
      now,
    ),
  ]);
}

// A browser on this server's pages: keeps its cookies between requests, and
// sends the Origin Better Auth checks on every POST that carries a cookie.
function browser() {
  const cookies = new Map<string, string>();
  return async (path: string, body?: unknown): Promise<Response> => {
    const headers = new Headers({ Host: "localhost", Origin: "http://localhost" });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (cookies.size > 0) headers.set("Cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await exports.default.fetch(
      new Request(`http://localhost${path}`, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    );
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair!.indexOf("=");
      cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return response;
  };
}

// Someone who creates an account on the /invitations page.
async function signUpInBrowser(email: string) {
  const send = browser();
  const res = await send("/api/auth/sign-up/email", { name: "Invited Person", email, password: "a-long-test-password" });
  expect(res.status, await res.clone().text()).toBe(200);
  const user = await env.DB.prepare("SELECT id FROM user WHERE email = ?").bind(email).first<{ id: string }>();
  return { send, userId: user!.id };
}

const verify = (email: string) => env.DB.prepare("UPDATE user SET emailVerified = 1 WHERE email = ?").bind(email).run();
const openInvitation = (orgId: string, email: string) =>
  env.DB.prepare("SELECT id, role, status, expiresAt FROM invitation WHERE organizationId = ? AND email = ?")
    .bind(orgId, email)
    .all<{ id: string; role: string; status: string; expiresAt: string }>();

// tools/list through the real /mcp route, to see the HTTP status.
const postMcp = (token: string) =>
  exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { Host: "localhost", Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );

// ------------------------------------------------------- list_my_companies

describe("list_my_companies", () => {
  it("lists every company of the caller, marks this connection's one, and says how to switch", async () => {
    const who = await signedUp("admin");
    const other = `org-${crypto.randomUUID()}`;
    await alsoMemberOf(who, other);
    const result = await callTool(who, "list_my_companies");
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(result.structuredContent?.companies).toEqual([
      { name: `Company ${who.orgId}`, role: "admin", current: true },
      { name: "Second Company", role: "member", current: false },
    ]);
    expect(String(result.structuredContent?.how_to_switch)).toMatch(/disconnect .* connect again/);
    // No company IDs reach the model. (The test company's NAME holds its
    // ID, so only the second company's ID can be checked.)
    expect(JSON.stringify(result)).not.toContain(other);
  });

  it("shows nobody else's companies", async () => {
    const one = await signedUp("admin");
    const two = await signedUp("admin");
    const shown = JSON.stringify(await callTool(one, "list_my_companies"));
    expect(shown).not.toContain(two.orgId);
  });
});

// -------------------------------------------------------- company settings

describe("company settings", () => {
  const full = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 50000 };

  it("has no default: a new company is told it has no settings yet", async () => {
    const result = await callTool(newIdentity("member"), "get_company_settings");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("no settings yet");
  });

  it("refuses a member's change (403) and changes nothing", async () => {
    const member = newIdentity("member");
    const result = await callTool(member, "update_company_settings", full);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Not allowed (403): only company admins can change company settings, and your role is "member"');
    expect(textOf(await callTool(member, "get_company_settings"))).toContain("no settings yet");
  });

  it("needs all three settings the first time, then takes one at a time", async () => {
    const admin = newIdentity("admin");
    const partial = await callTool(admin, "update_company_settings", { currency: "PKR" });
    expect(partial.isError).toBe(true);
    expect(textOf(partial)).toContain("Missing: fiscal_year_start_month, sales_threshold");

    expect((await callTool(admin, "update_company_settings", full)).isError).toBeFalsy();
    const changed = await callTool(admin, "update_company_settings", { sales_threshold: 75000.5 });
    expect(changed.structuredContent?.settings).toMatchObject({ ...full, sales_threshold: 75000.5 });
  });

  it("refuses values that aren't settings", async () => {
    const admin = newIdentity("admin");
    for (const bad of [{}, { currency: "usd" }, { currency: "DOLLARS" }, { fiscal_year_start_month: 13 }, { sales_threshold: -1 }, { sales_threshold: 1.234 }]) {
      expect((await callTool(admin, "update_company_settings", bad)).isError, JSON.stringify(bad)).toBe(true);
    }
  });

  it("caches a company's settings in KV under org:<orgId>:settings, and clears the entry when they change", async () => {
    const admin = newIdentity("admin");
    const key = tenantKey(admin, "settings");
    expect(key).toBe(`org:${admin.orgId}:settings`);
    await callTool(admin, "update_company_settings", full);
    expect(await env.CACHE.get(key)).toBeNull();

    await callTool(admin, "get_company_settings");
    expect(await env.CACHE.get(key, "json")).toMatchObject(full);

    await callTool(admin, "update_company_settings", { currency: "AED" });
    // Cleared by the update, so the next read can't be the old value.
    expect(await env.CACHE.get(key)).toBeNull();
    expect((await callTool(admin, "get_company_settings")).structuredContent?.settings).toMatchObject({ currency: "AED" });
  });

  it("never serves one company's cached settings to another", async () => {
    const a = newIdentity("admin");
    const b = newIdentity("admin");
    await callTool(a, "update_company_settings", full);
    await callTool(a, "get_company_settings"); // now cached under A's key
    expect(textOf(await callTool(b, "get_company_settings"))).toContain("no settings yet");
  });

  it("ignores a cache entry that isn't valid settings, and reads the database instead", async () => {
    const admin = newIdentity("admin");
    await callTool(admin, "update_company_settings", full);
    await env.CACHE.put(tenantKey(admin, "settings"), JSON.stringify({ currency: "<script>" }));
    expect((await callTool(admin, "get_company_settings")).structuredContent?.settings).toMatchObject(full);
  });

  it("keeps a dedicated company's settings in its own database", async () => {
    const admin: Identity = { ...newIdentity("admin"), tier: "dedicated", database: "HYPERDRIVE_RETAIL" };
    expect((await callTool(admin, "update_company_settings", full)).isError).toBeFalsy();
    const count = (url: string) =>
      withOwner(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM company_settings WHERE org_id = $1", [admin.orgId])).rows[0]?.n, url);
    expect(await count(env.TEST_DEDICATED_OWNER_DATABASE_URL)).toBe(1);
    expect(await count(env.TEST_OWNER_DATABASE_URL)).toBe(0);
  });
});

// ------------------------------------------ inviting, accepting, removing

describe("invite_member", () => {
  it("is for admins only (403)", async () => {
    const member = await signedUp("member");
    const result = await callTool(member, "invite_member", { email: "x@example.com" });
    expect(textOf(result)).toContain("Not allowed (403): only company admins can invite people");
  });

  it("creates one open invitation, and renews it when the same address is invited again", async () => {
    const admin = await signedUp("admin");
    const email = `New.Person-${crypto.randomUUID()}@Example.com`;
    const first = await callTool(admin, "invite_member", { email });
    expect(first.isError, textOf(first)).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ email: email.toLowerCase(), role: "member", status: "invited", accept_link: "http://localhost/invitations" });

    const again = await callTool(admin, "invite_member", { email, role: "admin" });
    expect(again.structuredContent).toMatchObject({ role: "admin", status: "invitation renewed" });

    const { results } = await openInvitation(admin.orgId, email.toLowerCase());
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ role: "admin", status: "pending" });
    const days = (new Date(results[0]!.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(1.9);
    expect(days).toBeLessThanOrEqual(2);
  });

  it("refuses someone who is already a member, and anything that isn't one email address", async () => {
    const admin = await signedUp("admin");
    expect(textOf(await callTool(admin, "invite_member", { email: `${admin.userId}@example.com` }))).toContain("already a member");
    for (const email of ["not-an-email", "a@b.com, c@d.com", "x'@example.com"]) {
      expect((await callTool(admin, "invite_member", { email })).isError, email).toBe(true);
    }
  });
});

describe("an invitation, from invite to removal", () => {
  it("is accepted only by its own address once verified, gives access, and removal takes it away on the next call", { timeout: 120_000 }, async () => {
    const admin = await signedUp("admin");
    const email = `invitee-${crypto.randomUUID()}@example.com`;
    expect((await callTool(admin, "invite_member", { email })).isError).toBeFalsy();
    const [invitation] = (await openInvitation(admin.orgId, email)).results;

    // Someone else, signed in with another (verified) address, can't take it.
    const stranger = await signUpInBrowser(`stranger-${crypto.randomUUID()}@example.com`);
    await env.DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(stranger.userId).run();
    expect((await stranger.send("/api/auth/organization/accept-invitation", { invitationId: invitation!.id })).status).toBe(403);

    // The invitee, but with an address nobody has verified: refused too.
    const invitee = await signUpInBrowser(email);
    const unverified = await invitee.send("/api/auth/organization/accept-invitation", { invitationId: invitation!.id });
    expect(unverified.status).toBe(403);
    expect(await unverified.text()).toMatch(/verif/i);

    // Once the operator has verified it (npm run user:verify-email): accepted.
    await verify(email);
    const accepted = await invitee.send("/api/auth/organization/accept-invitation", { invitationId: invitation!.id });
    expect(accepted.status, await accepted.clone().text()).toBe(200);

    // Their token for the company works, and they see both their companies.
    const token = await tokenFor({ sub: invitee.userId, org_id: admin.orgId });
    const companies = await callWithToken(token, "list_my_companies");
    expect(companies.isError, textOf(companies)).toBeFalsy();
    expect(companies.structuredContent?.companies).toHaveLength(2);

    // remove_member: first only a preview, which changes nothing.
    const preview = await callTool(admin, "remove_member", { email });
    expect(preview.structuredContent).toMatchObject({ email, removed: false });
    expect((await callWithToken(token, "list_my_companies")).isError).toBeFalsy();

    // Then, confirmed: removed, and their very next call is refused.
    const removed = await callTool(admin, "remove_member", { email, confirm: true });
    expect(removed.structuredContent).toMatchObject({ email, role: "member", removed: true });
    expect((await postMcp(token)).status).toBe(403);
    // No session of theirs still points at the company.
    const stillActive = await env.DB.prepare("SELECT count(*) AS n FROM session WHERE userId = ? AND activeOrganizationId = ?")
      .bind(invitee.userId, admin.orgId)
      .first<{ n: number }>();
    expect(stillActive?.n).toBe(0);
  });
});

describe("remove_member", () => {
  it("is for admins only (403)", async () => {
    const member = await signedUp("member");
    expect(textOf(await callTool(member, "remove_member", { email: "x@example.com" }))).toContain("Not allowed (403)");
  });

  it("won't remove the caller, an owner (unless the caller is one), or anyone outside the company", async () => {
    const admin = await signedUp("admin");
    expect(textOf(await callTool(admin, "remove_member", { email: `${admin.userId}@example.com`, confirm: true }))).toContain("can't remove yourself");

    const owner = newIdentity("owner", admin.orgId);
    await addMember(owner, "The Owner", `owner-${owner.userId}@example.com`);
    expect(textOf(await callTool(admin, "remove_member", { email: `owner-${owner.userId}@example.com`, confirm: true }))).toContain(
      "only an owner can remove an owner",
    );

    const outsider = await signedUp("admin");
    expect(textOf(await callTool(admin, "remove_member", { email: `${outsider.userId}@example.com`, confirm: true }))).toContain(
      "isn't a member of your company",
    );
    // All three are still where they were.
    expect((await callWithToken(await tokenOf(outsider), "list_my_companies")).isError).toBeFalsy();
  });
});

// ------------------------------------------------------ the company picker

describe("the company picker", () => {
  it("is shown only to someone in two or more companies, and never on the way back from it (no loop)", async () => {
    const who = await signedUp("admin");
    expect(await needsCompanyPicker(env.DB, who.userId, false)).toBe(false);
    await alsoMemberOf(who, `org-${crypto.randomUUID()}`);
    expect(await needsCompanyPicker(env.DB, who.userId, false)).toBe(true);
    expect(await needsCompanyPicker(env.DB, who.userId, true)).toBe(false);
  });

  it("puts the picked company in the token only while the user is a member of it", async () => {
    const who = await signedUp("admin");
    const second = `org-${crypto.randomUUID()}`;
    await alsoMemberOf(who, second);
    expect(await companyForToken(env.DB, who.userId, second)).toBe(second);
    // A company they don't belong to, or have left, falls back to their first.
    expect(await companyForToken(env.DB, who.userId, `org-${crypto.randomUUID()}`)).toBe(who.orgId);
    expect(await companyForToken(env.DB, who.userId, null)).toBe(who.orgId);
    await expect(companyForToken(env.DB, `user-${crypto.randomUUID()}`, null)).rejects.toThrow("not in a company");
  });

  it("serves the picker and the invitations page with the same strict page rules", async () => {
    for (const path of ["/select-company", "/invitations"]) {
      const res = await exports.default.fetch(new Request(`http://localhost${path}`, { headers: { Host: "localhost" } }));
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    }
  });
});
