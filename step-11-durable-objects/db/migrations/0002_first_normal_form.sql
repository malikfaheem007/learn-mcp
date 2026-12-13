-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value (no lists, no repeating groups), and a
-- key tells every row apart.
--
-- What breaks it in staging.flat_sales: product_name and category on rows 31,
-- 68 and 110 hold lists, such as "Basmati rice 5kg, Cooking oil 5L". Their
-- unit_price and quantity describe a set of products, not one product. To ask
-- "how many bags of rice did we sell?" you would have to pick strings apart.
--
-- The fix: staging.sales_1nf, one row per product per order. A list cell
-- becomes one row per product, paired with the category at the same position.
-- Each product gets:
-- - its own price, taken from its nearest single-product sale. The list
--   row's price was the sum for one of each (4,600 = 1,850 + 2,750), and the
--   check at the end proves the parts still add up to the same revenue;
-- - the row's quantity, which counted sets, so one of each per set.
-- Order SO-1013 then sells Basmati rice twice (once in row 31's set, once on
-- row 32) at the same price, so the two become one line: 3 + 18 = 21 bags.
--
-- The key is (org_id, order_no, product_name): one line per product per order,
-- within one company.

CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_no       text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,  -- exactly one product now
  category       text          NOT NULL,  -- exactly one category now
  unit_price     numeric(10,2) NOT NULL,
  quantity       integer       NOT NULL,
  PRIMARY KEY (org_id, order_no, product_name)
);

WITH one_product_per_row AS (
  -- unnest() turns a list into rows, and WITH ORDINALITY numbers them 1, 2, 3,
  -- so the second product is paired with the second category.
  SELECT f.org_id, f.order_no, f.order_date, f.customer_name, f.customer_email, f.customer_city,
         f.unit_price, f.quantity,
         item.product,
         (string_to_array(f.category, ', '))[item.position] AS category,
         cardinality(string_to_array(f.product_name, ', ')) AS products_in_cell
    FROM staging.flat_sales f
   CROSS JOIN LATERAL unnest(string_to_array(f.product_name, ', ')) WITH ORDINALITY AS item(product, position)
),
priced AS (
  SELECT r.*,
         CASE
           WHEN r.products_in_cell = 1 THEN r.unit_price
           -- A product from a list: its price on the single-product sale
           -- closest in time (the earlier one if two are equally close).
           ELSE (SELECT single.unit_price
                   FROM staging.flat_sales single
                  WHERE single.org_id = r.org_id
                    AND single.product_name = r.product
                  ORDER BY abs(single.order_date - r.order_date), single.order_date
                  LIMIT 1)
         END AS product_price
    FROM one_product_per_row r
)
INSERT INTO staging.sales_1nf
  (org_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
-- GROUP BY merges a product sold twice on one order at the same price (SO-1013).
-- If the prices differed, the two lines would stay apart and the primary key
-- would stop this migration, which is what we want: a person must decide.
SELECT org_id, order_no, order_date, customer_name, customer_email, customer_city,
       product, category, product_price, sum(quantity)
  FROM priced
 GROUP BY org_id, order_no, order_date, customer_name, customer_email, customer_city,
          product, category, product_price;

-- A migration that moves data checks that it moved all of it. If a check
-- fails, RAISE EXCEPTION rolls the whole migration back.
DO $$
DECLARE
  revenue_before numeric := (SELECT sum(unit_price * quantity) FROM staging.flat_sales);
  revenue_after  numeric := (SELECT sum(unit_price * quantity) FROM staging.sales_1nf);
BEGIN
  IF revenue_before IS DISTINCT FROM revenue_after THEN
    RAISE EXCEPTION '1NF changed the revenue: % before, % after', revenue_before, revenue_after;
  END IF;
  IF EXISTS (SELECT 1 FROM staging.sales_1nf WHERE product_name LIKE '%,%' OR category LIKE '%,%') THEN
    RAISE EXCEPTION '1NF: a cell still holds a list';
  END IF;
END $$;
