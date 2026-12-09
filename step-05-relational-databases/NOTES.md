https://learn-mcp-step-05.mirealliora.workers.dev/mcp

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

## Normalizing, one form at a time

Each form is its own migration, so each step can be read, run and checked on its own. The in-between tables stay in the `staging` schema, and the final design lives in `public`. Every migration ends with a check that stops it if data was lost or contradicts itself, so a bad move fails loudly and is rolled back.

| Migration | Form | Creates | Rows |
| --- | --- | --- | --- |
| `0001_staging_flat_sales.sql` | none | `staging.flat_sales` | 692 |
| `0002_first_normal_form.sql` | 1NF | `staging.sales_1nf` | 698 |
| `0003_second_normal_form.sql` | 2NF | `staging.orders_2nf`, `staging.products_2nf`, `staging.order_lines_2nf` | 305, 16, 698 |
| `0004_third_normal_form.sql` | 3NF | `customers`, `categories`, `products`, `orders`, `order_items` | 12, 6, 16, 305, 698 |

### 1NF: one value per cell, and a real key

**Rule.** Every cell holds a single value, and every row can be told apart by a key made of the data itself.

**What breaks it.**
- `product_name` on rows 689 to 692 holds a list (`'Claw Hammer 16 oz; Tape Measure 5 m'`). You can't count hammers without parsing text.
- `unit_price` and `quantity` are empty on those rows, because one cell can't hold several of them.
- The only key is `row_no`, the spreadsheet's row number. It says where a row sits, not which sale it is.

**Migration 0002.** It creates `staging.sales_1nf` with the key `(org_id, order_no, product_name)`. Rows that were already atomic move across unchanged. The four list cells are split with `string_to_array` and `unnest`:
- The quantities come from the paper orders, written into the migration.
- Each unit price is the product's selling price on or before that day.
- A final check compares every order's total with the flat table and stops the migration if any total changed.

So the 4 list rows become 10 rows, one per product: 692 rows go in and 698 come out.

| order_no | product_name | unit_price | quantity | line_total |
| --- | --- | --- | --- | --- |
| SO-2025-0302 | Claw Hammer 16 oz | 12.50 | 3 | 37.50 |
| SO-2025-0302 | Tape Measure 5 m | 6.90 | 3 | 20.70 |

### 2NF: every column depends on the whole key

**Rule.** Be in 1NF, and every non-key column must depend on the whole key, not just part of it.

**What breaks it.** The key is `(org_id, order_no, product_name)`.
- `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `order_no` alone. That's why an order's customer was typed again on every line.
- `category` depends on `product_name` alone. That's why "Hand Tools" was typed on every hammer sale.
- `unit_price`, `quantity` and `line_total` depend on the whole key (what this order paid for this product), so they stay.

**Migration 0003.** It splits the 1NF table into three, one for each thing a part of the key identifies:
- `staging.orders_2nf`, keyed by `(org_id, order_no)`
- `staging.products_2nf`, keyed by `(org_id, product_name)`
- `staging.order_lines_2nf`, keyed by the full key, with foreign keys to the other two

`products_2nf` gets a `list_price`, the price of the product's latest sale.

**What it turned up.** For the orders table to work, `order_no → customer_city` must give one city per order. Four Al-Noor Traders orders from October gave two: Hyderabad on the first line and Karachi on the rest. The 1NF table could hold the contradiction, but 2NF makes it visible because an order row can hold only one city. The migration applies the confirmed fact (Al-Noor moved to Hyderabad on 1 October 2025). Any other contradiction would break the `orders_2nf` primary key and stop the migration, rather than let a guess pick a value. The same kind of guard checks that each product has only one category.

### 3NF: nothing depends on a non-key column

**Rule.** Be in 2NF, and no non-key column may depend on another non-key column. Every column depends on the key, the whole key and nothing but the key.

**What breaks it.**
- In `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email` (the customer), not on the order. The chain order → customer → city is a transitive dependency, so a customer's city was still copied onto each of their orders.
- In `order_lines_2nf`, `line_total` depends on `unit_price` and `quantity`, which are non-key columns. Stored, it can disagree with them.
- In `products_2nf`, `category` is a bare name. On its own that doesn't break 3NF, but it keeps the category anomalies: a category can't exist without a product, and deleting the ladder's only sale deleted "Access Equipment". Giving categories their own table lets them be listed, renamed in one place and given more facts later.

**Migration 0004.** It creates the final five tables, then loads them:
- `customers` holds one row per customer, with the city from their latest order (where they are now).
- `orders` points at its customer instead of copying the customer's details.
- `line_total` is dropped and computed as `quantity * unit_price` when it's needed.
- A last check refuses the migration unless all 698 lines and all $110,438.40 arrived.

One thing to note: `customers.city` is where the customer is now. If Stockroom ever needs to know where each order was delivered, that becomes a `ship_to_city` on `orders`, kept for the same reason as `unit_price` below.

### Why `order_items.unit_price` is a copy on purpose

`order_items.unit_price` looks like a duplicate of `products.list_price`, but it records a different fact:
- `list_price` is what the product costs today.
- `unit_price` is what this order was charged on the day it was placed.

The Cordless Drill rose from 89.00 to 94.00 on 1 July 2025. Its `list_price` is now 94.00, while its order lines keep 89.00 and 94.00. If order lines looked up the current list price instead, a price change would quietly rewrite every earlier invoice and last year's revenue. A fact that has to stay as it was when it happened belongs on the row that records the event, so this copy follows 3NF rather than breaking it.

### The company in every key

Every table has `org_id` (the company from step 4), and the company is part of every key (book lesson 19.7):
- Primary keys are `(org_id, customer_id)`, `(org_id, order_id)`, and `(org_id, order_id, product_id)` for order lines.
- Every foreign key includes `org_id`, for example `orders (org_id, customer_id) → customers (org_id, customer_id)`. So a row can only point at a row of the same company, and the database itself refuses an order that names another company's customer. `test/schema.test.ts` checks this.
- Names that must be unique are unique per company: `UNIQUE (org_id, email)`, `UNIQUE (org_id, order_no)`, `UNIQUE (org_id, name)`.

The other constraints:
- **NOT NULL** on every column.
- **CHECK** that quantities are above zero, prices are zero or more, emails are lower case and contain `@`, and names, cities and order numbers aren't blank.
- **Indexes** on the foreign keys and on `(org_id, order_date)`, because Postgres doesn't index foreign keys by itself.

### The anomalies, now

| Anomaly | Flat table | 3NF |
| --- | --- | --- |
| Update: move Al-Noor to a new city | 53 rows, and missing one gave two cities | 1 row in `customers` |
| Insert: add a product nobody has bought | refused, or a fake order skews the counts | a row in `products`, no order needed |
| Delete: cancel the ladder's only order | the ladder, its price and its category vanish | the order and its line go, the product and category stay |

### Demo company and your own company

The migrations load the sample sales into the demo company, `org_demo`. Your own company's ID is created by Better Auth when you sign in, so no migration can know it. Instead, a seed script copies the demo data into your company:

```bash
npm run auth:companies:local     # or auth:companies:remote: lists companies and their members
npm run neon:seed -- --org <your company ID>
```

The copy keeps the demo rows' IDs and changes only `org_id`, which is safe because every key includes the company. It runs in one transaction, so it copies all or nothing. If the company already has sales data, it does nothing.

### ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "UNIQUE per company, lower case"
        text city
    }
    categories {
        text org_id PK
        bigint category_id PK
        text name "UNIQUE per company"
    }
    products {
        text org_id PK, FK
        bigint product_id PK
        bigint category_id FK
        text name "UNIQUE per company"
        numeric list_price "price today, >= 0"
    }
    orders {
        text org_id PK, FK
        bigint order_id PK
        text order_no "UNIQUE per company"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        bigint order_id PK, FK
        bigint product_id PK, FK
        integer quantity "> 0"
        numeric unit_price "price paid, a copy on purpose"
    }
```

## Testing

Tested against the deployed server in Claude and ChatGPT:

- `claude.png`: Claude answers "revenue each month in 2025, and which month was strongest" (December, 16,682.80; year 110,438.40).
- `claude-schema.png`: Claude explains the five tables, how they connect, and why `order_items` keeps its own `unit_price`.
- `chatgpt.png`: ChatGPT answers the same revenue question. Its monthly figures match, but its stated yearly total (104,438.40) is wrong: the months add up to 110,438.40.
- `chatgpt-schema.png`: ChatGPT explains the same schema.


## Reflection

What I learned: How to take a messy spreadsheet through 1NF, 2NF and 3NF so each fact is stored once, and why unit_price stays on order_items as a copy on purpose. I also learned to put the company in every key so one company's rows can never point at another's.

What was hard and how I got past it: My network kept dropping connections to Neon and Cloudflare. I got past it by setting Node to use IPv4 first, re-running only the failed test file, signing in to Wrangler again, and restarting my laptop when the deploy kept timing out.

What I will learn next on my own: Writing SQL joins and GROUP BY queries by hand, so I can check the SQL an agent writes instead of just trusting it.