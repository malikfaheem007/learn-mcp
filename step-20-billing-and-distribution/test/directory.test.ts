import { describe, expect, it } from "vitest";
import { connectAs, signedUp } from "./helpers";

// What Claude's Connectors Directory and ChatGPT's plugin directory check on
// every tool before listing (DISTRIBUTION.md, step 20 prompt 6):
// - a title, and readOnlyHint, destructiveHint and openWorldHint set to an
//   explicit true or false (Claude needs title plus readOnlyHint or
//   destructiveHint; OpenAI's guidelines 6.3 want all three explicit);
// - a name of at most 64 characters, unique, in snake_case;
// - a description that says what the tool does, and no tool that is read-only
//   but also destructive;
// - no description that promotes a product or a price except upgrade_plan's,
//   which only exists where billing links are on.

describe("every tool, as the directories review it", () => {
  it("has a title, explicit hints, a short unique name and a real description", async () => {
    const admin = await signedUp("admin");
    const client = await connectAs(admin);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(20);
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    for (const tool of tools) {
      expect(tool.name.length, tool.name).toBeLessThanOrEqual(64);
      expect(tool.name, tool.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(tool.title ?? tool.annotations?.title, `${tool.name} title`).toBeTruthy();
      expect(typeof tool.annotations?.readOnlyHint, `${tool.name} readOnlyHint`).toBe("boolean");
      expect(typeof tool.annotations?.destructiveHint, `${tool.name} destructiveHint`).toBe("boolean");
      expect(typeof tool.annotations?.openWorldHint, `${tool.name} openWorldHint`).toBe("boolean");
      if (tool.annotations?.readOnlyHint) expect(tool.annotations.destructiveHint, `${tool.name} read-only and destructive`).toBe(false);
      expect((tool.description ?? "").length, `${tool.name} description`).toBeGreaterThan(80);
    }
  });

  it("mentions prices only in upgrade_plan", async () => {
    const client = await connectAs(await signedUp("member"));
    const { tools } = await client.listTools();
    for (const tool of tools.filter((t) => t.name !== "upgrade_plan")) {
      expect(tool.description ?? "", tool.name).not.toMatch(/\$\d/);
    }
  });
});
