# Bad tool vs good tool: `manage` vs `delete_note`

Both tools delete one note from KV. The code that does the deleting is almost the same. Only the parts the model reads differ, and those parts decide whether the model calls the tool, calls it with the right arguments, and recovers when something goes wrong.

- Bad: [`src/tools/bad/manage.ts`](src/tools/bad/manage.ts) (not registered, so it never ships)
- Good: [`src/tools/delete-note.ts`](src/tools/delete-note.ts)

## Side by side

| | Bad: `manage` | Good: `delete_note` |
| --- | --- | --- |
| Name | `manage`: manage what, and how? | `delete_note`: the action and the object, in the user's words |
| Description | None | What it does, that it can't be undone, when to use it, and to use `list_notes` first if there's no ID |
| Input | `data: string`: any text, no hint what goes in it | `id`: must match `<category>_<uuid>`, with an example and where to get one |
| Annotations | None, so the host must guess | `destructiveHint: true`, `readOnlyHint: false`, `idempotentHint: true` |
| Output | `"ok"` | `structuredContent` `{ id, title }` plus `Deleted note "…" (ID …)` |
| Not found | Throws `"err"` | `isError` with "No note has the ID … Call list_notes to see the notes that exist." |

## Why the good version gets called correctly more often

1. **The model can find it.** Some clients, claude.ai among them, load tools on demand by searching their names and descriptions for words from the user's request. "Delete my note about Hamid Traders" matches `delete_note` and its description. It matches nothing in `manage`, which may never be shown to the model at all.
2. **The model picks it for the right reason.** With no description, `manage` could mean create, update or delete. A model asked to "update my note" might call it and delete the note instead. The good description says exactly what the tool does and that it can't be undone, so the model only calls it to delete.
3. **The model passes the right argument.** What goes in `data`: a title, an ID, the note's text? The model has to guess, and a title like "Hamid Traders" just fails. The good `id` field shows the format and says to get it from `list_notes`, so the model looks the ID up first. If it sends a malformed ID anyway, the schema rejects it before any delete runs.
4. **The host protects the user.** `destructiveHint: true` tells Claude and ChatGPT this tool removes data, so they can ask the user first. Without annotations the host has to assume the worst, which gives users unhelpful prompts. Worse, `manage` gives no hint that this call is any different from a harmless one.
5. **The model recovers instead of stalling.** `"err"` gives the model nothing to do next, so it usually gives up or retries the same bad call. The good error says what happened and what to call next (`list_notes`). A failed call becomes a second, correct call.
6. **The model can say what happened.** `"ok"` doesn't tell the model which note went. The good result has the ID and title, so the model can tell the user "Deleted *Call back Hamid Traders*" and refer to it later.

The good tool spends a few more tokens on its description and schema. In return it saves whole wrong calls, failed calls, wasted turns, and the worst case: deleting the wrong note.

## Check it yourself

These are predictions until you test them. In prompt 7 you'll check that Claude and ChatGPT pick `delete_note` from ordinary requests. To see the difference directly:

1. Register `registerBadManage(server, env)` in `src/server.ts` **on your machine only**.
2. Run `npm run dev` and look at both tools in the MCP Inspector.
3. Remove the line again before you commit. `npm test` fails while it's there.
