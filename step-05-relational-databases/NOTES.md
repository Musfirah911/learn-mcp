# Step 05 notes

## The flat spreadsheet and its anomalies

Migration `db/migrations/0001_staging_flat_sales.sql` loads a year of sales (2025) into `staging.flat_sales`: 692 rows, one per order line, 305 orders from 12 customers, 16 products in 6 categories, $110,438.40 of revenue. Every row repeats the customer's name, email and city and the product's name, category and price, and four hand-typed rows (SO-2025-0302 to 0305) put several products in one cell.

The queries below ran on my dev Neon branch. The ones that change data ran inside `BEGIN ... ROLLBACK`, so the table still has its 692 rows.

### Update anomaly

One fact, a customer's city, is stored on every row of every order that customer placed. Al-Noor Traders moved to Hyderabad in October and only some rows were changed, so the sheet now gives one customer two cities:

```sql
SELECT customer_name, customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE customer_name = 'Al-Noor Traders'
GROUP BY 1, 2;
```

| customer_name   | customer_city | rows |
| --------------- | ------------- | ---- |
| Al-Noor Traders | Karachi       | 47   |
| Al-Noor Traders | Hyderabad     | 6    |

```sql
SELECT customer_name, string_agg(DISTINCT customer_city, ', ') AS cities
FROM staging.flat_sales
GROUP BY customer_name
HAVING count(DISTINCT customer_city) > 1;
```

| customer_name   | cities             |
| --------------- | ------------------ |
| Al-Noor Traders | Hyderabad, Karachi |

Fixing it means rewriting every one of those rows, and missing any of them leaves the mismatch above:

```sql
UPDATE staging.flat_sales SET customer_city = 'Hyderabad'
WHERE customer_name = 'Al-Noor Traders';
-- UPDATE 53
```

### Insert anomaly

A product can only be written down as part of a sale, so a product nobody has bought yet can't be added:

```sql
INSERT INTO staging.flat_sales (row_no, org_id, product_name, category, unit_price, line_total)
VALUES (10000, 'org_demo', 'Pipe Wrench 14 in', 'Hand Tools', 21.00, 0);
-- ERROR 23502: null value in column "order_no" of relation "flat_sales" violates not-null constraint
```

The workaround, a made-up order, gets the product in but makes the business numbers wrong:

```sql
INSERT INTO staging.flat_sales VALUES
  (10000, 'org_demo', 'NOT-AN-ORDER', current_date, '(none)', '(none)', '(none)',
   'Pipe Wrench 14 in', 'Hand Tools', 21.00, 0, 0);

SELECT count(DISTINCT order_no) AS orders, count(DISTINCT customer_name) AS customers
FROM staging.flat_sales;
```

| orders | customers |
| ------ | --------- |
| 306    | 13        |

The real figures are 305 orders and 12 customers.

### Delete anomaly

The 6-step ladder, its price and its category exist on one row only, its single sale:

```sql
SELECT row_no, order_no, customer_name, product_name, category, unit_price
FROM staging.flat_sales
WHERE category = 'Access Equipment';
```

| row_no | order_no     | customer_name | product_name            | category         | unit_price |
| ------ | ------------ | ------------- | ----------------------- | ---------------- | ---------- |
| 688    | SO-2025-0301 | Metro DIY     | Aluminium Ladder 6-step | Access Equipment | 79.00      |

When Metro DIY cancels that order, the product and its category go with it:

```sql
DELETE FROM staging.flat_sales WHERE order_no = 'SO-2025-0301';
-- DELETE 1

SELECT
  (SELECT count(*) FROM staging.flat_sales WHERE product_name = 'Aluminium Ladder 6-step') AS ladder_rows,
  (SELECT count(*) FROM staging.flat_sales WHERE category = 'Access Equipment')        AS category_rows;
```

| ladder_rows | category_rows |
| ----------- | ------------- |
| 0           | 0             |

### Why

All three come from the same cause: facts about customers and products are stored inside order lines rather than in their own tables. Normalizing to 3NF (next) gives each fact one home.
