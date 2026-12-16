-- 0001: the flat sales spreadsheet, loaded as it came.
--
-- One of Stockroom's customers, a hardware distributor, kept a year of sales
-- (2025) in one spreadsheet: one row per order line, with the customer's name,
-- email and city and the product's name, category and price typed out again
-- on every row. This migration loads it unchanged into a `staging` schema so
-- we can see what that design costs before migrations 0002 onwards normalize it.
--
-- The mess is on purpose. Don't "fix" it here:
--   * Customer and product facts repeat on every row (update anomalies).
--   * Al-Noor Traders moved to Hyderabad in October, and only some of its rows
--     were changed, so the sheet now gives one customer two cities.
--   * A sale is the only place a product can be written down, so a new product
--     can't be added until someone buys it (insert anomaly), and deleting the
--     one sale of the 6-step ladder deletes the ladder and its category too
--     (delete anomaly).
--   * A few hand-typed rows put several products in one cell (breaks 1NF);
--     their unit_price and quantity are empty because one cell can't hold them.
--   * Two products went up in price on 1 July 2025. That is real history, not
--     a mistake, and it is why order lines will keep their own unit_price.
--
-- Every row carries org_id: an import always belongs to the company it was
-- imported for. 'org_demo' is the demo company; a later seed script copies the
-- data into your own company.
--
-- The data is generated with fixed arithmetic, not random(), so every branch
-- (dev, step-05, each test run) gets exactly the same rows.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  -- A spreadsheet has no real key, only its row number.
  row_no          integer PRIMARY KEY,
  org_id          text          NOT NULL,
  order_no        text          NOT NULL,
  order_date      date          NOT NULL,
  customer_name   text          NOT NULL,
  customer_email  text          NOT NULL,
  customer_city   text          NOT NULL,
  -- Usually one product, but some hand-typed rows list several, separated by "; ".
  product_name    text          NOT NULL,
  category        text          NOT NULL,
  unit_price      numeric(10,2),          -- empty on multi-product rows
  quantity        integer,                -- empty on multi-product rows
  line_total      numeric(12,2) NOT NULL
);

-- The regular rows: 300 orders spread over 2025, each with 1 to 4 lines.
WITH customers (id, name, email, city) AS (
  VALUES
    (1,  'Corner Hardware',         'orders@cornerhardware.example',      'Karachi'),
    (2,  'Bright Home Store',       'buying@brighthome.example',          'Lahore'),
    (3,  'Al-Noor Traders',         'accounts@alnoortraders.example',     'Karachi'),
    (4,  'Green Valley Mart',       'purchasing@greenvalleymart.example', 'Islamabad'),
    (5,  'City Paints & Tools',     'info@citypaints.example',            'Rawalpindi'),
    (6,  'Pioneer Builders Supply', 'orders@pioneerbuilders.example',     'Faisalabad'),
    (7,  'Sunrise Kitchenware',     'hello@sunrisekitchen.example',       'Lahore'),
    (8,  'Metro DIY',               'procurement@metrodiy.example',       'Multan'),
    (9,  'Harbor Fixtures',         'sales@harborfixtures.example',       'Karachi'),
    (10, 'Peshawar Home Centre',    'orders@peshawarhome.example',        'Peshawar'),
    (11, 'Northline Electricals',   'buyer@northline.example',            'Islamabad'),
    (12, 'Riverside Retail',        'ops@riversideretail.example',        'Sialkot')
),
-- Prices in US dollars. new_price applies from 1 July 2025 where it is set.
products (id, name, category, price, new_price) AS (
  VALUES
    (1,  'Claw Hammer 16 oz',             'Hand Tools',  12.50, NULL::numeric),
    (2,  'Screwdriver Set (6 pc)',        'Hand Tools',  18.00, NULL),
    (3,  'Adjustable Wrench 10 in',       'Hand Tools',  14.75, NULL),
    (4,  'Tape Measure 5 m',              'Hand Tools',   6.90, NULL),
    (5,  'Cordless Drill 18V',            'Power Tools', 89.00, 94.00),
    (6,  'Angle Grinder 115 mm',          'Power Tools', 64.00, NULL),
    (7,  'Jigsaw 650W',                   'Power Tools', 72.50, NULL),
    (8,  'LED Bulb 9W (10 pack)',         'Electrical',  15.20, NULL),
    (9,  'Extension Cord 5 m',            'Electrical',   9.80, NULL),
    (10, 'Wall Switch (single)',          'Electrical',   2.40, NULL),
    (11, 'PVC Pipe 1/2 in x 3 m',         'Plumbing',     4.60, NULL),
    (12, 'Ball Valve 1/2 in',             'Plumbing',     7.30, NULL),
    (13, 'Teflon Tape (10 rolls)',        'Plumbing',     5.10, NULL),
    (14, 'Interior Emulsion 4 L (White)', 'Paint',       28.00, 29.50),
    (15, 'Paint Roller Kit 9 in',         'Paint',       11.40, NULL)
),
orders AS (
  SELECT
    n,
    'SO-2025-' || lpad(n::text, 4, '0')            AS order_no,
    date '2025-01-01' + ((n - 1) * 365 / 300)      AS order_date,
    ((n * 7 + n / 9) % 12) + 1                     AS customer_id,
    1 + ((n * 5 + n / 7) % 4)                      AS line_count
  FROM generate_series(1, 300) AS n
),
lines AS (
  SELECT
    o.*,
    l,
    -- l * 4 for l = 1..4 gives 4, 8, 12, 16: different products within an order.
    ((o.n * 11 + l * 4) % 15) + 1                  AS product_id,
    -- Shops stock up before the end of the year.
    (1 + ((o.n * 3 + l * 7) % 10))
      * CASE WHEN extract(month FROM o.order_date) >= 11 THEN 2 ELSE 1 END AS quantity
  FROM orders o
  CROSS JOIN LATERAL generate_series(1, o.line_count) AS l
),
priced AS (
  SELECT
    li.*,
    c.name AS customer_name, c.email AS customer_email,
    -- The half-done update: after the move, someone changed the city on the
    -- first line of each Al-Noor order and missed the rest.
    CASE WHEN c.id = 3 AND li.order_date >= date '2025-10-01' AND li.l = 1
         THEN 'Hyderabad' ELSE c.city END AS customer_city,
    p.name AS product_name, p.category,
    CASE WHEN p.new_price IS NOT NULL AND li.order_date >= date '2025-07-01'
         THEN p.new_price ELSE p.price END AS unit_price
  FROM lines li
  JOIN customers c ON c.id = li.customer_id
  JOIN products  p ON p.id = li.product_id
)
INSERT INTO staging.flat_sales
  (row_no, org_id, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity, line_total)
SELECT
  row_number() OVER (ORDER BY n, l),
  'org_demo', order_no, order_date, customer_name, customer_email, customer_city,
  product_name, category, unit_price, quantity, unit_price * quantity
FROM priced;

-- Rows typed in by hand at the end of the year, appended after the generated ones.
INSERT INTO staging.flat_sales
  (row_no, org_id, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity, line_total)
SELECT (SELECT max(row_no) FROM staging.flat_sales) + v.k, 'org_demo', v.order_no, v.order_date,
       v.customer_name, v.customer_email, v.customer_city,
       v.product_name, v.category, v.unit_price, v.quantity, v.line_total
FROM (VALUES
  -- The only sale of the ladder, and the only product in its category.
  (1, 'SO-2025-0301', date '2025-12-29', 'Metro DIY', 'procurement@metrodiy.example', 'Multan',
      'Aluminium Ladder 6-step', 'Access Equipment', 79.00::numeric, 2, 158.00::numeric),
  -- Several products in one cell (3 x hammer, 3 x tape measure).
  (2, 'SO-2025-0302', date '2025-12-30', 'Corner Hardware', 'orders@cornerhardware.example', 'Karachi',
      'Claw Hammer 16 oz; Tape Measure 5 m', 'Hand Tools', NULL, NULL, 58.20),
  -- 2 x bulbs, 10 x switches, 4 x extension cords.
  (3, 'SO-2025-0303', date '2025-12-30', 'Northline Electricals', 'buyer@northline.example', 'Islamabad',
      'LED Bulb 9W (10 pack); Wall Switch (single); Extension Cord 5 m', 'Electrical', NULL, NULL, 93.60),
  -- 20 x pipe, 6 x valve, 4 x tape.
  (4, 'SO-2025-0304', date '2025-12-31', 'Harbor Fixtures', 'sales@harborfixtures.example', 'Karachi',
      'PVC Pipe 1/2 in x 3 m; Ball Valve 1/2 in; Teflon Tape (10 rolls)', 'Plumbing', NULL, NULL, 156.20),
  -- 5 x emulsion (at the July price), 5 x roller kit.
  (5, 'SO-2025-0305', date '2025-12-31', 'City Paints & Tools', 'info@citypaints.example', 'Rawalpindi',
      'Interior Emulsion 4 L (White); Paint Roller Kit 9 in', 'Paint', NULL, NULL, 204.50)
) AS v (k, order_no, order_date, customer_name, customer_email, customer_city,
        product_name, category, unit_price, quantity, line_total);
