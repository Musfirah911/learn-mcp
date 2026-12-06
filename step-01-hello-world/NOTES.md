Live MCP URL: https://learn-mcp-step-01.mirealliora.workers.dev/mcp

# Step 01 notes: Hello World MCP server

A stateless remote MCP server on Cloudflare Workers with two read-only tools, `greet` and `get_time`, served at `/mcp` over Streamable HTTP.

## Run, test and deploy

Run every command from inside `step-01-hello-world/`.

| What | Command |
| --- | --- |
| Install | `npm install` |
| Type-check (regenerates Worker types first) | `npm run typecheck` |
| Run locally | `npm run dev`, then the server is at `http://localhost:8787/mcp` |
| Inspect locally | `npx @modelcontextprotocol/inspector`, Streamable HTTP, URL `http://localhost:8787/mcp` |
| Test (in the Workers runtime) | `npm test` |
| Deploy | `npx wrangler login` once, then `npm run deploy` |
| Watch live requests | `npx wrangler tail learn-mcp-step-01` |
| Take it down | `npx wrangler delete learn-mcp-step-01` |

## Files

- `src/index.ts`: the Worker. It builds the MCP handler once and sends only `/mcp` to it; every other path gets a 404.
- `src/server.ts`: `createServer()`, which builds a new `McpServer` and registers the tools on every request.
- `src/tools/greet.ts`, `src/tools/get-time.ts`: one tool each, with Zod 4 input and output schemas and annotations.
- `test/stateless.test.ts`: 20 concurrent `greet` calls, each checked for its own name.

## Things I found out

- **Every 2026-07-28 request needs an `Mcp-Method` header** that matches its body (and `Mcp-Name` for a tool call). Without it the server answers 400. MCP clients send these headers themselves; they only matter when you call the server by hand.
- **The handler refuses a request without a `Host` header** (403, to block DNS rebinding). A test that calls the Worker directly has to set it.
- **The concurrency test passes even with the `McpServer` at module level.** `greet` keeps nothing on the server, so there is nothing to mix up. The rule to build the server per request still matters from step 4, when each request carries a user and a company.
- **The first deploy needs a `workers.dev` subdomain**, chosen once per account in the Cloudflare dashboard.
- **`skipLibCheck` is on** because `@types/node` and the Workers types both declare web globals such as `URL`. Our own files are still checked strictly.
- **The deployed server was reached by both clients.** `wrangler tail` showed Claude (`Claude-User`) and ChatGPT (`openai-mcp`) each calling `greet` with a 200.

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 A, 6 C, 7 B, 8 D, 9 B, 10 C

## Reflection

What I learned: A remote MCP server is just a URL ending in /mcp. The same link worked in both Claude and ChatGPT, and the server must be built fresh for every request so users never share data.
What was hard and how I got past it: Connecting to Claude failed because I used the wrong subdomain (mireal instead of mirealliora). Watching the requests with wrangler tail and checking the exact URL fixed it.
What I will learn next on my own: How to add a login in step 04, and how to write a test that proves one user's data never leaks to another.
