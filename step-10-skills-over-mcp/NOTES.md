# Step 10 notes: Skills over MCP

**Live server:** https://learn-mcp-step-10.mcp-bootcamp-4821.workers.dev/mcp

## Client support (tested 2026-12-12)

The two companies used for testing:

- **Company A** (shared tier, user A in Claude). Its playbook: PKR 900,000 target; product terms "Mango juice ships in cartons of 24" and "Cooking oil only by the tin"; sign-off steps "Sales manager checks the top five customers" and "Owner approves the review".
- **Company B** (dedicated retail database, user B in ChatGPT). Its playbook: AED 450,000 target; term "Retail packs only, no cartons"; steps "Store manager signs the review" and "Send it to head office by the 5th".

| Client | Skills over MCP | What happened |
|---|---|---|
| Claude (claude.ai) | Yes | `monthly-sales-review` loaded ("read a resource") and ran the review: chart, products, customers, orders, in PKR. `company-playbook` loaded ("Loaded skill company-playbook") and gave A's own target and sign-off steps. The request log shows `skills/list`, `skills/get`, then `resources/read skill://stockroom/company-playbook/SKILL.md`. |
| ChatGPT (Plugins) | No | It uses the tools only. The plugin's "Add skill" is a manual form, not an import from the server. The monthly review came out in AED for company B, in ChatGPT's own layout; its playbook details came from chat memory, not from the connector. |
| MCP Inspector (CLI) | Can't connect | The Inspector registers itself with dynamic client registration, which this server turns off (it accepts Client ID Metadata Documents only). `--client-metadata-url` needs a publicly hosted metadata document. The skills are checked by the automated tests instead (`test/skills.test.ts`, `test/playbook.test.ts`, the cross-tenant suite). |

### Differences found

- **Claude reads the skill list when the connector connects.** The playbook was saved after Claude connected, and Claude kept answering "no company playbook" and searched the policies instead. After Disconnect and Connect it listed, loaded and used the playbook. So a per-company skill that appears later (an admin saving the first playbook) shows up in Claude only after reconnecting.
- **Claude uses both handshakes.** The log shows it sending the 2026-07-28 `server/discover` and, on another connection, the legacy `initialize`. The server answers both, and only the 2026-07-28 era carries `cacheScope: "private"` and `ttlMs`.
- **A changed playbook reaches Claude after a reconnect, with no new approval prompt.** User A (admin) changed the target to 950,000 through `update_company_playbook`. After Disconnect and Connect, a new chat loaded the skill again and answered PKR 950,000. Claude showed only "Loaded skill company-playbook"; neither chat asked to approve the skill, before or after its digest changed.
- **ChatGPT has no playbook, so it falls back on chat memory.** Asked by user B for last month's review, ChatGPT called `list_my_companies`, `get_company_settings` and then `answer_business_question` seven times, instead of the skill's `get_sales_summary` and `list_orders` steps. Amounts were in AED, B's own currency. Its target (AED 450,000), the "Retail packs only" term and the two sign-off steps came from an earlier chat, and it said so: they "could not be independently retrieved". This is the risk of a client without skills: if an admin changes the playbook, ChatGPT keeps the old values until someone tells it again. The per-call rules (currency, no copying rows) still held, because they live in the tool descriptions.
- **ChatGPT rejected the whole tool list over one regex.** The playbook's input pattern used `\p{Cc}`, which the JavaScript engine accepts but a regex engine without `\p{...}` classes (Python's) does not. ChatGPT said the connector "isn't currently available". The pattern now uses plain ranges, and `test/playbook.test.ts` checks every tool's schema for `\p{`, lookbehind and named groups.

## Tools vs skills

**The rule.** A rule that must hold on every call (limits, units, when to confirm) stays in the tool's description, because a client that never loads a skill, or a user who doesn't approve one, still sees the descriptions. A procedure that spans several tools goes in a skill, which the model loads only when the job needs it.

The two rules that every call needs are written once, as constants in `src/tool-result.ts`, so each tool uses exactly the same words. `test/skills.test.ts` checks that the split holds: the rules are in the descriptions, and no description walks through the monthly review.

| What | Before | After | Why |
|---|---|---|---|
| Don't copy a screen's rows into the reply | Only in the `monthly-sales-review` skill (step 4) | In `list_orders` and `get_sales_summary` (`SCREEN_ROWS_RULE`); the skill only points to it | It applies to every "show me the orders", not only to reviews. In step 9, ChatGPT repeated the whole table in its text. Where no screen is shown, the model names only the rows that matter. |
| Currency of amounts | `answer_business_question` said "(rupees for the sample data)", and the skill's Rules had a currency line | In all six tools that return money: `answer_business_question`, `get_sales_summary`, `list_orders`, `create_order`, `open_order_form`, `find_products` (`AMOUNTS_RULE`). Removed from the skill's Rules | A unit rule must hold on every call. "Rupees" was wrong for any company that isn't the demo, such as company B in ZAR. Now the text says the amounts are in the company's currency, which `get_company_settings` names. |
| Where `create_order` gets IDs | "product_id from `get_sales_summary`" | `product_id` from `find_products` or `get_sales_summary`, `customer_id` from `get_sales_summary` or `list_orders` | A product that has never sold isn't in a sales summary. This is a per-call rule, so it stays in the description. |
| The monthly review (settle the month, `get_company_settings`, three `get_sales_summary` calls, `list_orders`, optional `answer_business_question`, the playbook, the write-up) | Only in the skill | Only in the skill | It is a procedure across several tools. In every description it would cost context on every request, even when nobody asks for a review. |

### What stayed in the descriptions, and why

| Tool | Rule kept | Why |
|---|---|---|
| `create_order` | Confirm with the user first, because every call creates an order. If a call fails with "couldn't answer", check `list_orders` before trying again. | Safety on every call: a client without the skill must still not record an order twice. |
| `remove_member` | Call once to see who would be removed, then again with `confirm: true`. | A confirmation for an irreversible action, needed on every call. |
| `open_order_form` | Opening the form creates nothing. If the user can't see the form, ask for the details and use `create_order`. | Choosing between the form and `create_order` happens on every call. |
| `describe_schema`, `answer_business_question`, `get_sales_summary`, `list_orders` | Short "use X instead" pointers. | Picking the right tool is a per-call decision. These pointers are one line each, not a procedure. |
| `update_company_playbook`, `update_company_settings` | Admins only, length limits, confirm the values first. | Rules on every call; the server checks them too. |

### Considered and not done

- **An "order-taking" skill** (`find_products`, then `open_order_form` or `create_order`, then `list_orders` on failure). Every piece of it is a safety rule that must stay in a description anyway, so the skill would only repeat them.

**Effect on clients:** the skill file changed, so its digest changed. A client that approved `monthly-sales-review` before asks for approval again after the next deploy.

## Reflection

- **What I learned:** har call par lagne wala rule tool ki description mein jata hai, aur kai tools wala procedure skill mein.
- **What was hard, and how I got past it:** MCP Inspector connect nahi hua, kyunke woh DCR maangta hai aur hamara server sirf CIMD leta hai. Main AI k sath mil k paar kia.
- **What I will learn next on my own:** Step 11 ke Durable Objects.
