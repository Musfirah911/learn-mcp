https://learn-mcp-step-08.mirealliora.workers.dev/mcp

# Step 08 notes

## Retrieval results

Run from `evals/retrieval.json` (also runs in CI with the test embedder).

- **Found in the top three:** 10 of 10 answerable questions (real bge-m3)
- **Abstentions:** 2 of 2 out-of-scope questions correctly got "no answer"
- **Threshold I chose:** 0.6 for policy search. Answerable questions scored at least 0.711 and off-topic ones at most 0.450, so 0.6 sits in the middle of the gap. With only two off-topic questions, that gap is thin evidence. Product search has its own threshold of 0.4, because a correct product-code match scored 0.47.

## Deployed test results

Tested against the live server above.

- **Cited answer:** "Can I give a 15% discount to a new customer?" The shared company got: up to 10% on your own (discounts, line 4), 10–15% needs sales manager approval (line 5), and 15% is the maximum (line 6).
- **Abstention:** "Do we offer free shipping to Gilgit?" Both companies replied that the policies don't cover it and to ask a manager.
- **Tenant isolation:** The same discount question asked by the enterprise company returned its own rule (up to 5%, then Account Director approval up to 8%, discounts lines 4–5) and never the shared company's 10% rule. A test also proves that one company's search never returns another company's passage, for shared vs shared and shared vs enterprise.

## Screenshots

- `claude.png`: the shared-tier company in Claude, with a cited discount answer and the Gilgit abstention
- `chatgpt.png`: the enterprise company in ChatGPT, with its own 5% discount rule and the Gilgit abstention

## Notes and limits

- The enterprise company uses its own database (`stockroom_enterprise_1`) on the same Neon branch, not a separate project.
- Hybrid search was tested on 3 product-code questions (650W, 18V, 115 mm). Search by meaning already ranked them first, so it wasn't added.
- HNSW index added (migration 0011). At 35 passages, EXPLAIN shows a sequential scan (~0.2 ms). At 20,000 test rows the index is used (~2 ms vs ~61 ms).
- Cost per 1,000 passages: ~12 MB of storage (vectors + index) and about 43 Workers AI neurons, which fits within the free allowance.
- Neon roles are branch-wide: running the connector script for a second database resets the connector password, so both Hyperdrive configs must be updated together.

Practice: 

## Project defence

Practice: 1A, 2D, 3B, 4C, 5B, 6C, 7D, 8B, 9B, 10D, 11D, 12C, 13C, 14A, 15A

## Reflection

What I learned: How search by meaning works with pgvector: each policy rule is one passage with its own embedding, cosine distance finds the closest rules, and a threshold makes the tool say "not covered" instead of giving a wrong rule. A fixed question set in CI is what proves retrieval still works after a change.
What was hard and how I got past it: After deploying, the connector failed with a password error. Neon roles belong to the whole branch, so running the connector script for the enterprise database had reset the password the shared Hyperdrive used. I fixed it by updating both Hyperdrive configs with the same new password, then added the new companies to the tenants catalog and seeded them.
What I will learn next on my own: How to tune HNSW settings like ef_search when one big table holds many companies, so small companies still get three results.