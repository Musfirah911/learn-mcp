https://learn-mcp-step-07.mirealliora.workers.dev/mcp

# Step 07 notes

## Deployed test results

Tested against the live server above, with two companies (A and B).

- **Settings stay separate per company.** Company A's settings are USD with a threshold of 2500. Company B's are PKR. Changing one company's settings never showed up in the other's.
- **A member can't change settings.** A user with the member role asked to update the company settings and was refused.
- **Orders don't cross companies.** B created order SO-2019-0001. When A asked for SO-2019-0001, A got "not found", the same answer A gets for a made-up order number, so A can't even tell the order exists.
- **Switching company needs a reconnect.** The company comes from the token chosen when the user connects, and no tool takes a company ID, so working as another company means disconnecting and connecting again.

## Screenshots

- `claude.png`: Claude, each company seeing only its own data, and the cross-company request refused
- `claude-settings.png`: Claude, the separate per-company settings
- `chatgpt.png`: ChatGPT, each company seeing only its own data
- `chatgpt-member-refused.png`: ChatGPT, a member refused a settings change

## Notes and limits

- **Enterprise database:** the dedicated-tier company's database is a second database in the same Neon project, not a separate Neon project.
- **SSO:** per-company SSO is covered by unit tests, but I haven't tried it with a real identity provider.

## Practice Questions

Practice: 1D, 2B, 3A, 4C, 5B, 6D, 7C, 8A, 9D, 10C

## Reflection

What I learned: The company has to come from the verified token, never from tool input, and every key, query and test has to carry it. That way one company can never see another's data, whether it's on the shared tier or its own database.
What was hard and how I got past it: My laptop shut down halfway through prompt 5, so I checked git status, found the work was saved but not committed, and had Claude Code finish it, create the missing KV namespace and apply migration 0009. When testing two users, the browser kept signing me in as the wrong one, so I used an incognito window for User B. User A's company had no orders, so I seeded it. ChatGPT didn't use the connector until I switched it on from the + menu. The invitation was blocked because the server sends no email and User B's email wasn't verified, so as Stockroom support I marked it verified in D1 myself.
What I will learn next on my own: How real single sign-on works with a provider like Okta, since I've only unit-tested it so far.
