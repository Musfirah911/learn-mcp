https://learn-mcp-step-06.mirealliora.workers.dev/mcp

# Step 06 notes

## Which check catches which bug

I planted each bug on its own, ran `npx vitest run test/data-matrix.test.ts test/query-check.test.ts test/roles.test.ts` (as `stockroom_connector`, on a throwaway Neon branch), recorded what went red, then removed it.

| Planted bug | How I planted it | Data matrix (`data-matrix.test.ts`) | Query check (`query-check.test.ts`) | Catalog check (`roles.test.ts`) |
|---|---|---|---|---|
| **A.** A policy whose `WITH CHECK` is `true` | Temporary migration `0008_bug_a.sql`: `ALTER POLICY tenant_isolation ON public.orders WITH CHECK (true)` | **Red** (2 tests): "refuses Bob an order or an order line in Alice's company (WITH CHECK)" and "refuses the same with no company set". Bob, and a transaction with no company, could insert an order into Alice's company. | Green: it only reads, and `USING` still hid Alice's rows. | **Red**: public.orders' policy no longer matches the expected `with_check`. |
| **B.** A query outside `forTenant` | `list_orders` used `withClient(env.HYPERDRIVE.connectionString, …)` with the company from the token, but never set `app.tenant_id` | **Red** (2 tests): "lists her own marker order" (Alice got `[]`) and "pages through all of Bob's orders" (one empty page). With no company set the policy fails closed, so the tool sees nothing. | Green: the SQL itself is fine. | Green. |
| **C.** A tool query with no `org_id` in its `WHERE` | In `describeTables` (describe_schema), the orders count lost `WHERE org_id = $1` | **Green** (all tests). Row-level security still limited the count to Bob's own orders, so no tool answer changed. | **Red**: "describe_schema: the tables and their row counts". As `neondb_owner`, which bypasses row-level security, the count included every company's orders and no longer matched the connector's answer. | Green. |

### Why bug C needs a different check
The matrix tests the database's promise: as one company, through every table and every tool, you can't see or write another company's rows. Bug C doesn't break that promise, because row-level security quietly does the query's job. That's why the matrix can't see it. The risk shows up later: if the role ever gets `BYPASSRLS`, a policy is dropped, or the table moves to a dedicated database without RLS (step 7), that query leaks at once.

The query check removes the safety net on purpose. It runs every business query in `src/sales/` twice for the same company: once as the connector under RLS, and once as the owner, which bypasses RLS. A query that filters by `org_id` itself gives the same answer both ways. One that leans on RLS returns more rows, or bigger counts and sums, or Alice's marker rows.

Two guards stop it passing for the wrong reason:
- A test confirms the owner really sees more than one company.
- A test fails if any tool file in `src/tools/` runs SQL of its own, so every query lives where the check can run it. `list_company_members` is the exception: it reads Better Auth's member table in D1, not Neon.

### Why bug B is still a bug, though nothing leaked
Because RLS fails closed, a query outside `forTenant` sees nothing rather than everything. So the matrix catches bug B through its positive half: Alice must see her own marker rows. A matrix that only checked "Bob sees none of Alice's rows" would have passed with this bug.

## The checks, in one line each
- **Data matrix:** as one company, against every table (read, insert, no company set) and every tool option, find nothing of another company's, and still see your own.
- **Query check:** every business query gives the same answer with and without row-level security, so the code doesn't lean on it.
- **Catalog check:** RLS is enabled and forced with the expected policy on every table, the connector role has no `BYPASSRLS` and only its listed grants, nobody can `TRUNCATE`, and there are no SECURITY DEFINER functions, unsafe views or materialized views.

## Practice Questions

Practice: 1B, 2C, 3D, 4D, 5B, 6A, 7D, 8D, 9C, 10B

## Reflection

What I learned: how Hyperdrive pools connections, why the company must be set inside each transaction, and how forced row-level security keeps each company's rows apart even when a query forgets its org_id filter.
What was hard and how I got past it: keeping the dev and production branches straight. My connector string went stale and Hyperdrive pointed at dev, so I fixed both and now check the ep- host before every run.
What I will learn next on my own: I'll revise the practice questions I missed, especially forced row-level security for table owners, per-transaction settings and identical "not found" errors.