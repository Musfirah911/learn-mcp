# Business oracle: Stockroom step 17

The answers here are compared with the deployed server by `scripts/verify-oracle.ts`.

- **Source sheet:** I exported my first company's rows from `staging.flat_sales` on the `step-11` Neon branch as a CSV (692 rows). The CSV is not committed.
- **Companies:** "first company" and "second company" are my two test companies. Both hold the same 2025 sample data, so the cross-tenant case uses an order that only the second company has.
- **Rule:** an answer is never changed to match the server. A mismatch is listed first, then I decide whether the oracle or the code is wrong.

Checked by Mireal:

## Match rule

- **Money:** exact to the cent. `$` and commas are ignored.
- **Counts:** exact.
- **Rankings:** the values must match in order. Tied entries may swap. For a tie at the cut-off, list every tied name; any of them passes.
- **Lists of orders:** the same order numbers and totals, in any order, with none missing or extra.
- **Empty:** no orders, a count of 0 and a total of 0.
- **Cross-tenant:** the first company finds nothing, and the second company finds the order (so the empty result means something).

## How to fill in

Write each answer after `Answer:` on the same line, in the format shown. Amounts look like `1234.56`.

## Q1. What were our total sales in March 2025?

Tool: `get_sales_summary` (sales chart). Match: money. Format: `<amount>`

Answer:

How I worked it out:

## Q2. What were our total sales in 2025?

Tool: `get_sales_summary` (sales chart). Match: money. Format: `<amount>`

Answer:

How I worked it out:

## Q3. Which month of 2025 had the highest sales?

Tool: `get_sales_summary` (sales chart). Match: money, ties allowed. Format: `<YYYY-MM> = <amount>` (tied months separated by `;`)

Answer:

How I worked it out:

## Q4. Who were our top 5 customers by money in 2025?

Tool: `get_sales_summary` (sales chart). Match: ranking. Format: `<name> = <amount>; <name> = <amount>; ...` (highest first)

Answer:

How I worked it out:

## Q5. Which orders did we get on 30 and 31 March 2025?

Tool: `list_orders` (orders table). Match: list of orders, date edge. Format: `<order no> = <total>; ...` or `none`

Answer:

How I worked it out:

## Q6. How many orders did Al-Noor place in 2025, and what was their total?

Tool: `list_orders` (orders table). Match: count and money. Format: `<count> | <amount>`

Answer:

How I worked it out:

## Q7. Which orders do we have from December 2024?

Tool: `list_orders` (orders table). Match: empty. Format: `none`, or `<order no> = <total>; ...`

Answer:

How I worked it out:

## Q8. What was our average order value in 2025?

Tool: `answer_business_question` (no widget). Match: money, average rounded to the cent. Format: `<amount>`

Answer:

How I worked it out:

## Q9. What were our 3 biggest orders of 2025?

Tool: `answer_business_question` (no widget). Match: ranking. Format: `<order no> = <total>; ...` (highest first)

Answer:

How I worked it out:

## Q10. Signed in as my first company: is there a Metro DIY order on 28 December 2026?

Tool: `list_orders` (orders table). Match: cross-tenant. The order exists only in my second company. Format: `none`

Answer:

How I worked it out:

## Wrong on purpose

The script also compares Q1's result with a total of -1.00, which no sales total can be. The comparison must report a mismatch; if it passes, the comparison is broken.
