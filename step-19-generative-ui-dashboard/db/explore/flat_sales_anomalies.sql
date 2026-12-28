-- The three anomalies of the flat sales sheet (staging.flat_sales, migration
-- 0001). Not a migration: the runner never runs this folder. Run one block at
-- a time on your DEV branch, for example in the Neon console's SQL Editor,
-- and predict each result before you run it.
--
-- Every block that changes data runs inside BEGIN ... ROLLBACK, so the change
-- is shown and then undone: the table is the same afterwards.


-- 1. UPDATE ANOMALY: one fact stored on many rows goes out of step.

-- 1a. It has already happened. Quetta Grocers moved to Islamabad in August,
--     and only the rows typed after the move say so. Which city is right?
SELECT customer_name, customer_city, count(*) AS rows_with_this_city,
       min(order_date) AS first_order, max(order_date) AS last_order
  FROM staging.flat_sales
 WHERE org_id = 'demo' AND customer_name = 'Quetta Grocers'
 GROUP BY customer_name, customer_city
 ORDER BY first_order;

-- 1b. Every customer or product whose "one" fact has more than one value.
SELECT 'customer' AS kind, customer_name AS name,
       count(DISTINCT customer_city) AS cities, count(DISTINCT customer_email) AS emails,
       NULL::bigint AS categories
  FROM staging.flat_sales
 WHERE org_id = 'demo'
 GROUP BY customer_name
HAVING count(DISTINCT customer_city) > 1 OR count(DISTINCT customer_email) > 1
UNION ALL
SELECT 'product', product_name, NULL, NULL, count(DISTINCT category)
  FROM staging.flat_sales
 WHERE org_id = 'demo'
 GROUP BY product_name
HAVING count(DISTINCT category) > 1;

-- 1c. Make it happen. Karachi Foods changes its email, and the clerk fixes
--     only the order in front of them. How many rows should have changed?
BEGIN;
SELECT count(*) AS rows_that_hold_karachi_foods_email
  FROM staging.flat_sales
 WHERE org_id = 'demo' AND customer_name = 'Karachi Foods';
UPDATE staging.flat_sales
   SET customer_email = 'purchasing@karachifoods.example'
 WHERE org_id = 'demo'
   AND order_no = (SELECT max(order_no) FROM staging.flat_sales
                    WHERE org_id = 'demo' AND customer_name = 'Karachi Foods');
SELECT customer_email, count(*) AS rows
  FROM staging.flat_sales
 WHERE org_id = 'demo' AND customer_name = 'Karachi Foods'
 GROUP BY customer_email;
ROLLBACK;


-- 2. INSERT ANOMALY: a fact can't be stored until something else exists.

-- 2a. Stockroom adds a new product, Green tea 100 bags, at 650 rupees. Nobody
--     has bought it yet, so there is no order line to put it on, and every
--     row of this sheet must be an order line. This INSERT fails:
INSERT INTO staging.flat_sales (org_id, row_no, product_name, category, unit_price)
VALUES ('demo', 129, 'Green tea 100 bags', 'Beverages', 650.00);

-- 2b. The same for a new customer who hasn't ordered yet. This fails too:
INSERT INTO staging.flat_sales (org_id, row_no, customer_name, customer_email, customer_city)
VALUES ('demo', 129, 'Sialkot Superstore', 'buyer@sialkotsuperstore.example', 'Sialkot');


-- 3. DELETE ANOMALY: removing one fact removes others with it.

-- Faisalabad Traders cancels its only order, SO-1026. Deleting that order
-- also deletes everything we knew about Faisalabad Traders, and about
-- Laundry powder 2kg (its price and its category), because they were only
-- ever written on that row.
BEGIN;
SELECT count(*) FILTER (WHERE customer_name = 'Faisalabad Traders') AS faisalabad_rows,
       count(*) FILTER (WHERE product_name LIKE '%Laundry powder 2kg%') AS laundry_powder_rows
  FROM staging.flat_sales
 WHERE org_id = 'demo';
DELETE FROM staging.flat_sales
 WHERE org_id = 'demo' AND order_no = 'SO-1026';
SELECT count(*) FILTER (WHERE customer_name = 'Faisalabad Traders') AS faisalabad_rows,
       count(*) FILTER (WHERE product_name LIKE '%Laundry powder 2kg%') AS laundry_powder_rows
  FROM staging.flat_sales
 WHERE org_id = 'demo';
ROLLBACK;
