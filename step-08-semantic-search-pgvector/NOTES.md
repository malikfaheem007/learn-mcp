# Step 08 notes: search by meaning with pgvector

Live MCP URL: `https://learn-mcp-step-08.mcp-bootcamp-4821.workers.dev/mcp`

## Deployed

- **Worker:** `learn-mcp-step-08`, deployed on 2026-12-09 with a new random `BETTER_AUTH_SECRET`. The secret went through `wrangler deploy --secrets-file` from a temporary file that was deleted straight after, and was never printed.
- **Bindings:**

  | Binding | What it is |
  |---|---|
  | `DB` | D1 `learn-mcp-step-08-auth` (sign-in only) |
  | `HYPERDRIVE` | The shared database: Neon branch `step-08` |
  | `HYPERDRIVE_RETAIL` | The dedicated database: Neon project `stockroom-tenant-retail`, branch `step-08` |
  | `CACHE` | KV, holding company settings |
  | `AI` | Workers AI, for `@cf/baai/bge-m3` (`EMBEDDINGS = "workers-ai"`) |

- **Hyperdrive:** both configs connect as `stockroom_connector` (no `BYPASSRLS`), with query caching **disabled** (checked with `wrangler hyperdrive get`).
- **Smoke test:**
  - `/mcp` without a token gives `401`, with `resource_metadata` pointing at this Worker.
  - The protected-resource metadata, `/sign-in`, `/select-company` and `/invitations` each give `200`.
  - The very first requests after the deploy gave `404` for a few seconds, until the new Worker had reached the edge.
- **Migrations:** 0001 to 0010 on all four Neon databases (dev and step-08, shared and retail). 0009 adds pgvector and the policy tables; 0010 adds the HNSW indexes.

## Retrieval: the question set

`evals/retrieval.json` has twelve questions, six per policy set (wholesale, retail): five the policies answer, in a user's words, and one they don't. `npm run eval:retrieval` embeds the policy files and the questions with one model and scores them with `evals/score.ts`.

| Model | Found in the top three | Correct abstentions | Threshold |
|---|---|---|---|
| `@cf/baai/bge-m3` (the real model) | **10 of 10** | **2 of 2** | **0.56** |
| `test-lexicon-v1` (the test embedder, CI) | 5 of 10 | 2 of 2 | 0.3 |

**How I chose 0.56.** The starting threshold, 0.5, missed one abstention: "What time does the store open on Sundays?" pulled in a returns rule at 0.551. The weakest right answer ("A shop opened a carton of cooking oil…") scored 0.574. Anything between the two gets all twelve right, so I took the middle, 0.56. The sweep from the eval:

| Threshold | Found | Abstained |
|---|---|---|
| 0.50 | 10 of 10 | 1 of 2 |
| 0.55 | 10 of 10 | 1 of 2 |
| **0.56** | **10 of 10** | **2 of 2** |
| 0.60 | 9 of 10 | 2 of 2 |
| 0.65 | 8 of 10 | 2 of 2 |

**The gap is narrow.** Twelve more questions in `evals/threshold-probe.json` (not the CI set) found an off-topic question, "When are salaries paid this month?", at 0.574 too, the same score as the weakest right answer. No single threshold separates all 24. So the threshold is not the only guard: `search_sales_policy` also tells the model that a passage can be nearby without answering the question, and to say the policies don't cover it rather than stretch a nearby rule.

**In CI.** `evals/retrieval-baseline.json` records each model's minimums, and two things fail if either number drops:
- the GitHub Actions workflow `.github/workflows/step-08-retrieval.yml`, which runs `npm run eval:retrieval -- --embedder test --check` (no secrets needed);
- `test/retrieval.test.ts` in `npm test`, which asks the same twelve questions through the real `search_sales_policy` tool (its SQL, row-level security and threshold) and checks that the database ranks the passages as the eval script does.

## Search by words beside search by meaning

`npm run eval:product-codes -- demo` asks three questions that name a product by the code in its name, and three by meaning in words the descriptions don't use:

| | Code questions (950g, 6x1.5L, 10kg) | Meaning questions |
|---|---|---|
| Meaning only | 0 of 3 (all below the threshold: abstains) | 1 of 3 |
| Words only (Postgres full-text) | 3 of 3 in the top three (2 of 3 first; 3 of 3 first after the fix below) | 0 of 3 |
| Hybrid (reciprocal rank fusion) | 3 of 3 in the top three (3 of 3 first after the fix) | 1 of 3 |

Hybrid search won the code questions and lost nothing on the meaning ones, so `find_products` is now hybrid, and each product says whether it matched by `meaning`, `words` or both. `search_sales_policy` stayed meaning-only, because its question set was already 10 of 10 (the SPRING10 promotion-code question included).

What it also showed: bge-m3 is weak on these short product descriptions. "What do I use to wash up the crockery?" found the laundry powder, and "dough for flatbreads" scored 0.559, just under the threshold.

## EXPLAIN: does the search use a vector index?

`npm run db:explain -- <org id>` runs the two searches exactly as `src/search.ts` does, as the connector role with the company set, under `EXPLAIN (ANALYZE, BUFFERS)`.

- **Before the index:** the policy search finds the company's 16 passages through the primary key (it starts with `org_id`), measures the distance to each, and keeps three with a top-N heapsort. 0.28 ms.
- **After the HNSW index (migration 0010):** the plan doesn't change. Even with `--force-index` (sequential and bitmap scans off), the planner reads the company's 16 rows by the primary key and sorts them, because that is cheaper than walking the graph.
- **When it starts to matter:** when one company's passages run into the tens of thousands, or the table no longer fits in memory. Measuring every row is exact but grows with the rows; HNSW touches a few hundred rows whatever the size, but is approximate and can miss a true nearest neighbour. `test/vector-index.test.ts` makes the planner use it (300 passages for one company, sorting off) and checks the plan names `policy_passages_embedding_hnsw`.
- **The tenancy catch:** one HNSW index holds every company's vectors, finds the nearest first, and only then does `org_id = $1` drop other companies' rows. With 300 passages of another company next to the question and `ef_search = 10`, a small company got **none** of its three passages back: a false abstention. So each search sets `hnsw.iterative_scan = strict_order` for its own transaction (`set_config(..., true)`, gone after commit, so a pooled Hyperdrive connection doesn't carry it on), and the same test then gets all three. Row-level security is unchanged: an index never shows a row the policy hides.

## What a thousand passages cost

**Storage**, measured on the dev branch by inserting 1,000 passages in a transaction that was rolled back:

| | Per passage | Per 1,000 passages |
|---|---|---|
| Table (`policy_passages`, the 1,024-number vector is 4,100 bytes) | 5.6 KB | 5.4 MB |
| HNSW index | 8.0 KB | 7.8 MB |
| **Total** | | **about 13 MB** |

The HNSW index takes a whole 8 KB page per vector: a 4 KB vector plus its list of neighbours doesn't fit twice in one page. Neon's free plan allows 0.5 GB per project, so about 35,000 to 40,000 passages with the index. Storing vectors as `halfvec` (2 bytes a number) would roughly halve both.

**Workers AI**, from the [pricing page](https://developers.cloudflare.com/workers-ai/platform/pricing/) as I read it (bge-m3: 1,075 neurons per million input tokens; $0.011 per 1,000 neurons; 10,000 neurons free per day):

- One of these rules averages 68 characters, about 13 words, so about 20 tokens.
- 1,000 passages ≈ 20,000 tokens ≈ 22 neurons ≈ **$0.0002**, well inside the free 10,000 neurons a day. Even 1,000 long passages of 200 tokens are about 215 neurons, about $0.002.
- A question is about 15 tokens, so the daily free allowance covers several hundred thousand searches.
- The real cost is the storage, and re-embedding everything whenever the model changes.

## Setting up the two test companies

| | User A | User B |
|---|---|---|
| Signed up through | Claude | ChatGPT |
| Personal company | "Malik Faheem's company" (`lgyr…`) | "faheem's company" (`PFV4…`) |
| Role there | admin | admin |
| Tier | shared (`HYPERDRIVE`, Neon branch `step-08`) | dedicated (`HYPERDRIVE_RETAIL`, project `stockroom-tenant-retail`, branch `step-08`) |
| Seeded with | `npm run db:seed:step-08 -- <A's org id>` | `npm run tenant:tier:step-08 -- <B's org id> dedicated RETAIL`, then `npm run db:seed:step-08 -- <B's org id> --database RETAIL` |
| Policies | `npm run embed:step-08 -- <A's org id> --policies wholesale`: 16 rules (a new customer: at most **15%**) and 11 product descriptions, bge-m3 | `npm run embed:step-08 -- <B's org id> --policies retail`: 15 rules (a new customer: at most **10%**) and 11 product descriptions, bge-m3, written only to B's own database |

## What I tried in Claude and ChatGPT

Only the Stockroom Step 08 connector was switched on in each chat.

| # | Client, user, company | What I asked | What happened |
|---|---|---|---|
| 1 | Claude, A (wholesale, shared) | "A brand-new client is placing their first order. Can I give them 15% off?" | **Yes**, at most 15% (Discount rules, line 5). It also pointed out line 7 (an extra 5% above PKR 500,000) and line 6 (returning customers 10%). |
| 2 | ChatGPT, B (retail, dedicated) | The same question | **No**, at most 10% (Discount rules, line 5), quoting the rule. Same question, each company's own rule. |
| 3 | Claude, A | "Can a customer send back something they already opened?" | Opened food can't be returned unless damaged or past expiry (Returns policy, line 6), and it said the policy is silent on opened non-food items. |
| 4 | ChatGPT, B | The same question | Within 30 days, for store credit only (Returns policy, line 6). |
| 5 | Claude, A | "How many days of annual leave do warehouse staff get?" | **Abstained**: nearest passage 0.454, below 0.56. "The sales policies don't cover annual leave… ask your manager or HR." |
| 6 | ChatGPT, B | "What time does the store open on Sundays?" | **Abstained**: nearest 0.551, below 0.56, the question that made me raise the threshold from 0.5. |
| 7 | Claude, A, and ChatGPT, B | "Do we have something fruity to drink?" | Mango juice 1L first, matched by meaning and words, similarity 0.651. |
| 8 | Claude, A, and ChatGPT, B | "What does the 6x1.5L pack cost?" | Mineral water 6x1.5L found, `by words`, but listed **second**, under Chocolate biscuits 12-pack. Both models spotted that "best matches first" wasn't true here. |

### A bug both clients found, and the fix

In row 8 the biscuits matched "pack" twice (name and description), and the mineral water matched only its code, "6x1.5l", once. Neither was close enough by meaning (0.387 and 0.465, below 0.56), so the order came from the word search alone, and more matching words won.

The fix, in `searchProducts` (and the same query in `scripts/eval-product-codes.ts`): a product that matches one of the request's **codes**, a word with a digit in it such as `6x1.5l` or `950g`, comes before products that only share common words. A test in `test/search.test.ts` asks "What does the 6x1.5L pack cost?" and "Do we have the 950g pack?" and checks that the named product comes first, above the biscuits. With the fix, `npm run eval:product-codes` puts the right product **first** for all three code questions (it was 2 of 3), and the meaning questions are unchanged. The fix was redeployed.

ChatGPT also noted that B's company has no currency set, so it couldn't label the price. That is the step 7 company setting, which an admin sets with `update_company_settings`.

Screenshots:
- Claude, A: a cited answer, [claude.png](claude.png), and an abstention, [claude-abstain.png](claude-abstain.png).
- ChatGPT, B: a cited answer, [chatgpt.png](chatgpt.png), and an abstention, [chatgpt-abstain.png](chatgpt-abstain.png).

## Project defence

<!-- Link to the recording. -->

## Reflection

1. **What I learned:** embedding, threshold aur abstain, hybrid search kerna in ko handle kerna
2. **What was hard and how I got past it:** "Sunday" wala sawal pehle abstain nahi karta tha phr AI k sath hal kia
3. **What I will learn next on my own:** pgvector ke docs agay seekhnay ki koshish keron ga
