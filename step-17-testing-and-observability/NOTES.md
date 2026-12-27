# Step 17 notes

Live MCP URL: https://learn-mcp-step-17.mirealliora.workers.dev/mcp

## Deploy (not done yet)

1. Create the dead-letter queue first, then the import queue:
   - `npx cf queues create --queue-name learn-mcp-step-17-order-imports-dlq`
   - `npx cf queues create --queue-name learn-mcp-step-17-order-imports`
2. Deploy, sending the secrets with it: `npm run deploy -- --secrets-file .env.secrets`
   (`cf workers secrets update` fails before the Worker exists, so don't use it for the first deploy.)
3. Add a step 17 connector in Claude and ChatGPT.

## Error wording

The MCP library's own replies (input validation errors, unrecognized keys, type errors and the argument limit) are left as the library writes them.

## Evals

I have no Claude API credits, so the automated run (`npm run evals`) is written but has not been run against the API. A complete manual pass of all 30 prompts in Claude and in ChatGPT replaces it (`evals/results-claude.md`, `evals/results-chatgpt.md`). Only the free check, `npm run evals -- --dry-run`, has been run.

## Architecture check: the deliberate driver import

I added `import { Client } from "pg";` as line 1 of `src/tools/describe-schema.ts` and ran `bash scripts/check-architecture.sh`. It printed this and exited 1:

```text
FAIL [1 database: driver import] src/tools/describe-schema.ts:1:import { Client } from "pg";
Architecture check FAILED. See ARCHITECTURE.md.
```

After removing that line the check passed again, and `git diff` of the tool file was empty.
