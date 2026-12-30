# Tool-choice evals

30 cases in `cases.json`. Each has an ID, role, prompt, expected tool and key arguments, expected widget (`null` for none), read or write, and other tools that are also acceptable. The data is the demo sales copied into your company (`npm run neon:seed`), all dated 2025.

| File | What it is |
| --- | --- |
| `cases.json` | The cases |
| `check.ts` | Checks cases against tool definitions, and compares arguments |
| `run.ts` | `npm run evals` (needs `ANTHROPIC_API_KEY`) and `npm run evals -- --dry-run` |
| `results-claude.md`, `results-chatgpt.md` | Manual pass, one row per case |
| `retrieval.json`, `score.ts` | The retrieval question set from step 8 (separate) |

## Manual pass

1. Use a new chat for each case, with only this server's connector switched on.
2. Type the prompt exactly. "manager" means an admin account, "staff" a member account. If you have no member account, run the other staff cases as admin and say so in Notes. E20 needs a real member: mark it "not run" without one.
3. Record the tool the app shows it called. "Arguments right" means the key arguments in `cases.json` match; extra arguments are fine if they don't change the answer.
4. Widget: check it only for the expected tool. With an acceptable tool, that tool's own widget (or none) is right. ChatGPT and Claude must show the same data.
5. First pass is what happened the first time. Don't edit it. Final result is after any fix, with the fix in Notes.
6. Write cases (E27 to E30) come last. Do each case's `cleanup` straight after it.

## Automated run

Put `ANTHROPIC_API_KEY` in `.dev.vars`, and set `EVAL_MCP_TOKEN` (an access token for your server) in your shell. It writes `results-api.md`. It costs a little per run. `--choice-only` skips the connector part.
