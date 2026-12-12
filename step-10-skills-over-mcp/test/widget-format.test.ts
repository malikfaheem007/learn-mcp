import { describe, expect, it } from "vitest";
import {
  appendOrders,
  describeFilters,
  formatAmount,
  formatDate,
  nextPageArguments,
  readOrdersPage,
  type OrderRow,
  type OrdersPage,
} from "../widgets/shared/format";

// The widgets' plain helpers (widgets/shared/format.ts): how they read a tool
// result and format what they show. The React parts only arrange these.

const order = (order_no: string): OrderRow => ({
  order_no,
  order_date: "2026-12-01",
  customer_id: 1,
  customer: "Quetta Grocers",
  city: "Quetta",
  lines: 2,
  units: 10,
  order_total: "1500.00",
});

const noFilters = { from: null, to: null, customer_id: null, product_id: null };

describe("formatting", () => {
  it("formats money with two decimals and thousands separators, keeping odd values as they are", () => {
    expect(formatAmount("1703715.00")).toBe("1,703,715.00");
    expect(formatAmount("12.5")).toBe("12.50");
    expect(formatAmount(0)).toBe("0.00");
    expect(formatAmount(null)).toBe("");
    expect(formatAmount("n/a")).toBe("n/a");
  });

  it("formats a calendar day without shifting it by time zone", () => {
    expect(formatDate("2026-12-09")).toBe("9 Dec 2026");
    expect(formatDate("2026-01-01")).toBe("1 Jan 2026");
    expect(formatDate("2026-09-30")).toBe("30 Sep 2026");
    expect(formatDate("not a date")).toBe("not a date");
    expect(formatDate("2026-13-01")).toBe("2026-13-01");
  });

  it("describes the filters a list was made with", () => {
    expect(describeFilters(noFilters)).toBe("");
    expect(describeFilters({ ...noFilters, from: "2026-11-01", to: "2026-11-30", customer_id: 3 })).toBe("1 Nov 2026 to 30 Nov 2026 · customer #3");
    expect(describeFilters({ ...noFilters, to: "2026-11-30", product_id: 7 })).toBe("up to 30 Nov 2026 · orders with product #7");
  });
});

describe("list_orders results", () => {
  it("reads a page, and refuses something that isn't one", () => {
    const page = readOrdersPage({
      orders: [order("SO-2"), "junk"],
      next_cursor: "abc",
      total_matching: 60,
      filters: { ...noFilters, customer_id: 3 },
      page_size: 7,
    });
    expect(page).toEqual({
      orders: [order("SO-2")],
      next_cursor: "abc",
      total_matching: 60,
      filters: { ...noFilters, customer_id: 3 },
      page_size: 7,
    });
    expect(readOrdersPage(undefined)).toBeNull();
    expect(readOrdersPage({ orders: "nope" })).toBeNull();
  });

  it("asks for the next page with the same filters and page size, plus the cursor", () => {
    const page: OrdersPage = {
      orders: [],
      next_cursor: "abc",
      total_matching: null,
      filters: { from: "2026-11-01", to: null, customer_id: 3, product_id: null },
      page_size: 7,
    };
    // Filters that weren't set are left out, as the model leaves them out.
    expect(nextPageArguments(page)).toEqual({ page_size: 7, from: "2026-11-01", customer_id: 3, cursor: "abc" });
  });

  it("adds a page without repeating an order already shown", () => {
    const shown = [order("SO-3"), order("SO-2")];
    expect(appendOrders(shown, [order("SO-2"), order("SO-1")]).map((o) => o.order_no)).toEqual(["SO-3", "SO-2", "SO-1"]);
  });
});
