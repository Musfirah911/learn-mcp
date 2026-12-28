# Step 17 notes

Live MCP URL: https://learn-mcp-step-17.mirealliora.workers.dev/mcp

## Deploy (done 26 December 2026)

Step 17 is deployed as `learn-mcp-step-17` and connected in Claude and ChatGPT. These were the steps:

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

## Confirmations: an approval page instead of the two-call fallback

`AGENTS.md` asks for "a plain two-call fallback for clients without elicitation". This step does something else, on purpose.

**What happened:** on 27 December 2026, in ChatGPT, I asked for a Metro DIY order and answered no. ChatGPT said nothing was created, but it called `create_order` three times and the order was saved. The fallback gave the model a token, so the model could confirm without me. I left the order in the database as evidence for `VERIFICATION.md`.

**What it does now:** an app that can't show a form gets a link to a page on our own site. I sign in there, read the exact details and choose Approve or Don't approve. The model gets nothing it can use to confirm. Claude's form works as before. `approve_report` now asks too.

**Deployed on 27 December 2026 and tested in ChatGPT on 28 December.** After a deploy like this, reconnect ChatGPT so it drops the old `confirmation_token` argument, then check by hand:

1. Ask for a Metro DIY order. ChatGPT should give a link. Say "yes, go ahead" in the chat without opening it: no order is saved.
2. Open the link and choose **Don't approve**. Ask ChatGPT to try again: it is refused, and no order is saved.
3. Ask for a different order, open the link, choose **Approve**, go back and say "continue": exactly one order is saved.
4. Do the same with `approve_report`, and check that the report card changes to published.

## Invited sign-ups

An account created from the invitation link no longer gets a company of its own: it joins only the inviting company, when it accepts. The server checks the invitation in D1 (pending, not expired, same email); the browser only sends its ID.

**Verifying an invited email is still done by hand**, because the server sends no email. Until an operator marks the address verified, the person can neither accept nor decline. If the invitation expires (48 hours), is declined or is cancelled, their next connection gives them their own company. An account created from the ordinary sign-in page still gets its own company, invited or not.

## Practice Question

Answers: 1B, 2C, 3B, 4D, 5A, 6D, 7C, 8A, 9A, 10D, 11C, 12A, 13D, 14B, 15C

## Reflection

**What I learned:** Passing tests doesn't mean the app is safe. All my tests were green, but when I used the real app in ChatGPT, I said no to an order and it was saved anyway. I also learned what each check is for: tests catch broken code, evals show if the AI picks the right tool, logs show what really happened, and my own answers prove the numbers are right.

**What was hard and how I got past it:** Testing 30 questions by hand in both Claude and ChatGPT was tiring, and at first I marked some as passed that hadn't really passed. The logs showed me the truth, so I corrected my results and tested those again. The order problem was the hardest one. I fixed it so only a signed-in person can approve on Stockroom's own page, and then I tried yes, no and approve again in ChatGPT to be sure.

**What I will learn next on my own:** I want to get better at SQL, so I can write my own queries to check business numbers without help. I also want to learn to read traces, so I can find out quickly why something is slow.