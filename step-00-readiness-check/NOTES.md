# Step 00: Readiness check notes

## Tool versions

Checked on 2026-12-05.

| Tool | Version |
| --- | --- |
| Node.js | v26.14.0 (24.22.1 or later required) |
| npm | 11.21.3 |
| Git | 2.56.1.windows.2 |
| Wrangler (`npx wrangler`) | 4.171.0 |

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | In progress: I'll commit, tag `step-00-done` and push in GitHub Desktop | Nothing yet |
| 2. The terminal | Yes | Nothing extra |
| 3. Reading TypeScript | Yes | Nothing extra |
| 4. HTTP, JSON and APIs | Yes | Nothing extra |
| 5. SQL basics | Yes | Nothing extra |
| 6. Keeping secrets safe | Yes | Nothing extra |
| 7. Working with Claude in a Claude project | Yes | Nothing extra |

## Reflection

- What I learned: setting up a forked repo with GitHub Desktop, and enforcing least-privilege rules so Claude can't commit, push or deploy.
- What was hard and how I got past it: cloning failed on a non-empty folder and Claude Code wasn't on my PATH. I cloned to a clean path and added it to my PATH myself.
- What I will learn next on my own: how a remote MCP server runs on Cloudflare Workers, ahead of Step 01.
