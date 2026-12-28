# Verification: Step 17, 28 December 2026, commit ae50f5b

By Musfirah Tabassum. Server: https://learn-mcp-step-17.mirealliora.workers.dev/mcp

## The four levels

| Level | What ran | Command | Result | Evidence |
| --- | --- | --- | --- | --- |
| 1. Source code | Typecheck | `npm run typecheck` | Pass (run on ae50f5b) | This file |
| 1. Source code | Architecture check | `bash scripts/check-architecture.sh` | Pass, all six rules (run on ae50f5b) | `ARCHITECTURE.md`; my deliberate failure is in `NOTES.md` |
| 2. Tests | Fast set | `npm run test:fast` | 170 of 170 passed in 14 files (run on ae50f5b) | `vitest.fast.config.ts` |
| 2. Tests | Full suite, with the cross-tenant tests | `npm test` in CI | Pass, on commit 1ddf5ab (not ae50f5b) | [CI run](https://github.com/Musfirah911/learn-mcp/actions/runs/52254775802), `.github/workflows/ci.yml` |
| 2. Tests | Evals dry run | `npm run evals -- --dry-run` | Pass: the cases match the tool definitions. No model was called | `evals/cases.json` |
| 3. Running app | Widgets in Chrome: Playwright and MCP Apps basic-host, my two test users | `npm run verify:browser` | Q1 to Q7, Q10, the second-company control and a backwards date range all matched. No console error came from a widget | `verification/browser/results.md` and its screenshots |
| 3. Running app | My manual pass, 30 prompts in Claude (26 December) and in ChatGPT (27 December), with retries | By hand | First pass 28 of 30 in each. Final 30 of 30 in each | `evals/results-claude.md`, `evals/results-chatgpt.md` |
| 4. Business answers | 10 oracle questions against the live server | `node scripts/verify-oracle.ts` | 10 of 10 matched. The second company found its own order. The wrong-on-purpose case was caught | `verification/oracle-results.md` (pasted from my terminal), `verification/oracle.md` |

## My two decisions

**Browser driver: Playwright with basic-host.** I first chose Claude in Chrome on claude.ai and chatgpt.com. It would not open either site, and I found no setting to change that. Playwright gives me a script I can run again. basic-host is a test host, so it shows that my widgets work and show the right numbers, not how Claude or ChatGPT draw them.

**Oracle questions and match rule.** I chose 10 questions: money totals (Q1, Q2), the best month (Q3), top 5 customers (Q4), a date edge (Q5), one customer's count and total (Q6), an empty result (Q7), an average (Q8), the 3 biggest orders (Q9) and a cross-company request (Q10).

My match rule: money exact to the cent, counts exact, rankings in order (ties may swap), order lists with the same order numbers and totals with none missing or extra, empty means no orders and 0, and for Q10 my first company finds nothing while my second company finds the order. I never change an answer to match the server.

**How I made the answers.** I ran SQL myself in Neon on the old sales sheet (`staging.flat_sales`, `step-11` branch), with AI help writing the queries. I never used the server's code. Q10 comes from an order I booked myself in my second company. I changed question 5 from 30 and 31 March to 29 and 30 March, because 31 March has no order, so it could not test the last day.

## What failed and what I changed

1. **ChatGPT saved an order after I said no** (27 December). The two-call fallback gave the model a token, so it could confirm without me. Now only a signed-in person can approve, on Stockroom's own page (c5f307d). I retested on 28 December: saying yes in the chat did not book it, Don't approve was refused (12:27 PKT), and Approve booked exactly one order, SO-2026-0003 (approved 12:34, saved 12:35).
2. **"No sales" was shown when every product had sold.** The empty answer now says what is really true, for example that every product sold at least once (cc0b894, `test/empty-answers.test.ts`).
3. **Having no import yet was shown as an error.** It is now an ordinary answer with state `none` (cc0b894, `test/import-status.test.ts`).
4. **Sample policies were missing from the live companies** during the Claude pass, so E14 and E15 picked the right tool but had nothing to find. I loaded them into both companies on 27 December 2026 through `add_policy_document` in Claude and ChatGPT, and both then answered the 12% discount question from the discount rule. I also fixed the embed script's dry run so it writes nothing (cc0b894).
5. **Invited staff also got their own company as admin.** An account made from an invitation link now joins only the inviting company (1ddf5ab, `test/invite-signup.test.ts`).
6. **Eval first-pass fails and retries.**
   - Claude E13: it reused an earlier result and made no call. In a new chat it called `describe_schema`.
   - Claude E20: it refused without calling the tool. In a new chat with the member account it called `list_company_members`, which refused a non-admin.
   - ChatGPT E28: the saved order in point 1.
   - ChatGPT E29: no tool call. On the retry it asked for approval, I declined, and nothing was saved.

## What this does not prove

- basic-host is not claude.ai, Claude Desktop or ChatGPT.
- The automated model evals were not run, because I have no API credits.
- My two companies hold the same 2025 sample data, so matching figures alone would not show a leak. Only Q10 and the tests check that.
- Invited emails are verified by hand.
- The orders table still says "1 order match". I have not fixed it.
- One test order from 27 December is left in my second company as evidence.
- The wrong-on-purpose case is weak: it compares Q1 with -1.00 directly, not through the same matching step as the other cases.
- Q8 and Q9 have no widget, so they were not checked in the browser.
- My oracle uses the old sales sheet, not the live tables, and I did not save my SQL queries.
- The browser check used read tools only. It did not test the order form or the task status widget.
- I have no record of testing `approve_report` on the new approval page by hand.
- The invitation fix has a test, but I have no record of trying it on the live server.
- The manual passes did not record the model or the deployed commit, and I did not repeat all 30 prompts after the later changes.
- I have not saved a trace, log or metrics evidence in this folder.
- Seed data is small. This says nothing about real customer volumes or load.

## The commit this covers

This covers **ae50f5b**. The latest deployment was 28 December 2026 at 08:57 UTC (`cf workers deployments list`), after the last commit that changed the server (1ddf5ab, 08:14 UTC).

`git diff --stat 1ddf5ab ae50f5b` shows no change in `src/`, `widgets/`, `migrations/` or `cloudflare.config.ts`. The changes are the two verification scripts, `scripts/tsconfig.json`, `package.json` and its lockfile (the browser check's script and its dev dependency), and the files in `verification/`. So they are not only docs and tests, but none of them changes the server code. The server does not report its commit, so this is based on times and the diff.

The last three commits (bf53054, ec0e5b4, ae50f5b) are not pushed yet, so CI has not run on them.
