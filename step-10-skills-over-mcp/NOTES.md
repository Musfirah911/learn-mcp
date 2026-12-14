Live /mcp URL: https://learn-mcp-step-10.mirealliora.workers.dev/mcp

# Step 10: Skills over MCP

## Setup
- Migration 0012 applied to production `step-10` (shared `neondb` and `stockroom_enterprise_1`). Both at 0012, 0 pending.
- Two companies on the live server (both tier `shared`):
  - Company 1 (Claude): `h5wgmjk3LL0p99i13xP6cOZtW3dV5Edm`
  - Company 2 (ChatGPT, second Google account): `E8Jmt5Y299YZOQ0JWNGeJ7fCyfZhlHw5`

## Test notes
- **Playbooks set** with `update_company_playbook` as admin:
  - Company 1: target 50000, terms "Net 30, 5% off over 100 units", sign-off 1. Sales lead reviews, 2. Finance approves.
  - Company 2: target 20000, terms "Prepaid only", sign-off 1. Owner signs.
  - ChatGPT asked to confirm before saving, so the confirm-before-write rule works.
- **Data note:** the sample sales data ends at Dec 2025, so November 2026 returns 0 orders. I used November 2025 (25 orders, 16,002.70 USD, 680 units).
- **Claude (company 1):** said it was loading the monthly sales review workflow, read settings first, then ran the tools. The review had Headline, What happened, Recommendations and Gaps, and quoted the 50,000 target, the terms and both sign-off steps. Only normal tool-call approvals appeared. Claude used both skills.
- **ChatGPT (company 2):** the review used company 2's own values (20,000, "Prepaid only", "Owner signs") but not the skill's shape (no Headline / What happened / Recommendations / Gaps). When asked, it said no skills were loaded.
- **Isolation:** asking company 2 for its sign-off steps and target returned only 20,000 and "Owner signs". Nothing from company 1 leaked.
- **MCP Inspector (v2.19.0):** connected over Streamable HTTP as company 1. The Skills tab lists `monthly-sales-review` and `company-playbook`. `monthly-sales-review` shows Conformance 0 errors, 0 warnings, 2 resource files. Verify all: [RESULT]. `company-playbook` showed company 1's values (50000, Net 30, two sign-off steps).
- **Test suite:** all 25 files, 462 tests pass. The first full run (62 min) failed because the Neon test branch disappeared mid-run, and some test expectations were stale after step 10 (company_playbook table, update_company_playbook tool, skill:// template). I updated those without weakening any security check and reran in two parts.

## Video Link 

Link: https://drive.google.com/file/d/1Z6x2eXwpK_WiZH-6zKOUpNODtUO_L2DU/view?usp=sharing

## Client support status
- Claude: loads and uses skills from the server.
- ChatGPT: does not load skills from the server yet (Partial). It still uses the tools and per-company settings correctly.

## Screenshots
- `claude-1.png`, `claude-2.png`, `claude-3.png`: Claude's monthly review for company 1
- `chatgpt.png`: ChatGPT's monthly review for company 2

## Practice Questions

Practice: 1B, 2C, 3D, 4B, 5C, 6A, 7D, 8B, 9A, 10A, 11C, 12A, 13A, 14D, 15D

## Reflection

What I learned: An MCP server can share skills, not only tools. I moved the monthly review procedure out of the tool descriptions and into a skill, so the tools stay simple. The company-playbook skill shows each company only its own target, terms and sign-off steps.

What was hard and how I got past it: November 2026 returned 0 orders. The sample data ends in 2025, so I used November 2025. ChatGPT used the right values but not the review format. I found it doesn't load skills from servers yet, so I noted it as a client limit, not a bug.

What I will learn next on my own: How to write evals that check whether different clients actually pick up and follow a skill, and how to version skills so changes don't break existing companies.