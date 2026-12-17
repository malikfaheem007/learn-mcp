# Step 12 notes: Queues

**Live server:** https://learn-mcp-step-12.learn-mcp-cd0.workers.dev/mcp

This step and the ones after it run in a second Cloudflare account, because the first one is at the Workers Free limit of 10 Hyperdrive configs and its servers stay live for grading.

## What step 12 adds

- **`bulk_import_orders`** (admins only) checks a CSV, records the import in Neon, puts the rows on a queue in batches of 50 and answers straight away with an import ID.
- **The queue consumer** (`src/import-consumer.ts`) saves the orders in the background, in the same Worker.
- **`get_import_status`** says how many rows were saved, which failed and why, and whether the import is finished. Each user sees only the imports they started.

## How the queue behaves

- **At least once.** The same message can arrive twice, so each batch saves its orders and its `import_rows` records in one transaction, and skips rows already recorded. Running it twice saves each order once.
- **Retries.** A database problem asks for the message again after 30 seconds, up to 5 more times. A bad row isn't retried, because it would fail the same way every time: it is recorded as failed with its reason, and the other rows still save.
- **Dead letters.** A message that fails every try moves to `learn-mcp-step-12-order-imports-dlq`. That queue has its own consumer, which marks the message's rows as failed, so an import never hangs.
- **Authority at run time.** Before saving each message, the consumer looks up the user's membership and role again. If they were removed or are no longer an admin, the import stops with a reason and nothing more is saved (`test/import-consumer.test.ts`).
- **Free plan.** 10,000 queue operations a day, and messages are kept for at most 24 hours.

## The sample file

`samples/past-orders.csv` has 60 orders from 2025: 54 good ones and 6 broken on purpose. `test/sample-import.test.ts` checks exactly this result.

| Row | What is wrong |
|---|---|
| 9 | 30 February |
| 18 | A customer email the company doesn't have |
| 27 | "Basmati rice 50kg", which isn't in the catalog |
| 36 | Quantity 0 |
| 45 | The price is "Rs 940" instead of a plain number |
| 55 | No price, so one column too few |

## Where to see the queues in the Cloudflare dashboard

Open https://dash.cloudflare.com/cd0c5884e7dbf6edcc3cb2a66078ee90/workers/queues and choose a queue.

- **Metrics:** messages waiting (backlog), consumers running at once, operations and retries.
- **Messages**, then **List:** the messages waiting now. Looking doesn't consume them. It is usually empty, because the consumer takes a message within seconds.
- **The dead-letter queue** should be empty too. Its consumer empties it, so a failed message shows up in its metrics and in the import's status, not as a waiting message.

To see messages waiting, pause the queue, start an import, look at the **Messages** tab, then resume it. A paused queue keeps receiving messages:

```bash
npx wrangler queues pause-delivery learn-mcp-step-12-order-imports
npx wrangler queues resume-delivery learn-mcp-step-12-order-imports
```

## When clients support file uploads

Today the CSV is text inside the tool call, so it passes through the model's context. That is why an import is limited to 1,000 rows and 100 KB, and why the model could miscopy a row. MCP's File Uploads extension is still an experimental draft. Once clients support it, `bulk_import_orders` would change like this:

1. The server gives the client a short-lived, pre-signed upload URL for one new object in Cloudflare R2, under a key it builds itself from the verified token: `org:<orgId>:imports/<importId>.csv`. The user never chooses the key.
2. The client sends the file straight to R2, so the bytes never reach the model.
3. The tool takes a reference to the upload instead of the `csv` text. It checks that the reference belongs to this company and user, then checks the size and the header.
4. The consumer reads the rows from R2, so the limits can be much higher. Everything after that stays the same: the envelope, the role check, the row checks and `import_rows`.
5. The file is deleted once the import is finished.

## Tests

- **Full suite on 2026-12-14, before the deploy:** 662 of 664 passed. The 2 failures look like connections to Neon that hit the 5-second limit. Both passed when their files were run again. In that second run one other test failed, before its request reached the tool, probably for the same reason; it had passed in the full run. So every test has passed at least once, but not yet all in one run.
- **The sample file** (added after the deploy): passed.

## Client tests

To do.
