-- 0011: HNSW indexes for search by meaning (book lesson 19.13).
--
-- EXPLAIN at a few dozen passages showed a Seq Scan, with or without an index:
-- reading every row is cheaper than walking a graph. At about 20,000 passages
-- (one company or all together) the same query took ~61 ms as a Seq Scan and
-- ~2 ms with this index. So the index changes nothing for the demo data and
-- starts to matter in the thousands, which is where real clients end up.
--
-- vector_cosine_ops matches the <=> operator the search queries use; with a
-- different operator class the planner would not use the index.
--
-- Two things to know before relying on it:
--   1. The index covers every company's vectors. The company filter
--      (org_id = ...) is applied after the index scan, so a small company in a
--      big database can get fewer than 3 results back. The retrieval question
--      set (evals/) is the check; for a large company, raise hnsw.ef_search or
--      turn on hnsw.iterative_scan with set_config(..., true) in the transaction.
--   2. HNSW is approximate: it can miss the true nearest passage. Row-level
--      security still decides which rows may be returned, whatever the index says.

CREATE INDEX policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX products_description_embedding_hnsw
  ON public.products USING hnsw (description_embedding vector_cosine_ops);
