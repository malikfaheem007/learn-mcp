import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seedCompany } from "../scripts/seed-my-company";
import { ROW_PROBLEMS } from "../src/order-imports";
import sample from "../samples/past-orders.csv?raw";
import { callConfirmed, callTool, signedUp, textOf } from "./helpers";
import { withOwner } from "./owner-db";

// samples/past-orders.csv is the file to try in Claude and ChatGPT: 54 orders
// that import and 6 rows broken on purpose, one for each kind of mistake. This
// keeps the file, the catalog it was written for (the sample company of
// `npm run db:seed`) and the reasons the user reads in step with each other.

beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
afterEach(() => vi.restoreAllMocks());

it("imports the sample file: 54 orders saved, 6 rows failed, each for its own reason", async () => {
  const me = await signedUp("admin");
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompany(db, me.orgId);
    await db.query("COMMIT");
  });

  const started = await callConfirmed(me, "bulk_import_orders", { csv: sample });
  expect(started.structuredContent).toMatchObject({ status: "started", total_rows: 60, batches: 2 });
  const { import_id } = started.structuredContent as { import_id: string };

  const status = await vi.waitFor(
    async () => {
      const now = await callTool(me, "get_import_status", { import_id });
      expect(now.structuredContent, textOf(now)).toMatchObject({ finished: true });
      return now.structuredContent as { saved: number; failed: number; failures: { reason: string; row_numbers: number[] }[] };
    },
    { timeout: 25_000, interval: 1_000 },
  );
  expect(status).toMatchObject({ saved: 54, failed: 6 });
  expect(status.failures.map((f) => [f.row_numbers, f.reason])).toEqual([
    [[9], ROW_PROBLEMS.date],
    [[18], ROW_PROBLEMS.noCustomer],
    [[27], ROW_PROBLEMS.noProduct],
    [[36], ROW_PROBLEMS.quantity],
    [[45], ROW_PROBLEMS.price],
    [[55], ROW_PROBLEMS.columns],
  ]);
});
