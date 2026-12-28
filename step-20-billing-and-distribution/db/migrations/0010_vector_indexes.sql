-- 0010: HNSW indexes for the two searches by meaning (book lesson 19.14).
--
-- Before this migration, a search reads every passage of the company (found
-- through the primary key, which starts with org_id), measures the distance
-- to each one and keeps the nearest three: an exact answer, in well under a
-- millisecond at a few dozen passages (npm run db:explain shows the plan).
--
-- HNSW (hierarchical navigable small world) is a graph of the vectors, each
-- linked to its near neighbours, which a search walks from far to near
-- instead of measuring every row. It is APPROXIMATE: it can miss a true
-- nearest neighbour, in exchange for touching a few hundred rows instead of
-- all of them. It starts to matter when a scan of the company's rows gets
-- slow: tens of thousands of passages for one company, or a table so large
-- the rows no longer stay in memory. Until then the planner keeps choosing
-- the exact scan, and that is the right choice.
--
-- vector_cosine_ops: the index is built for the <=> (cosine distance)
-- operator, the one src/search.ts orders by. An index for another distance
-- (<-> Euclidean, <#> inner product) would never be used by these queries.
--
-- One index across every company, on purpose: a per-company index would mean
-- one per company per table. The catch is that the index finds the nearest
-- vectors of ALL companies first, and only then does org_id = $1 keep this
-- company's. With many companies, the first 40 candidates (hnsw.ef_search)
-- could all belong to others, and a search would come back empty: a false
-- abstention. So src/search.ts sets hnsw.iterative_scan = strict_order for
-- each search's transaction, and the index keeps walking until it has enough
-- of the company's own rows.
--
-- Row-level security is unchanged: an index never shows a row the policy
-- hides. NULL description embeddings (products not embedded yet) are simply
-- not in the index.

CREATE INDEX policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX products_description_embedding_hnsw
  ON public.products USING hnsw (description_embedding vector_cosine_ops);
