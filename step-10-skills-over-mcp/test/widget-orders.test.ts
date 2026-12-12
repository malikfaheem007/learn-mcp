import { RESOURCE_URI_META_KEY } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company";
import { WIDGETS } from "../src/widgets";
import { appendOrders, nextPageArguments, readOrdersPage, type OrderRow } from "../widgets/shared/format";
import { callTool, connectAs, newIdentity, textOf } from "./helpers";
import { withOwner } from "./owner-db";

// The OrdersTable widget and list_orders: the tool points the host at the
// screen, and the widget's Load more button pages through the orders with
// the same helpers it uses in the browser (widgets/shared/format.ts), calling
// list_orders as the host would for it.

const company = newIdentity("member"); // a copy of the demo company: 60 orders
const LONG = 120_000;

beforeAll(async () => {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompany(db, company.orgId);
    await db.query("COMMIT");
  });
});

// What the widget does: show the tool's first page, then press Load more
// until there is no next page.
async function pressLoadMoreUntilTheEnd(first: Record<string, unknown>) {
  const result = await callTool(company, "list_orders", first);
  expect(result.isError, textOf(result)).toBeFalsy();
  let page = readOrdersPage(result.structuredContent);
  expect(page).not.toBeNull();
  const total = page!.total_matching;
  let rows: OrderRow[] = page!.orders;
  let presses = 0;
  while (page!.next_cursor && presses < 20) {
    const more = await callTool(company, "list_orders", nextPageArguments(page!));
    expect(more.isError, textOf(more)).toBeFalsy();
    page = readOrdersPage(more.structuredContent);
    rows = appendOrders(rows, page!.orders);
    presses += 1;
  }
  return { rows, total, presses };
}

describe("list_orders shows the OrdersTable widget", () => {
  it("points the host at the OrdersTable screen, in the standard key and the older one", async () => {
    const client = await connectAs(company);
    const { tools } = await client.listTools();
    const listOrders = tools.find((t) => t.name === "list_orders");
    const meta = listOrders?._meta as { ui?: { resourceUri?: string }; [key: string]: unknown } | undefined;
    expect(meta?.ui?.resourceUri).toBe(WIDGETS.ordersTable.uri);
    expect(meta?.[RESOURCE_URI_META_KEY]).toBe(WIDGETS.ordersTable.uri);
    // ...and that screen is a resource the host can read.
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toContain(WIDGETS.ordersTable.uri);
  });

  it("still answers in text for hosts that show no screens", async () => {
    const result = await callTool(company, "list_orders", { page_size: 3 });
    expect(textOf(result)).toMatch(/^60 order\(s\) match; showing the newest 3:/);
  });

  it("returns the filters and page size the widget needs for Load more", async () => {
    const result = await callTool(company, "list_orders", { page_size: 5, customer_id: 1 });
    expect(result.structuredContent).toMatchObject({
      filters: { from: null, to: null, customer_id: 1, product_id: null },
      page_size: 5,
    });
  });
});

describe("the widget's Load more", () => {
  it(
    "pages through every order once, newest first, with nothing repeated or skipped",
    async () => {
      const { rows, total, presses } = await pressLoadMoreUntilTheEnd({ page_size: 7 });
      expect(total).toBe(60);
      expect(rows).toHaveLength(60);
      expect(new Set(rows.map((o) => o.order_no)).size).toBe(60);
      expect(presses).toBe(8); // 7 per page: 9 pages, so 8 presses
      const dates = rows.map((o) => o.order_date);
      expect([...dates].sort().reverse()).toEqual(dates);
    },
    LONG,
  );

  it(
    "keeps the list's filters on every page, so the cursor is never refused",
    async () => {
      // The customer with the most orders, so the list has several pages.
      const customerId = await withOwner(async (db) =>
        Number(
          (await db.query("SELECT customer_id FROM orders WHERE org_id = $1 GROUP BY customer_id ORDER BY count(*) DESC, customer_id LIMIT 1", [company.orgId]))
            .rows[0].customer_id,
        ),
      );
      const { rows, total } = await pressLoadMoreUntilTheEnd({ page_size: 2, customer_id: customerId, from: "2000-01-01" });
      expect(total).toBeGreaterThan(2); // more than one page
      expect(rows).toHaveLength(total!);
      expect(rows.every((o) => o.customer_id === customerId && o.order_date >= "2000-01-01")).toBe(true);
    },
    LONG,
  );
});
