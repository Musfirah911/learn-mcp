https://learn-mcp-step-12.mirealliora.workers.dev/mcp

# Step 12 notes: background work with Queues

## What I built

- `bulk_import_orders`: takes CSV text, checks the header and size limits, records the import in Neon, and sends the rows to the `learn-mcp-step-12-order-imports` queue in messages of up to 50, each in the tenant envelope. It returns the import ID at once. Admins only.
- Queue consumer: for each message it re-checks the starter's membership and role, imports the good rows through the tenant router, and records each bad row with a reason. A message delivered twice makes no duplicates, because each row's outcome is written to `import_rows` (key: company, import ID, row number) in the same transaction as its order.
- Dead-letter queue consumer: marks the rows of a message that ran out of retries as failed, so the import still finishes.
- `get_import_status`: rows done, rows failed with reasons (the first 10, the rest counted), and whether the import is finished. Only for imports the signed-in user started.
- Tested in Claude: the sample CSV imported 5 rows and failed 3 (unknown product, bad date, bad quantity). Tested in ChatGPT with a second company: same result.

## Setup notes

- Step 12 reuses step 11's Hyperdrives (`learn-mcp-step-11` and `learn-mcp-step-10-enterprise-1`), because the Free plan allows only 10. So the live step 12 reads the `step-11` Neon branch, not `step-12`.
- Migration 0013 (two new tables, nothing existing changed) is applied there and to step 10's enterprise database, as well as to `step-12-dev`.
- Signing in from Claude and from ChatGPT made two companies in the new D1 database. Each one needed a `tenants:set` row and the demo seed on the `step-11` branch before the server would accept it.

## Authority at run time

`test/import-consumer.test.ts`, "a user removed mid-import gets the remaining batches refused": the first batch is imported, the user is then deleted from the company in D1, and the other two batches are refused. The import is marked `refused` with the reason, and no order is added after the removal. The next test does the same for a user demoted to member.

## File uploads

With MCP's File Uploads extension, the CSV would no longer travel as text through the model. The server would give the client a pre-signed upload URL for Cloudflare R2, under an `org:<orgId>:` key built from the verified company. `bulk_import_orders` would then take a file reference instead of CSV text, read the file from R2, and could drop the 64 KB and 500 row limits, since the rows never enter the model's context.

## Practice Question

Practice: 1B, 2D, 3A, 4C, 5D, 6B, 7A, 8C, 9D, 10A, 11B, 12A, 13B, 14D, 15C

## Reflection

**What I learned:**
I learned how to use Cloudflare Queues so a big import runs in the background while the tool answers right away with an import ID. I understood that a message can come more than once, so every row is written with the import ID and row number, which means a retry never makes a duplicate order. I also learned that the consumer has to check again whether the user is still a member and admin before writing, because things can change after the import starts.

**What was hard and how I got past it:**
The hardest part was the setup, not the code. I got confused filling the .env files with the right branch, database and role for each connection string, and I had to learn that live step 12 reads the step-11 branch because it reuses step 11's Hyperdrive. 

**What I will learn next on my own:**
I want to make sign-up create the tenants row by itself and show a friendly message instead of a refusal, so non-technical users don't think the app is broken. I also want to learn how file uploads to R2 would replace sending the CSV as text.
