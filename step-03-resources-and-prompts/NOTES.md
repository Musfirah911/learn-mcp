https://learn-mcp-step-03.mirealliora.workers.dev/mcp

## Watching the list-changed notification

Start the server with `npm run dev`, then use two terminals (Git Bash).

Terminal 1 holds a subscriptions/listen stream open:

```bash
curl -N http://localhost:8787/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: subscriptions/listen" \
  -d '{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"curl","version":"0"}}}}'
```

It prints `notifications/subscriptions/acknowledged` and then waits.

Terminal 2 creates a note while the stream is open:

```bash
curl http://localhost:8787/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: tools/call" \
  -H "Mcp-Name: create_note" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Curl test","body":"Made while listening.","category":"general"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"curl","version":"0"}}}}'
```

Terminal 1 then prints `notifications/resources/list_changed`. Press Ctrl+C there to close the stream.

## Prompts today, and skills over MCP (step 10)

This server has one prompt, `summarize_notes`. The user picks it, optionally with a category as `tag`, and the server hands back one message that tells the model to use `list_notes`, `get_note` and the `note://` resources to summarize the last 7 days.

### Why MCP prompts are rarely used

- **Only the user can start one.** The user has to know the prompt exists and pick it from a menu or slash command. The model can't reach for it on its own, even when it would help.
- **Clients show them differently.** Some clients list prompts in a menu, others barely show them, so the same prompt can be easy to find in one app and invisible in another. My testing for this step records what Claude and ChatGPT show.
- **The text is fixed when it's picked.** It lands in the chat as one block of instructions and can't adapt to what the conversation needs next.
- **Something else usually does the job better.** A clear tool description already tells the model how to use a tool, and a skill packages a reusable procedure that the model can use by itself.

### How a skill over MCP differs

- **Who picks it:** the model, from the skill's name and description, the same way it picks a tool. The user doesn't need to know the skill exists.
- **When it loads:** only the short name and description sit in the model's context. The full instructions are read (`resources/read` of a `skill://` resource) only when a task needs them, so a server can offer many skills without filling the context.
- **Why it works better across clients:** the model reads a skill itself, through the server, so the skill doesn't depend on each client building a prompt menu into its interface. The same procedure can then work the same way in Claude and ChatGPT, and when the server updates the skill, every client gets the new version. (Client support for the Skills over MCP extension is still rolling out; step 10 checks what each client supports today.)

### Why summarize_notes stays a prompt for now

A weekly summary is a fixed report that a person decides to run. That is the case prompts still suit. A procedure the model should follow whenever it's relevant would be a skill instead.

## Tool, resource or prompt? A review of the whole server

The question for each feature is who should decide when it is used: the **model** (tool), the **app or user** (resource), or the **user** (prompt).

| Feature | Primitive | Who decides | Why |
| --- | --- | --- | --- |
| `list_notes` | Tool | Model | The model needs it mid-task, with arguments it chooses (category, page size, cursor), for example to find a note's ID before reading or deleting it. Read-only. |
| `get_note` | Tool | Model | The model decides which note it needs to read, by ID. Read-only. |
| `create_note` | Tool | Model | It changes data. Resources are read-only and prompts can't act, so anything with a side effect must be a tool. |
| `delete_note` | Tool | Model | It changes data, permanently, so it is a tool with `destructiveHint: true` so the host can ask the user first. |
| `note://{id}` | Resource (template) | App or user | A note is data with a fixed address that a person may want to attach to a chat on purpose ("use this note"), without the model having to go looking for it. |
| `resources/list` of notes | Resource list | App or user | Lets the client show the notes for a person to browse and pick from. |
| Autocomplete for note IDs | Part of the resource template | App or user | Helps a person type a `note://` URI; the model doesn't use it. |
| List-changed notification | Not a primitive | Server | It belongs to the resource feature: it tells a client showing the note list to refresh it after a create or delete. |
| `summarize_notes` | Prompt | User | A fixed report that a manager chooses to run, with one optional choice (the category). It only writes the request; the tools do the work. |

### What I would move or change

1. **Keep `get_note` and the `note://` resource both, even though they read the same note.** They are for different people: the model reads a note with `get_note`, while a person attaches one through the resource. Client support for resources varies, and a client that doesn't show resources still works through the tools. Removing either would lose one of those paths.
2. **Keep `list_notes` as a tool.** `resources/list` shows one KV page of at most 100 notes, for a person to browse. KV returns keys in ID order, so past 100 notes these are the first 100 by ID, not the 100 newest; they are only sorted newest-first within that page. The model needs the filter and the pagination that only `list_notes` has. If the notes grow past 100, the resource list should page too, rather than move into a tool.
3. **Move `summarize_notes` to a skill in step 10, if managers want it used without picking it.** If the model should apply the summary procedure whenever someone asks "how did this week go?", a skill fits better, because the model picks it. If it stays a report that a person starts on purpose, it stays a prompt.
4. **`delete_note` should stay a tool, but confirm with the user first.** The annotation only asks the host to confirm. Step 16 adds a real confirmation through elicitation, so the server itself makes sure.
5. **Removed `src/tools/bad/manage.ts` from step 3 (done).** It was step 2's deliberately bad tool, kept for the comparison in step 2's `TOOL-DESIGN.md`. That file wasn't copied, so in step 3 its comment pointed to a file that doesn't exist, and since it was never registered it was dead code. Step 2 keeps its copy for grading.
6. **Nothing needs to move from a tool into a resource.** Every tool either changes data or needs arguments the model chooses, which is what tools are for.

### Practice questions

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B

### Reflection

What I learned: The three MCP primitives are chosen by different parties: the model picks tools, the app or user attaches resources, and the user runs prompts. So the same notes can be offered all three ways for different reasons.
What was hard: My notes had categories instead of tags, and the deploy was blocked by my permission settings. I decided to treat tag as category, and I ran the deploy myself from Claude Code with "!".
What I'll learn next: How skills over MCP work and why they have replaced prompts for reusable procedures, so I'm ready for step 10.