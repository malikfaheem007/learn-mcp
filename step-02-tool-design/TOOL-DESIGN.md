# Bad tool vs good tool

Two ways to let the model delete a note. The bad one is `do_stuff` in `src/bad-design-example.ts` (never registered on the server). The good one is `delete_note` in `src/index.ts`.

| | Bad: `do_stuff` | Good: `delete_note` |
| --- | --- | --- |
| Name | Vague. No user says "do stuff", so a client that searches tool names by the user's words may never find it | Uses the user's own words: "delete" and "note" |
| Description | None. The model has to guess what it does and when to use it | Says what it does, that it can't be undone, and to call `list_notes` first if the ID is unknown |
| Input | `action` is any string and `data` is anything. The model must guess that `"remove"` is the magic word | One required `id`, which must be a UUID. A wrong value fails early with a clear message |
| One job? | No. One tool for many actions mixes safe and unsafe calls | Yes. Reading, creating and deleting are separate tools |
| Annotations | None, so the host must assume the worst for every call | `destructiveHint: true`, so Claude and ChatGPT ask the user before deleting |
| Result | A bare `"ok"`, even when nothing was deleted | Structured `{ id, deleted: true }` plus a short text summary |
| Errors | A missing note is silently "ok" | A missing note returns `isError: true` and tells the model to call `list_notes` |

## Why the good version gets called correctly more often

The model never reads the code. It picks a tool and fills in its arguments only from the name, the description and the schema. `delete_note` gives it all three: the name matches what the user says, the description says when to use it (and what to do first), and the schema allows only a valid ID. `do_stuff` gives it nothing, so the model either never picks it or calls it with a guessed `action`, and the bare `"ok"` hides the mistake from both the model and the user.
