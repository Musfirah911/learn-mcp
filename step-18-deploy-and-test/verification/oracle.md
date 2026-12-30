# Business oracle: Stockroom step 17

The answers here are compared with the deployed server by `scripts/verify-oracle.ts`.

- **Source sheet:** I exported my first company's rows from `staging.flat_sales` on the `step-11` Neon branch as a CSV (692 rows). The CSV is not committed.
- **Companies:** "first company" and "second company" are my two test companies. Both hold the same 2025 sample data, so the cross-tenant case uses an order that only the second company has.
- **Rule:** an answer is never changed to match the server. A mismatch is listed first, then I decide whether the oracle or the code is wrong.

Checked by: Musfirah Tabassum, 28 December 2026 

## Match rule

- **Money:** exact to the cent. `$` and commas are ignored.
- **Counts:** exact.
- **Rankings:** the values must match in order. Tied entries may swap. For a tie at the cut-off, list every tied name; any of them passes.
- **Lists of orders:** the same order numbers and totals, in any order, with none missing or extra.
- **Empty:** no orders, a count of 0 and a total of 0.
- **Cross-tenant:** the first company finds nothing, and the second company finds the order (so the empty result means something).

## How to fill in

Write each answer after `Answer:`, in the format shown. A list may also go one item per line. Amounts look like `1234.56`.

## Q1. What were our total sales in March 2025?

Tool: `get_sales_summary` (sales chart). Match: money. Format: `<amount>`

Answer: 9266.45

How I worked it out: I ran a SQL query in Neon on the old sales sheet (staging.flat_sales). It added up line_total for my company from 1 March 2025 up to, but not including, 1 April 2025.

## Q2. What were our total sales in 2025?

Tool: `get_sales_summary` (sales chart). Match: money. Format: `<amount>`

Answer: 110438.40

How I worked it out: Same query as question 1, but I changed the dates to cover all of 2025.

## Q3. Which month of 2025 had the highest sales?

Tool: `get_sales_summary` (sales chart). Match: money, ties allowed. Format: `<YYYY-MM> = <amount>` (tied months separated by `;`)

Answer: 2025-12, 16682.80

How I worked it out: I grouped the 2025 sales by month in Neon, added up line_total for each month, and sorted them from highest to lowest. December came first.

## Q4. Who were our top 5 customers by money in 2025?

Tool: `get_sales_summary` (sales chart). Match: ranking. Format: `<name> = <amount>; <name> = <amount>; ...` (highest first)

Answer: City Paints & Tools 14476.35
Corner Hardware 12341.55
Harbor Fixtures 11026.60
Peshawar Home Centre 10416.50
Al-Noor Traders 9632.90

How I worked it out: I added up line_total for each customer in 2025 in Neon, sorted them from highest to lowest, and took the first five. All 12 customers together add up to my 2025 total, so nothing is missing.

## Q5. Which orders did we get on 29 and 30 March 2025?

Tool: `list_orders` (orders table). Match: list of orders, date edge. Format: `<order no> = <total>; ...` or `none`

Why these dates: there is no order on 31 March, so asking for 30 and 31 March couldn't show whether the last day was left out. 30 March has an order.

Answer: SO-2025-0073, 2025-03-29, Green Valley Mart, 190.90
SO-2025-0074, 2025-03-30, Northline Electricals, 98.00

How I worked it out: I listed the orders dated 29 and 30 March 2025 in Neon and added up line_total for each order. I chose 30 March as the last day because it has an order, so the check fails if the last day is left out.

## Q6. How many orders did Al-Noor place in 2025, and what was their total?

Tool: `list_orders` (orders table). Match: count and money. Format: `<count> | <amount>`

Answer: 23 orders, 9632.90

How I worked it out: I counted Al-Noor Traders' different order numbers in 2025 and added up their line_total in Neon. I counted each order number once, because one order can have several rows.

## Q7. Which orders do we have from December 2024?

Tool: `list_orders` (orders table). Match: empty. Format: `none`, or `<order no> = <total>; ...`

Answer: 0

How I worked it out: I counted the orders dated December 2024 in Neon and found none, so Stockroom should say nothing was found and not invent any.

## Q8. What was our average order value in 2025?

Tool: `answer_business_question` (no widget). Match: money, average rounded to the cent. Format: `<amount>`

Answer: 362.09

How I worked it out: I divided my 2025 total (110438.40) by the number of different orders (305), and rounded to two decimals. I divided by orders, not rows, because one order can have several rows.

## Q9. What were our 3 biggest orders of 2025?

Tool: `answer_business_question` (no widget). Match: ranking. Format: `<order no> = <total>; ...` (highest first)

Answer: SO-2025-0297, 2025-12-27, Corner Hardware, 1696.40
SO-2025-0279, 2025-12-05, City Paints & Tools, 1659.00
SO-2025-0300, 2025-12-30, Peshawar Home Centre, 1622.40

How I worked it out: I added up line_total for each order in 2025 in Neon and sorted them from highest to lowest. I looked at the top five to check for a tie, and there wasn't one.

## Q10. Signed in as my first company: is there a Metro DIY order on 28 December 2026?

Tool: `list_orders` (orders table). Match: cross-tenant. The order exists only in my second company. Format: `none`

Answer: none

How I worked it out: I booked this order myself on 28 December 2026, signed in as my second company. My first company has no such order, so it must not see it.

## Wrong on purpose

The script also compares Q1's result with a total of -1.00, which no sales total can be. The comparison must report a mismatch; if it passes, the comparison is broken.
