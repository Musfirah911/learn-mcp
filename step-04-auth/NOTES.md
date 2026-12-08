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

Both gaps are now covered by tests in prompt 8.

## Project defence

Video link: https://drive.google.com/file/d/1xfl6f5SVo2D0ptmBYz4bO8n1i8Xua4h3/view?usp=sharing

## Practice

Practice: 1B, 2B, 3D, 4A, 5B, 6C, 7A, 8D, 9C, 10A

## Reflection

What I learned: How OAuth sign-in works for an MCP server: the 401 response points the client to the sign-in page, and every request then carries a token. The server takes the user and company from that token, never from the model, and uses them in every note key so each user only sees their own notes.

What was hard and how I got past it: Wrangler kept timing out because of my network, and I fixed it by making Node use IPv4 first. The defence video was also hard: my first recording was over 8 minutes, so I trimmed it and sped it up in Clipchamp, then recorded the missing parts separately.

What I'll learn next on my own: How one user can belong to more than one company and switch between them, which step 7 covers, and how single sign-on (SSO) with a company's own login works, since I skipped the optional prompt 9.
