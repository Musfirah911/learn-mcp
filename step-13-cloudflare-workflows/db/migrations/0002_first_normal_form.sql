-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value, and every row can be told apart by a
-- key made of the data itself.
--
-- What breaks it in staging.flat_sales:
--   * product_name on rows 689 to 692 lists several products in one cell
--     ("Claw Hammer 16 oz; Tape Measure 5 m"), so you can't ask "how many
--     hammers did we sell?" without parsing text.
--   * unit_price and quantity are empty on those rows, because one cell can't
--     hold several prices or quantities.
--   * The only key is row_no, the spreadsheet's row number. It says where a
--     row sits, not which sale it is.
--
-- The fix: one row per product per order, with a key of the company, the
-- order and the product. The four hand-typed orders are split apart. Their
-- quantities come from the paper orders (listed below), and each unit price is
-- the price the same product sold at on or before that day. A check at the end
-- refuses the migration if the split rows don't add up to the original totals.

CREATE TABLE staging.sales_1nf (
  org_id          text          NOT NULL,
  order_no        text          NOT NULL,
  order_date      date          NOT NULL,
  customer_name   text          NOT NULL,
  customer_email  text          NOT NULL,
  customer_city   text          NOT NULL,
  product_name    text          NOT NULL,   -- now always one product
  category        text          NOT NULL,
  unit_price      numeric(10,2) NOT NULL,   -- no longer allowed to be empty
  quantity        integer       NOT NULL,
  line_total      numeric(12,2) NOT NULL,
  -- A key from the data: a product appears once in an order.
  PRIMARY KEY (org_id, order_no, product_name)
);

-- Rows that were already atomic move across as they are.
INSERT INTO staging.sales_1nf
SELECT org_id, order_no, order_date, customer_name, customer_email, customer_city,
       product_name, category, unit_price, quantity, line_total
FROM staging.flat_sales
WHERE product_name NOT LIKE '%;%';

-- The multi-product cells, one row per product.
WITH paper_orders (order_no, product_name, quantity) AS (
  VALUES
    ('SO-2025-0302', 'Claw Hammer 16 oz',              3),
    ('SO-2025-0302', 'Tape Measure 5 m',               3),
    ('SO-2025-0303', 'LED Bulb 9W (10 pack)',          2),
    ('SO-2025-0303', 'Wall Switch (single)',          10),
    ('SO-2025-0303', 'Extension Cord 5 m',             4),
    ('SO-2025-0304', 'PVC Pipe 1/2 in x 3 m',         20),
    ('SO-2025-0304', 'Ball Valve 1/2 in',              6),
    ('SO-2025-0304', 'Teflon Tape (10 rolls)',         4),
    ('SO-2025-0305', 'Interior Emulsion 4 L (White)',  5),
    ('SO-2025-0305', 'Paint Roller Kit 9 in',          5)
),
split AS (
  SELECT f.org_id, f.order_no, f.order_date, f.customer_name, f.customer_email, f.customer_city,
         trim(item) AS product_name
  FROM staging.flat_sales f
  CROSS JOIN LATERAL unnest(string_to_array(f.product_name, ';')) AS item
  WHERE f.product_name LIKE '%;%'
),
priced AS (
  SELECT s.*,
         p.quantity,
         -- The product's category, from its single-product rows.
         (SELECT a.category FROM staging.flat_sales a
           WHERE a.product_name = s.product_name
           LIMIT 1) AS category,
         -- The price it sold at on or before that day.
         (SELECT a.unit_price FROM staging.flat_sales a
           WHERE a.product_name = s.product_name AND a.order_date <= s.order_date
           ORDER BY a.order_date DESC
           LIMIT 1) AS unit_price
  FROM split s
  -- LEFT JOIN, so an item with no paper-order quantity reaches the NOT NULL
  -- on quantity and stops the migration instead of disappearing silently.
  LEFT JOIN paper_orders p ON p.order_no = s.order_no AND p.product_name = s.product_name
)
INSERT INTO staging.sales_1nf
SELECT org_id, order_no, order_date, customer_name, customer_email, customer_city,
       product_name, category, unit_price, quantity, unit_price * quantity
FROM priced;

-- The split must not change what anyone paid: every order's total must match.
DO $$
DECLARE
  bad text;
BEGIN
  -- USING merges the two order_no columns, so a missing order still has a name.
  SELECT string_agg(order_no, ', ') INTO bad
  FROM (SELECT org_id, order_no, sum(line_total) AS total FROM staging.flat_sales GROUP BY 1, 2) f
  FULL JOIN (SELECT org_id, order_no, sum(line_total) AS total FROM staging.sales_1nf GROUP BY 1, 2) n
    USING (org_id, order_no)
  WHERE f.total IS DISTINCT FROM n.total;

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION '1NF split changed the total of order(s): %', bad;
  END IF;
END $$;
