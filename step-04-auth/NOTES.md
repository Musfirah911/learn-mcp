https://learn-mcp-step-04.mirealliora.workers.dev/mcp

# Step 04 notes

## What I built

- Better Auth with a D1 database for sign-in data, using the `mcp()`, `cimd()`, `jwt()` and `organization()` plugins.
- A token guard on `/mcp`: requests without a valid Better Auth token are rejected.
- Per-user notes: KV keys are scoped to the signed-in user, so each user sees only their own notes.
- An admin-only `list_company_members` tool that checks the caller's role in their company.

## Tested

- Signed in from claude.ai and from ChatGPT, both through CIMD, as the same user.
- Saved, listed and read a note.
- `list_company_members` listed me as admin.

## Screenshots

- `claude.png`
- `chatgpt.png`

## Known gaps (for prompt 8)

- No autocomplete isolation test.
- No test with two users in the same company.

## Project defence

Video link: 

## Practice

Practice: 

## Reflection

What I learned: 

What was hard and how I got past it: 

What I'll learn next on my own: 
