(Add this step's live /mcp URL here, on the first line, after you deploy.)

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

### Why summarize_notes stays a prompt here

A weekly summary is a fixed report that a person decides to run. That is the case prompts still suit. A procedure the model should follow whenever it's relevant would be a skill instead.
