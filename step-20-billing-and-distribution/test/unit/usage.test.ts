import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { registerBillingTools } from "../../src/billing-tools";
import { limitMessage, PLAN_LIMIT, resetsOn, usageMonth } from "../../src/company-usage";
import type { TenantContext } from "../../src/tenant";
import { isLargeShare, LARGE_SHARE, shareSentence } from "../../src/usage-gate";

// The plan's monthly limits (step 20) without the database or the usage
// object: which month a call is counted in, what a refused call says, and
// when a big piece of work needs the user's confirmation first.

describe("the usage month is the calendar month in UTC", () => {
  it("counts a call in its UTC month, whatever the local time", () => {
    expect(usageMonth(Date.UTC(2026, 11, 31, 23, 59))).toBe("2026-12");
    expect(usageMonth(Date.UTC(2027, 0, 1, 0, 0))).toBe("2027-01");
  });

  it("starts again on the first of the next month", () => {
    expect(resetsOn(Date.UTC(2026, 11, 28))).toBe("2027-01-01");
    expect(resetsOn(Date.UTC(2027, 1, 10))).toBe("2027-03-01");
  });
});

describe("limitMessage: a refusal the model can act on", () => {
  const spend = { plan: "free" as const, used: 500, limit: 500 };

  it("starts with the fixed words the guard and the audit log look for", () => {
    expect(limitMessage({ role: "member" }, "calls", spend).startsWith(PLAN_LIMIT)).toBe(true);
  });

  it("names the plan, the count and the plans page that opens outside the chat", () => {
    const text = limitMessage({ role: "member" }, "calls", spend);
    expect(text).toContain("500 of its 500 tool calls");
    expect(text).toContain("Free");
    expect(text).toContain("http://localhost/plans");
    expect(text).toContain("Nothing was done.");
  });

  it("tells an admin about upgrade_plan, and a member to ask an admin", () => {
    expect(limitMessage({ role: "admin" }, "calls", spend)).toContain("upgrade_plan");
    expect(limitMessage({ role: "owner" }, "calls", spend)).toContain("upgrade_plan");
    const member = limitMessage({ role: "member" }, "calls", spend);
    expect(member).not.toContain("upgrade_plan");
    expect(member).toContain("an owner or admin");
  });

  it("says when the plan includes none of that work at all", () => {
    expect(limitMessage({ role: "admin" }, "report_months", { plan: "free", used: 0, limit: 0 }, 12)).toContain("includes no report-months");
  });

  it("says how much the work needs and how much is left", () => {
    const text = limitMessage({ role: "admin" }, "import_rows", { plan: "free", used: 190, limit: 200 }, 50);
    expect(text).toContain("This needs 50, and 10 are left.");
  });
});

describe("a large share of the month's limit is confirmed first", () => {
  const pro = { plan: "pro" as const, used: 0, limit: 24, left: 24 };

  it(`asks from ${LARGE_SHARE * 100}% of the monthly limit on`, () => {
    expect(isLargeShare(5, pro)).toBe(false); // 21%
    expect(isLargeShare(6, pro)).toBe(true); // 25%
    expect(isLargeShare(12, pro)).toBe(true);
  });

  it("never asks about work the plan doesn't include (it is refused instead)", () => {
    expect(isLargeShare(12, { plan: "free", used: 0, limit: 0, left: 0 })).toBe(false);
  });

  it("states the units, the limit, the share and what is left", () => {
    expect(shareSentence("report_months", 12, { ...pro, used: 4, left: 20 })).toBe(
      "It will use 12 of your company's 24 report-months this month on Pro (50%), leaving 8.",
    );
  });
});

describe("BILLING_LINKS off: the same limits, no way to upgrade from the app", () => {
  // For a listing that may not show plans, promote upgrades or link to
  // checkout (OpenAI's plugin guidelines, 5.1).
  const spend = { plan: "free" as const, used: 500, limit: 500 };

  it("still refuses with the plan-limit words, but with no link and no upgrade", () => {
    for (const role of ["owner", "admin", "member"] as const) {
      const text = limitMessage({ role }, "calls", spend, 1, false);
      expect(text.startsWith(PLAN_LIMIT)).toBe(true);
      expect(text).toContain("500 of its 500 tool calls");
      expect(text).not.toMatch(/upgrade|\/plans|http/i);
    }
  });

  it("registers get_my_plan but not upgrade_plan", () => {
    const names = (links: boolean) => {
      const registered: string[] = [];
      const server = { registerTool: (name: string) => registered.push(name) } as unknown as McpServer;
      registerBillingTools(server, newContext(), links);
      return registered;
    };
    expect(names(true)).toEqual(["get_my_plan", "upgrade_plan"]);
    expect(names(false)).toEqual(["get_my_plan"]);
  });
});

function newContext(): TenantContext {
  return { userId: "user-1", orgId: "org-1", role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: "test-1" };
}
