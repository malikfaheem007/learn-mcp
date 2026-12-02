# Step 00: Readiness check notes

## Tool versions

Checked on 30 November 2026 in PowerShell on Windows 10.

| Tool | Version |
| --- | --- |
| node | v24.11.0 |
| npm | 11.6.1 |
| git | 2.47.1.windows.1 |
| npx wrangler | 4.169.1 |

## Checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes. Installed GitHub Desktop, added my existing clone, and read the diff: a new file, `NOTES.md`, with my tool versions and the results of the checks. Committed it to `main` as `step-00: readiness check`, tagged it `step-00-done` and pushed. Both show on my fork's GitHub page. | Nothing needed |
| 2. The terminal | Yes. Ran the four version commands and the environment variable test in PowerShell, and explained that a variable set in one window lives only in that window's memory, so a new window starts empty. | Nothing needed |
| 3. Reading TypeScript | Not on the first try. Answered all three questions correctly after an explanation and hints. Second try (new `getPrice` function, before reading): answered the success case correctly (`{ ok: true, price: 250 }`, first just "250"), but did not answer what an empty sku returns or what a 500 status returns. Still not passed. Third try (new `placeOrder` function with a Zod schema, before reading): said correctly that `await` waits for the fetch answer, but said `{ qty: 0 }` returns 0 (it returns `{ ok: false, message: "qty must be a positive whole number" }`), and for a 404 said only "404" instead of `{ ok: false, message: "Shop answered 404" }`. Still not passed. | Still to read: 14.4 and 14.8 first, then 13.1, 13.3, 13.6, 14.2, 14.5 and 14.9. Then take the test again. |
| 4. HTTP, JSON and APIs | Yes. Claude ran the curl command, and I identified the status (200 OK), the content type (JSON) and the default branch (main), and said a missing repo would give 404 (with a hint for the last part). | Nothing needed |
| 5. SQL basics | Not on the first try. Knew that WHERE removes orders of 100 or less, but first answered two rows (300 and 200). After a hint that GROUP BY joins one customer's orders, answered correctly: one row, Karachi Foods, 500. Second try (new tables, before reading): named `qty` as the foreign key instead of `product_id`, and answered "7" for the query result (the right answer is two rows, Rice 4 and Sugar 16, because `WHERE s.qty > 2` removes sale 23). Still not passed. Third try (students and fees tables, before reading): named `fees.id` as the foreign key instead of `fees.student_id`, and got Ali's total right (800) but gave Sara 800 instead of 700 (the WHERE removes her 100 fee). Still not passed. | Still to read: 19.2, and 19.3 "Block 2" (JOIN) and "Block 3" (GROUP BY and sum). Then take the test again. |
| 6. Keeping secrets safe | Not yet. Found line 12 of `.gitignore` (lines 11 and 12 keep `.dev.vars` out). Could not name `.dev.vars` as the local file or `wrangler secret put NEON_URL` as the production command, and answered "delete the key" for a leaked key (the right first step is to rotate it: make a new key and revoke the old one). Claude explained the answers. Second try (new questions, before reading): said correctly that `.dev.vars` is not committed because it is in `.gitignore`, but could not recall `wrangler secret put STRIPE_KEY`, and chose "make the fork private" for a leaked key instead of rotating it. Still not passed. Third try (multiple choice, before reading): chose `src/index.ts` instead of `.dev.vars` for the local file and `wrangler secret set` instead of `put`, but correctly chose to make a new key and revoke the old one. Still not passed. | Still to read: 14.7 "Where does the key go?", field guide F0, F1 and F6, and 17.8 "Where do the secrets live?". Then take the test again. |
| 7. Working with Claude in a Claude project | Partly. Took the test in the Claude Code extension in VS Code (not a Claude project), with the `learn-mcp` folder open and a "never commit or push" rule in my first message. Switched the mode from Auto to Manual, and Claude asked before running a command, which I refused. The `build-mcp-server` skill answered "a remote MCP server over Streamable HTTP" without editing files. When asked about permissions, Claude listed connectors I did not add myself (Gmail, Slack, Neon in write mode with destructive tools, Render, Sentry, Linear, Figma), so its answer did not match what I expected. GitHub Desktop shows no commit I didn't make. Still to do: turn off the connectors the bootcamp doesn't need, and keep Neon for a bootcamp-only account. | Nothing yet. The connector issue is a settings fix, not reading. |
