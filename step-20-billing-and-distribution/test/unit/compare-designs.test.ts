import { describe, expect, it } from "vitest";
import { COMPARISONS, COMPARISON_NAMES } from "../../src/compare-designs";

// The explanations are sent to the model with every compare_designs result.
// staging.flat_sales is a frozen copy, so once new orders arrive the two
// designs' totals differ; an explanation that said they are the same was
// false on staging (REVIEW.md, release 1.0.0, finding 1).

describe("compare_designs explanations", () => {
  it("never claims both designs have the same total", () => {
    for (const name of COMPARISON_NAMES) {
      expect(COMPARISONS[name].explanation, name).not.toMatch(/total is the same/i);
    }
  });

  it("say where a different total comes from, in every revenue comparison", () => {
    for (const name of ["revenue_by_city", "revenue_by_category"] as const) {
      expect(COMPARISONS[name].explanation, name).toMatch(/orders added since then/);
    }
  });
});
