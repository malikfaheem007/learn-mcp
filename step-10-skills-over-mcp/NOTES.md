# Step 10 notes: Skills over MCP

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
