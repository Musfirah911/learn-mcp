https://learn-mcp-step-11.mirealliora.workers.dev/mcp

# Step 11 notes

## What I built
- **`UserState` Durable Object** (SQLite): one per signed-in user, named `org:<orgId>:user:<userId>` from the verified token, never from tool input. It holds the draft order and the rate-limit counter.
- **Four draft tools:** `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`.
- **Idempotent `submit_draft`:** the draft id and the resulting order id are stored in `UserState`, so a repeat returns the same order. Nothing is stored in Neon (no new migration). If Neon fails and the outcome is unknown, the draft stays "submitting" and the user is told to check `list_orders`.
- **Rate limit:** 20 write calls per user per rolling minute, applied to every tool that isn't read-only; the error is `RATE_LIMITED` with the seconds to wait.
- **24-hour alarm:** clears a draft untouched for a day, and forgets finished submissions after 7 days.

## Decisions and issues
- New Neon project (`frosty-brook-78774563`), because the old one was at its 10-branch limit. Branches `step-11` (deployed) and `step-11-dev`; migrations 0001–0012 applied.
- One new Hyperdrive (`learn-mcp-step-11`). Because of the free plan's 10-Hyperdrive limit, `HYPERDRIVE_ENTERPRISE_1` stays bound to step 10's `learn-mcp-step-10-enterprise-1` (`bf584c4da16e48ada6e3cd0f534b20c7`), so the enterprise tenant shares step 10's database. Step 11 doesn't create, reset or migrate anything there.
- **`ctx.exports` to a binding:** I first reached the object through `exports.UserState`. It passed the tests but was `undefined` when deployed ("Cannot read properties of undefined (reading 'getByName')"). I switched to a `USER_STATE` Durable Object binding (keeping the `exports.durableObject` SQLite entry), and tests now use the same binding.
- **Wrong branch at first:** I seeded and embedded the demo products on `step-11-dev` (what `.env` pointed at), but the deployed Worker's Hyperdrive uses `step-11`, so `find_products` still found nothing. I redid it on `step-11` and checked as `stockroom_connector`.
- **Test-branch expiry:** each test run's Neon branch expired after 60 minutes, and the full suite takes longer, so later files failed with "password authentication failed". The expiry is now 4 hours.

## Testing
- **Claude and ChatGPT:** built a draft over several messages, submitted it (a repeat returned the same order), and hit `RATE_LIMITED` on both. Screenshots in this folder: `claude.png`, `claude-rate-limited.png`, `chatgpt-1.png`, `chatgpt-2.png`, `chatgpt-rate-limited.png`, plus `do-namespace.png`.
- **Namespace** (`npx cf durable-objects namespaces list`): `learn-mcp-step-11_UserState`, SQLite.
- **Tests:** `user-state.test.ts`, `draft-tools.test.ts` and `rate-limit.test.ts` pass.
- **Full suite** 27/28 files, 504/505 tests; the one failure (query-check, Neon connection drop) passed on rerun.

## Pratice Questions:

Practice: 1A, 2D, 3D, 4C, 5B, 6D, 7A, 8B, 9C, 10C, 11D, 12B, 13A, 14C, 15D

## Reflection:

What I learned: I learned that a Durable Object is like one small store for each user, so the draft order stays saved between messages and the rate limit is exact even if two calls come at the same time, and the /mcp handler still keeps nothing in memory.

What was hard and how I got past it: The hardest part was the free limits, Neon was full at 10 branches and Cloudflare was full at 10 Hyperdrives, so I made a new Neon project and shared step 10's enterprise Hyperdrive without breaking my old steps, and then the draft tools gave a getByName error on the live server, which got fixed when we switched to a proper USER_STATE binding.

What I will learn next on my own: I want to learn how to make submit_draft fully safe from double orders by saving the draft ID with the order in Neon, and when one object per company is better than one per user.
