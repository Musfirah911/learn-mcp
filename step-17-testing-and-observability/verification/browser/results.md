# Level 3: the widgets in a real browser

- **Run:** 2026-12-28T11:27:56.716Z by `npm run verify:browser`
- **Server:** https://learn-mcp-step-17.mirealliora.workers.dev
- **Local commit when run:** ec0e5b4 (the deployed commit is not read from the server)
- **Host:** MCP Apps basic-host v2.0.4, in Chrome 159.0.8154.113, visible window, driven by Playwright
- **Users:** my two test users, signed in by hand. Token scope `openid sales:read`; only read tools were passed on.

## Why Playwright and basic-host

I first chose Claude in Chrome on claude.ai and chatgpt.com. Its site permissions refused both sites and I found no setting to change that, so I changed the browser driver to Playwright with the MCP Apps basic-host, which this step's README allows.

**basic-host is a test host. It is not claude.ai or ChatGPT**, and this run proves nothing about how they render the widgets or choose tools. My manual pass on 26 to 28 December covered the real apps.

basic-host has no sign-in and the server sends no CORS headers, so the script passes requests through a local address that adds the access token. The tools are called with arguments the script sets; no model picks them.

## Results

| Question | What the widget showed | Oracle answer | Match | Console errors | Screenshot |
| --- | --- | --- | --- | --- | --- |
| Q1: What were our total sales in March 2025? | Sales by month: 25 orders, 345 units, $9,266.45 | 9266.45 | match | 2 | [q1-march-total.png](q1-march-total.png) |
| Q2: What were our total sales in 2025? | Sales by month: 305 orders, 4506 units, $110,438.40 | 110438.40 | match | 1 | [q2-year-total.png](q2-year-total.png) |
| Q3: Which month of 2025 had the highest sales? | Highest of 12 rows shown: 2025-12 = 16682.80 | 2025-12 = 16682.80 | match | 1 | [q3-best-month.png](q3-best-month.png) |
| Q4: Who were our top 5 customers by money in 2025? | City Paints & Tools = 14476.35; Corner Hardware = 12341.55; Harbor Fixtures = 11026.60; Peshawar Home Centre = 10416.50; Al-Noor Traders = 9632.90 | City Paints & Tools = 14476.35; Corner Hardware = 12341.55; Harbor Fixtures = 11026.60; Peshawar Home Centre = 10416.50; Al-Noor Traders = 9632.90 | match | 1 | [q4-top-customers.png](q4-top-customers.png) |
| Q5: Which orders did we get on 29 and 30 March 2025? | 2 orders match, worth $288.90 Rows: SO-2025-0074 = 98.00; SO-2025-0073 = 190.90 | SO-2025-0073 = 190.90; SO-2025-0074 = 98.00 | match | 1 | [q5-march-29-30-orders.png](q5-march-29-30-orders.png) |
| Q6: How many orders did Al-Noor place in 2025, and what was their total? | 23 orders match, worth $9,632.90 | 23 orders, 9632.90 | match | 1 | [q6-al-noor-orders.png](q6-al-noor-orders.png) |
| Q7: Which orders do we have from December 2024? | 0 orders match, worth $0.00 No orders on this page. Previous Next | none (0) | match | 1 | [q7-december-2024-empty.png](q7-december-2024-empty.png) |
| Q10: First company: is there a Metro DIY order on 28 December 2026? | 0 orders match, worth $0.00 No orders on this page. Previous Next | none | match | 1 | [q10-metro-diy-first-company.png](q10-metro-diy-first-company.png) |
| Q10 control: Second company: show me the Metro DIY order of 28 December 2026. | 1 order match, worth $200.50 Rows: SO-2026-0003 = 200.50 | the second company finds the order | match | 1 | [q10-metro-diy-second-company.png](q10-metro-diy-second-company.png) |
| Bad case: Orders from 31 December 2025 to 1 January 2025 (a backwards range). | The date range is backwards: the start date 2025-12-31 is after the end date 2025-01-01. Swap them and try again. | refused, with a plain sentence | match | 1 | [bad-backwards-date-range.png](bad-backwards-date-range.png) |

Q8 and Q9 have no widget, so they aren't here (`scripts/verify-oracle.ts` covers them). The bad case isn't in the oracle: its pass rule is that the widget shows the server's plain sentence and no raw error.

## Console errors

The favicon 404 is basic-host's. The 405 is the script's pass-through refusing the client's optional GET stream; it is not the server's answer. No console error came from a widget.

- Q1: host or network: Failed to load resource: the server responded with a status of 404 (Not Found) (http://localhost:8080/favicon.ico)
- Q1: host or network: Failed to load resource: the server responded with a status of 405 (Method Not Allowed) (http://127.0.0.1:3001/mcp)
- Q2: host or network: Failed to load resource: the server responded with a status of 405 (Method Not Allowed) (http://127.0.0.1:3001/mcp)
- Q3: host or network: Failed to load resource: the server responded with a status of 405 (Method Not Allowed) (http://127.0.0.1:3001/mcp)
- Q4: host or network: Failed to load resource: the server responded with a status of 405 (Method Not Allowed) (http://127.0.0.1:3001/mcp)
- Q5: host or network: Failed to load resource: the server responded with a status of 405 (Method Not Allowed) (http://127.0.0.1:3001/mcp)
- Q6: host or network: Failed to load resource: the server responded with a status of 405 (Method Not Allowed) (http://127.0.0.1:3001/mcp)
- Q7: host or network: Failed to load resource: the server responded with a status of 405 (Method Not Allowed) (http://127.0.0.1:3001/mcp)
- Q10: host or network: Failed to load resource: the server responded with a status of 405 (Method Not Allowed) (http://127.0.0.1:3001/mcp)
- Q10 control: host or network: Failed to load resource: the server responded with a status of 405 (Method Not Allowed) (http://127.0.0.1:3001/mcp)
- Bad case: host or network: Failed to load resource: the server responded with a status of 405 (Method Not Allowed) (http://127.0.0.1:3001/mcp)

## Notes on this run

- **Widget wording, not fixed:** the orders table says "1 order match" (it should be "1 order matches"). See `q10-metro-diy-second-company.png`.
- **Screenshots:** the host's theme button covers a little of the right edge in `q2-year-total.png`, `q3-best-month.png` (part of the September revenue, shown in full on its bar) and `q6-al-noor-orders.png` (the Next button). The script hides it on later runs. Q2 and Q3 show the same view.
- **Deployed version:** `cf workers deployments list` showed the latest deployment at 2026-12-28 08:57 UTC, after the last commit that changed `src/` or `widgets/` (1ddf5ab). That doesn't prove which commit was deployed.
- **First attempt:** sign-in failed with "That didn't work" because the script created the signed link when the window opened, and it was submitted just over 10 minutes later (400). The script now creates it on "Start sign-in".
- **Written to the server:** no business data. Each run registers one OAuth client named `verify-browser`, and signing in creates sessions.
