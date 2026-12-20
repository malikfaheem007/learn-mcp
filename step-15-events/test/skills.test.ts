import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { describe, expect, it } from "vitest";
import { SKILL_FILES } from "../skills/dist/skills";
import { AMOUNTS_RULE, SCREEN_ROWS_RULE } from "../src/tool-result";
import { connectAs, newIdentity, type Identity } from "./helpers";

// Skills over MCP (src/skills.ts, skills/): read the way a client does, with
// the SDK's SkillsClient, which checks every file it reads against the
// digests and sizes the server published.

const REVIEW_URI = "skill://stockroom/monthly-sales-review/SKILL.md";

// Skills are read on the 2026-07-28 protocol, where every skills/list and
// skills/get result must carry ttlMs and cacheScope.
const MODERN = { versionNegotiation: { mode: { pin: "2026-07-28" } } } as const;

async function skillsAs(identity: Identity, options: Parameters<typeof connectAs>[1] = MODERN) {
  const client = await connectAs(identity, options);
  return { client, skills: new SkillsClient(client) };
}

describe("skills: the shared monthly-sales-review skill", () => {
  it("declares the skills extension", async () => {
    const { skills } = await skillsAs(newIdentity("member"));
    expect(skills.supported).toBe(true);
  });

  it("lists it with its frontmatter, every file's digest and a private cache scope", async () => {
    const { skills } = await skillsAs(newIdentity("member"));
    const listing = await skills.list();
    expect(listing.invalid).toEqual([]);
    // Private: the list depends on the caller's company (from prompt 5 on),
    // so no shared cache may hand one company's list to another.
    expect(listing.cacheScope).toBe("private");
    expect(listing.ttlMs).toBe(0);
    const review = listing.skills.find((s) => s.uri === REVIEW_URI);
    expect(review?.frontmatter.name).toBe("monthly-sales-review");
    expect(review?.frontmatter.description).toMatch(/monthly sales review/);
    // Every file in skills/monthly-sales-review/ is in the manifest, once,
    // with a sha256 digest: what a client's approval is bound to.
    const files = Object.keys(SKILL_FILES["monthly-sales-review"]).map((f) => `skill://stockroom/monthly-sales-review/${f}`);
    expect(Array.isArray(review?.resources)).toBe(true);
    const resources = review?.resources as { uri: string; digest: string; size: number }[];
    expect(resources.map((r) => r.uri).sort()).toEqual(files.sort());
    for (const r of resources) expect(r.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("serves every file, and each one matches its published digest", async () => {
    const { skills } = await skillsAs(newIdentity("member"));
    const { skill } = await skills.get(REVIEW_URI);
    const main = await skills.read(skill);
    expect(main.verified).toBe(true);
    expect(main.frontmatter?.name).toBe("monthly-sales-review");
    expect(main.body).toMatch(/get_sales_summary/);
    const reference = await skills.read(skill, "references/summary-format.md");
    expect(reference.verified).toBe(true);
    expect(reference.text).toMatch(/sales review/);
  });

  it("still serves a 2025-11-25 client, which has no caching fields", async () => {
    // The extension's backport to 2025-11-25 leaves ttlMs and cacheScope out.
    const { client, skills } = await skillsAs(newIdentity("member"), {});
    expect(client.getNegotiatedProtocolVersion()).not.toBe("2026-07-28");
    const listing = await skills.list();
    expect(listing.skills.map((s) => s.uri)).toContain(REVIEW_URI);
    expect(listing.cacheScope).toBeUndefined();
  });

  it("refuses a skill it doesn't serve", async () => {
    const { skills } = await skillsAs(newIdentity("member"));
    await expect(skills.get("skill://stockroom/no-such-skill/SKILL.md")).rejects.toThrow();
  });

  it("names only tools this server has", async () => {
    // A skill that tells the model to call a tool that doesn't exist (or was
    // renamed) fails quietly in front of the user. Every `snake_case` word in
    // backticks that looks like a tool must be one tools/list returns.
    const { client } = await skillsAs(newIdentity("member"));
    const tools = new Set((await client.listTools()).tools.map((t) => t.name));
    const text = Object.values(SKILL_FILES["monthly-sales-review"]).join("\n");
    const named = [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]);
    const looksLikeTool = /^(get|list|answer|create|open|update|search|find|add|describe|compare|invite|remove)_/;
    const missing = named.filter((n) => looksLikeTool.test(n) && !tools.has(n));
    expect(named.length).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  it("leaves the rules every call needs in the tool descriptions, and the procedure in the skill", async () => {
    // A client that never loads the skill (or a user who doesn't approve it)
    // still sees the descriptions, so a rule that must hold on every call
    // lives there; the multi-tool procedure lives only in the skill.
    const { client } = await skillsAs(newIdentity("member"));
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t.description ?? ""]));
    const withAmounts = ["answer_business_question", "get_sales_summary", "list_orders", "create_order", "open_order_form", "find_products"];
    for (const name of withAmounts) expect(tools.get(name), name).toContain(AMOUNTS_RULE);
    for (const name of ["list_orders", "get_sales_summary"]) expect(tools.get(name), name).toContain(SCREEN_ROWS_RULE);
    // No description walks through the review; only update_company_playbook
    // names it, to say what its data is for.
    for (const [name, description] of tools) {
      if (name !== "update_company_playbook") expect(description, name).not.toMatch(/sales review|month before/i);
    }
    const skill = SKILL_FILES["monthly-sales-review"]["SKILL.md"]!;
    expect(skill).toMatch(/month before/);
    expect(skill).not.toContain(AMOUNTS_RULE);
  });

  it("is the same for every company, on either tier: it holds no company's data", async () => {
    const shared = await (await skillsAs(newIdentity("admin"))).skills.list();
    const dedicated = await (
      await skillsAs({ ...newIdentity("member"), tier: "dedicated", database: "HYPERDRIVE_RETAIL" })
    ).skills.list();
    const review = (l: typeof shared) => l.skills.find((s) => s.uri === REVIEW_URI);
    expect(review(dedicated)).toEqual(review(shared));
  });
});

describe("skills: the shared stockroom-events skill (step 15)", () => {
  const EVENTS_URI = "skill://stockroom/stockroom-events/SKILL.md";

  it("is listed and served, with its example flow, to every member", async () => {
    const { skills } = await skillsAs(newIdentity("member"));
    const listing = await skills.list();
    expect(listing.invalid).toEqual([]);
    const entry = listing.skills.find((s) => s.uri === EVENTS_URI);
    expect(entry?.frontmatter.name).toBe("stockroom-events");
    const { skill } = await skills.get(EVENTS_URI);
    const main = await skills.read(skill);
    expect(main.verified).toBe(true);
    expect(main.body).toMatch(/order\.created/);
    expect(main.body).toMatch(/sales\.threshold_reached/);
    const flow = await skills.read(skill, "references/example-flow.md");
    expect(flow.verified).toBe(true);
    expect(flow.text).toMatch(/generate_sales_report/);
  });

  it("names only tools this server has, and every tool an event leads to", async () => {
    const { client } = await skillsAs(newIdentity("member"));
    const tools = new Set((await client.listTools()).tools.map((t) => t.name));
    const text = Object.values(SKILL_FILES["stockroom-events"]).join("\n");
    const named = [...new Set([...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]!))];
    const looksLikeTool = /^(get|list|answer|create|open|update|search|find|add|describe|compare|invite|remove|generate)_/;
    expect(named.filter((n) => looksLikeTool.test(n) && !tools.has(n))).toEqual([]);
    for (const tool of ["list_recent_events", "list_orders", "get_sales_summary", "generate_sales_report", "get_report_status"]) expect(named).toContain(tool);
  });
});
