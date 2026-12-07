-- 0003: second normal form (2NF).
--
-- The rule: be in 1NF, and every column that isn't part of the key depends on
-- the WHOLE key, not on part of it. It only matters when the key has more
-- than one column, as ours does.
--
-- The key of staging.sales_1nf is (org_id, order_no, product_name). Within a
-- company:
-- - order_date, customer_name, customer_email and customer_city depend on
--   order_no alone: they are facts about the ORDER, repeated on each line.
-- - category depends on product_name alone: a fact about the PRODUCT,
--   repeated on every sale of it.
-- - unit_price and quantity depend on the whole key: what this order paid
--   for this product, and how many. They stay on the line.
--
-- The fix: split by what each fact is about.
--   staging.orders_2nf       one row per order     key (org_id, order_no)
--   staging.products_2nf     one row per product   key (org_id, product_name)
--   staging.order_lines_2nf  one row per line      key (org_id, order_no, product_name)
--
-- Where the sheet's copies of one fact disagree, someone has to choose. We
-- choose the value the sheet uses most, and say so here:
-- - Order SO-1033's two lines have different emails (row 71's typo). Every
--   order takes the email its customer uses most across the whole sheet.
-- - Mango juice 1L is "Beverages" on 12 lines of staging.sales_1nf (11 of its
--   own rows and one from row 110's list) and "Juices" on 1. Every product
--   takes the category it has most often.
-- Quetta Grocers' two cities are NOT a disagreement here: each order keeps its
-- own city. That is the next problem, and 3NF solves it.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_no       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);

CREATE TABLE staging.products_2nf (
  org_id       text NOT NULL,
  product_name text NOT NULL,
  category     text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_no     text          NOT NULL,
  product_name text          NOT NULL,
  unit_price   numeric(10,2) NOT NULL,
  quantity     integer       NOT NULL,
  PRIMARY KEY (org_id, order_no, product_name),
  -- A line must belong to an order and a product of the same company.
  FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- mode() returns the most frequent value in a group.
WITH usual_email AS (
  SELECT org_id, customer_name, mode() WITHIN GROUP (ORDER BY customer_email) AS email
    FROM staging.sales_1nf
   GROUP BY org_id, customer_name
)
INSERT INTO staging.orders_2nf (org_id, order_no, order_date, customer_name, customer_email, customer_city)
-- DISTINCT keeps one row per order. If an order's date, customer or city
-- disagreed between its lines, two rows would remain and the primary key
-- would stop the migration.
SELECT DISTINCT s.org_id, s.order_no, s.order_date, s.customer_name, e.email, s.customer_city
  FROM staging.sales_1nf s
  JOIN usual_email e ON e.org_id = s.org_id AND e.customer_name = s.customer_name;

INSERT INTO staging.products_2nf (org_id, product_name, category)
SELECT org_id, product_name, mode() WITHIN GROUP (ORDER BY category)
  FROM staging.sales_1nf
 GROUP BY org_id, product_name;

INSERT INTO staging.order_lines_2nf (org_id, order_no, product_name, unit_price, quantity)
SELECT org_id, order_no, product_name, unit_price, quantity
  FROM staging.sales_1nf;

DO $$
DECLARE
  revenue_before numeric := (SELECT sum(unit_price * quantity) FROM staging.sales_1nf);
  revenue_after  numeric := (SELECT sum(unit_price * quantity) FROM staging.order_lines_2nf);
  orders_before  bigint  := (SELECT count(DISTINCT (org_id, order_no)) FROM staging.sales_1nf);
  orders_after   bigint  := (SELECT count(*) FROM staging.orders_2nf);
BEGIN
  IF revenue_before IS DISTINCT FROM revenue_after THEN
    RAISE EXCEPTION '2NF changed the revenue: % before, % after', revenue_before, revenue_after;
  END IF;
  IF orders_before <> orders_after THEN
    RAISE EXCEPTION '2NF changed the number of orders: % before, % after', orders_before, orders_after;
  END IF;
END $$;
