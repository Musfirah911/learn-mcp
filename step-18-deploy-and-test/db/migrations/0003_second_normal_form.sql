-- 0003: second normal form (2NF).
--
-- The rule: be in 1NF, and every non-key column must depend on the whole key,
-- not on part of it.
--
-- The key of staging.sales_1nf is (org_id, order_no, product_name). Its columns:
--   * order_date, customer_name, customer_email, customer_city depend on the
--     order alone (order_no). Part of the key: breaks 2NF. This is why an
--     order's customer was typed again on every one of its lines.
--   * category depends on the product alone (product_name). Part of the key:
--     breaks 2NF. This is why "Hand Tools" was typed on every hammer sale.
--   * unit_price, quantity and line_total depend on the whole key: what this
--     order paid for this product, and how many. They stay on the line.
--
-- The fix: three tables, one per thing the key's parts identify.
--   orders_2nf       key (org_id, order_no)                 facts about an order
--   products_2nf     key (org_id, product_name)             facts about a product
--   order_lines_2nf  key (org_id, order_no, product_name)   facts about a line
--
-- Moving the data shows a fault 1NF could hide: order_no -> customer_city must
-- give one city per order, but Al-Noor Traders' orders from October 2025 give
-- two (Hyderabad on the first line, Karachi on the rest). The client confirmed
-- that Al-Noor moved to Hyderabad on 1 October 2025, so this migration applies
-- that correction. Any other contradiction violates the orders_2nf primary key
-- and stops the migration, rather than a guess choosing a value.

CREATE TABLE staging.orders_2nf (
  org_id          text NOT NULL,
  order_no        text NOT NULL,
  order_date      date NOT NULL,
  customer_name   text NOT NULL,
  customer_email  text NOT NULL,
  customer_city   text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);

CREATE TABLE staging.products_2nf (
  org_id        text          NOT NULL,
  product_name  text          NOT NULL,
  category      text          NOT NULL,
  -- The product's current price: what it sold for most recently. Not the same
  -- fact as a line's unit_price, which is what that order paid.
  list_price    numeric(10,2) NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id        text          NOT NULL,
  order_no      text          NOT NULL,
  product_name  text          NOT NULL,
  unit_price    numeric(10,2) NOT NULL,
  quantity      integer       NOT NULL,
  line_total    numeric(12,2) NOT NULL,
  PRIMARY KEY (org_id, order_no, product_name),
  FOREIGN KEY (org_id, order_no)     REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- One row per order. DISTINCT folds the repeated lines together; if an order's
-- lines still disagree, two rows share a key and the INSERT fails.
INSERT INTO staging.orders_2nf
SELECT DISTINCT
  org_id, order_no, order_date, customer_name, customer_email,
  -- The confirmed correction: Al-Noor Traders moved on 1 October 2025.
  CASE WHEN customer_email = 'accounts@alnoortraders.example' AND order_date >= date '2025-10-01'
       THEN 'Hyderabad' ELSE customer_city END
FROM staging.sales_1nf;

-- product_name -> category must hold too. DISTINCT ON below would quietly pick
-- one of two categories, so check first.
DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(product_name, ', ') INTO bad
  FROM (SELECT org_id, product_name FROM staging.sales_1nf
        GROUP BY 1, 2 HAVING count(DISTINCT category) > 1) x;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'product(s) with more than one category: %', bad;
  END IF;
END $$;

-- One row per product, priced at its latest sale.
INSERT INTO staging.products_2nf
SELECT DISTINCT ON (org_id, product_name)
  org_id, product_name, category, unit_price
FROM staging.sales_1nf
ORDER BY org_id, product_name, order_date DESC, order_no DESC;

-- The lines keep only what depends on the whole key.
INSERT INTO staging.order_lines_2nf
SELECT org_id, order_no, product_name, unit_price, quantity, line_total
FROM staging.sales_1nf;
