import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../src/auth";
import { callTool, newIdentity, rpcWithToken, signedUp, textOf, tokenOf } from "./helpers";

// Step 16: no secret in the code, the logs, an error or a tool result.
// SECURITY.md, section 8, lists every secret and how to rotate it.

// ------------------------------------------------------------ in the code

// Every file this server is built from or deployed with, as text. Tests and
// the git-ignored files (.dev.vars, .env*, hyperdrive.json) are not here: the
// first hold test-only values, and the others are never committed.
const sources: Record<string, string> = {
  ...import.meta.glob(["../src/**/*.ts", "../scripts/**/*.ts", "../widgets/**/*.{ts,tsx}", "!../widgets/dist/**"], { query: "?raw", import: "default", eager: true }),
  ...import.meta.glob(["../db/migrations/*.sql", "../migrations/*.sql"], { query: "?raw", import: "default", eager: true }),
  ...import.meta.glob(["../skills/**/*.md", "../policies/**/*", "../samples/**/*", "!../skills/dist/**"], { query: "?raw", import: "default", eager: true }),
  ...import.meta.glob(["../cloudflare.config.ts", "../vite.config.ts", "../package.json", "../.dev.vars.example", "../.env.example"], { query: "?raw", import: "default", eager: true }),
};

// What a real secret looks like when someone pastes it into a file.
const SECRET_SHAPES: [string, RegExp][] = [
  // A database URL with a password in it (a placeholder such as "..." or a
  // ${template} is fine).
  ["a database password", /postgres(?:ql)?:\/\/[^:\s"'`/]+:(?!\.\.\.@)[^@\s"'`${}]{8,}@/],
  ["a Neon password", /\bnpg_[A-Za-z0-9]{10,}/],
  ["a Neon API key", /\bnapi_[A-Za-z0-9]{20,}/],
  ["a Cloudflare API token", /\b(?:CLOUDFLARE_API_TOKEN|WORKERS_AI_API_TOKEN)\s*[=:]\s*["']?[A-Za-z0-9_-]{30,}/],
  ["a webhook secret", /\bwhsec_[A-Za-z0-9+/]{20,}={0,2}/],
  ["a Stripe key", /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  // One of our own secrets given a value, unless it says it is a placeholder
  // (src/auth.cli.ts has one for Better Auth's schema tool).
  ["a Worker secret's value", /\b(?:BETTER_AUTH_SECRET|CONFIRMATION_HMAC_KEY)\s*[=:]\s*["']?(?!replace-with|test-only-|[\w-]*not-a-secret)[A-Za-z0-9+/_-]{16,}/],
];

describe("no secret is written in the code", () => {
  it("reads the files it should", () => {
    const paths = Object.keys(sources);
    expect(paths.filter((p) => p.startsWith("../src/")).length).toBeGreaterThan(30);
    expect(paths).toContain("../cloudflare.config.ts");
    expect(paths).toContain("../.dev.vars.example");
    expect(paths).toContain("../db/migrations/0016_audit_log.sql");
  });

  it.each(SECRET_SHAPES)("no file holds %s", (_, shape) => {
    const found = Object.entries(sources).filter(([, text]) => shape.test(text)).map(([path]) => path);
    expect(found).toEqual([]);
  });

  it("catches the shapes it looks for", () => {
    // Made-up values in each shape, so a pattern that never matches can't pass.
    const samples = [
      "postgresql://owner:Xy9kLmn0pQ@ep-x.neon.tech/db",
      "npg_AbCdEfGhIjKl",
      "napi_abcdefghijklmnopqrstuvwxyz0123",
      "WORKERS_AI_API_TOKEN=abcdefghijklmnopqrstuvwxyz0123456789",
      "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
      "sk_test_abcdefghijklmnop",
      "-----BEGIN PRIVATE KEY-----",
      "BETTER_AUTH_SECRET=Zm9vYmFyYmF6cXV4cXV1eA",
    ];
    SECRET_SHAPES.forEach(([name, shape], i) => expect(shape.test(samples[i]!), name).toBe(true));
    // And leaves the placeholders alone.
    for (const [, shape] of SECRET_SHAPES) {
      expect(shape.test("postgresql://stockroom_connector:...@ep-example.region.aws.neon.tech/neondb")).toBe(false);
      expect(shape.test("BETTER_AUTH_SECRET=replace-with-a-long-random-string")).toBe(false);
    }
  });
});

// ------------------------------------------------- in logs, errors, results

// Everything the Worker logs during a test, as text.
let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === "string" ? a : a instanceof Error ? `${a.name}: ${a.message}\n${a.stack}` : JSON.stringify(a))).join(" "));
    });
  }
});
afterEach(() => vi.restoreAllMocks());

// The values that must never leave the server: the Worker's secrets, and the
// password in each Hyperdrive connection string.
function secretValues(): string[] {
  const passwords = [env.HYPERDRIVE, env.HYPERDRIVE_RETAIL].map((h) => decodeURIComponent(new URL(h.connectionString).password));
  return [env.BETTER_AUTH_SECRET, env.CONFIRMATION_HMAC_KEY, ...passwords].filter((v) => v.length >= 8);
}

describe("no secret reaches a log, an error or a tool result", () => {
  it("has the secrets to look for", () => {
    expect(secretValues()).toHaveLength(4);
  });

  it("through the real route, with a real token: tools that work, refuse, fail and confirm", async () => {
    const admin = await signedUp("admin");
    const member = await signedUp("member", admin.orgId);
    const adminToken = await tokenOf(admin);
    const memberToken = await tokenOf(member);
    const answers = [
      await rpcWithToken(adminToken, "tools/call", { name: "list_orders", arguments: { page_size: 2 } }),
      await rpcWithToken(memberToken, "tools/call", { name: "list_company_members", arguments: {} }),
      await rpcWithToken(adminToken, "tools/call", { name: "remove_member", arguments: { email: "nobody@example.com" } }),
      await rpcWithToken(adminToken, "tools/call", { name: "invite_member", arguments: { email: "new-admin@example.com", role: "admin" } }),
      await rpcWithToken(adminToken, "tools/call", { name: "invite_member", arguments: { email: "new-admin@example.com", role: "admin", confirmation: "forged" } }),
      await rpcWithToken(adminToken, "tools/call", { name: "create_order", arguments: { customer_id: 999999, lines: [{ product_id: 1, quantity: 1 }] } }),
      await rpcWithToken(adminToken, "tasks/get", { taskId: "no-such-task" }),
      await rpcWithToken(adminToken, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "http://127.0.0.1/hook", secret: "whsec_bad" } }),
    ];
    // A token for another audience, and garbage: refused with 401.
    const refused = await Promise.all(
      ["not-a-token", adminToken.slice(0, -4) + "AAAA"].map(async (token) => {
        const response = await exports_fetch(token);
        return `${response.status} ${[...response.headers].join(" ")} ${await response.text()}`;
      }),
    );
    const everything = [JSON.stringify(answers), ...refused, ...logged].join("\n");
    for (const value of secretValues()) expect(everything).not.toContain(value);
    // The bearer tokens themselves are never echoed or logged either.
    expect(everything).not.toContain(adminToken);
    expect(everything).not.toContain(memberToken);
    expect(logged.length).toBeGreaterThan(5);
  });

  it("through a database failure: the log names the kind of error, never the query, a value or a password", async () => {
    const me = newIdentity("admin");
    // A company placed on a database binding that doesn't exist: every tool
    // that reads data fails, and logs the failure.
    const broken = { ...me, database: "HYPERDRIVE_MISSING" };
    const result = await callTool(broken, "list_orders", {});
    expect(result.isError).toBe(true);
    const everything = [textOf(result), ...logged].join("\n");
    for (const value of secretValues()) expect(everything).not.toContain(value);
    expect(everything).not.toMatch(/postgres(?:ql)?:\/\//);
  });
});

// A request to /mcp with this bearer token, straight to the Worker.
async function exports_fetch(token: string): Promise<Response> {
  const { exports } = await import("cloudflare:workers");
  return exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
}

// ------------------------------------------------------------- rotation

// SECURITY.md, section 8: rotating BETTER_AUTH_SECRET. The signing key for
// access tokens (the jwks table in D1) is stored encrypted with the secret, so
// a new secret alone can't sign anything; the runbook says to delete that key
// too, and Better Auth then makes a new one. This test walks those steps.
describe("rotating BETTER_AUTH_SECRET", () => {
  const ROTATED = "test-only-rotated-secret-not-used-anywhere-else-9876543210";
  const sign = (secret: string) =>
    createAuth({ ...env, BETTER_AUTH_SECRET: secret }).api.signJWT({ body: { payload: { sub: "rotation-test", aud: "http://localhost/mcp" } } });
  const keyIds = async () => (await env.DB.prepare(`SELECT id FROM "jwks"`).all<{ id: string }>()).results.map((r) => r.id);

  it("needs the old signing key deleted, then signs with a new one, and the old key's tokens stop working", async () => {
    const old = await tokenOf(await signedUp("member"));
    const before = await keyIds();
    expect(before.length).toBeGreaterThan(0);
    try {
      // Step 1, the new secret alone: the old key can't be decrypted.
      await expect(sign(ROTATED)).rejects.toThrow(/decrypt private key/);
      // Step 2, delete the old key: a new one is made at the next token.
      await env.DB.prepare(`DELETE FROM "jwks"`).run();
      expect((await sign(ROTATED)).token).toEqual(expect.any(String));
      const after = await keyIds();
      expect(after).toHaveLength(1);
      expect(before).not.toContain(after[0]);
      // A token signed with the old key is refused: its key is gone.
      expect((await exports_fetch(old)).status).toBe(401);
    } finally {
      // Back to the test secret for the tests after this one.
      await env.DB.prepare(`DELETE FROM "jwks"`).run();
    }
  });
});
