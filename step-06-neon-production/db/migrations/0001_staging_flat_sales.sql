-- 0001: the sales spreadsheet, loaded exactly as it arrived.
--
-- Stockroom's demo company (org_id 'demo', a wholesale distributor) kept a
-- year of sales, December 2025 to November 2026, in one spreadsheet: one row
-- per order line, with the customer's and the product's details typed again
-- on every row. This migration loads it as it is, into a separate `staging`
-- schema, so we can see why that design causes trouble before we fix it
-- (migrations 0002 to 0004 normalize it to 1NF, 2NF and 3NF).
--
-- What is wrong with it, on purpose:
-- - The customer's name, email and city repeat on every row, so a change must
--   be made on many rows. Quetta Grocers moved to Islamabad in August 2026:
--   rows typed after the move say Islamabad, older rows still say Quetta.
-- - One Hyderabad Store row (71) has a mistyped email, and one Mango juice
--   row (62) is filed under "Juices" instead of "Beverages".
-- - Three rows put several products in one cell (rows 31, 68 and 110): the
--   price is the sum for one of each, and the quantity is the number of sets.
-- - Faisalabad Traders ordered once (row 57), and that order is the only
--   sale of Laundry powder 2kg.
-- - Cooking oil 5L rose from 2,750 to 2,950 rupees on 1 July 2026. That one
--   is not a mistake: a sale keeps the price it was made at.
--
-- Every row carries org_id, the company that owns it, like every business
-- row in this server, and the company is part of the key.

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  org_id         text          NOT NULL,  -- the company that owns the row
  row_no         integer       NOT NULL,  -- the spreadsheet row number
  order_no       text          NOT NULL,  -- for example SO-1001
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,  -- sometimes several, comma-separated
  category       text          NOT NULL,  -- one per product in product_name
  unit_price     numeric(10,2) NOT NULL,  -- rupees, at the time of the sale
  quantity       integer       NOT NULL,
  -- A spreadsheet row is identified by its row number, within one company.
  PRIMARY KEY (org_id, row_no)
);

INSERT INTO staging.flat_sales
  (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
VALUES
  ('demo',   1, 'SO-1001', '2025-12-01', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Mango juice 1L', 'Beverages', 330.00, 43),
  ('demo',   2, 'SO-1001', '2025-12-01', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Dishwashing liquid 1L', 'Household', 520.00, 13),
  ('demo',   3, 'SO-1001', '2025-12-01', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 6),
  ('demo',   4, 'SO-1002', '2025-12-09', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Black tea 950g', 'Beverages', 1650.00, 9),
  ('demo',   5, 'SO-1003', '2025-12-09', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 12),
  ('demo',   6, 'SO-1003', '2025-12-09', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Black tea 950g', 'Beverages', 1650.00, 9),
  ('demo',   7, 'SO-1003', '2025-12-09', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Dishwashing liquid 1L', 'Household', 520.00, 8),
  ('demo',   8, 'SO-1004', '2025-12-13', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 8),
  ('demo',   9, 'SO-1004', '2025-12-13', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Dishwashing liquid 1L', 'Household', 520.00, 19),
  ('demo',  10, 'SO-1004', '2025-12-13', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Basmati rice 5kg', 'Grocery', 1850.00, 14),
  ('demo',  11, 'SO-1005', '2025-12-14', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Basmati rice 5kg', 'Grocery', 1850.00, 9),
  ('demo',  12, 'SO-1005', '2025-12-14', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Mineral water 6x1.5L', 'Beverages', 420.00, 36),
  ('demo',  13, 'SO-1006', '2025-12-20', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Wheat flour 10kg', 'Grocery', 1400.00, 11),
  ('demo',  14, 'SO-1006', '2025-12-20', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Salted crisps 100g', 'Snacks', 90.00, 43),
  ('demo',  15, 'SO-1006', '2025-12-20', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Mango juice 1L', 'Beverages', 330.00, 42),
  ('demo',  16, 'SO-1007', '2026-01-09', 'Hyderabad Store', 'hs@hyderabadstore.example', 'Hyderabad', 'Mango juice 1L', 'Beverages', 330.00, 38),
  ('demo',  17, 'SO-1007', '2026-01-09', 'Hyderabad Store', 'hs@hyderabadstore.example', 'Hyderabad', 'Sugar 1kg', 'Grocery', 155.00, 62),
  ('demo',  18, 'SO-1008', '2026-01-13', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Wheat flour 10kg', 'Grocery', 1400.00, 21),
  ('demo',  19, 'SO-1008', '2026-01-13', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Black tea 950g', 'Beverages', 1650.00, 6),
  ('demo',  20, 'SO-1008', '2026-01-13', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Sugar 1kg', 'Grocery', 155.00, 75),
  ('demo',  21, 'SO-1009', '2026-01-16', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Black tea 950g', 'Beverages', 1650.00, 5),
  ('demo',  22, 'SO-1009', '2026-01-16', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Wheat flour 10kg', 'Grocery', 1400.00, 19),
  ('demo',  23, 'SO-1009', '2026-01-16', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Dishwashing liquid 1L', 'Household', 520.00, 13),
  ('demo',  24, 'SO-1010', '2026-01-19', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Wheat flour 10kg', 'Grocery', 1400.00, 9),
  ('demo',  25, 'SO-1010', '2026-01-19', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Sugar 1kg', 'Grocery', 155.00, 29),
  ('demo',  26, 'SO-1010', '2026-01-19', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Mineral water 6x1.5L', 'Beverages', 420.00, 17),
  ('demo',  27, 'SO-1011', '2026-01-21', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Basmati rice 5kg', 'Grocery', 1850.00, 6),
  ('demo',  28, 'SO-1011', '2026-01-21', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 8),
  ('demo',  29, 'SO-1011', '2026-01-21', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Dishwashing liquid 1L', 'Household', 520.00, 19),
  ('demo',  30, 'SO-1012', '2026-01-23', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Black tea 950g', 'Beverages', 1650.00, 10),
  ('demo',  31, 'SO-1013', '2026-02-01', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Basmati rice 5kg, Cooking oil 5L', 'Grocery, Grocery', 4600.00, 3),
  ('demo',  32, 'SO-1013', '2026-02-01', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Basmati rice 5kg', 'Grocery', 1850.00, 18),
  ('demo',  33, 'SO-1014', '2026-02-10', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Salted crisps 100g', 'Snacks', 90.00, 73),
  ('demo',  34, 'SO-1014', '2026-02-10', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Cooking oil 5L', 'Grocery', 2750.00, 12),
  ('demo',  35, 'SO-1014', '2026-02-10', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Black tea 950g', 'Beverages', 1650.00, 11),
  ('demo',  36, 'SO-1015', '2026-02-11', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Mineral water 6x1.5L', 'Beverages', 420.00, 39),
  ('demo',  37, 'SO-1015', '2026-02-11', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Black tea 950g', 'Beverages', 1650.00, 12),
  ('demo',  38, 'SO-1015', '2026-02-11', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 14),
  ('demo',  39, 'SO-1016', '2026-02-15', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Salted crisps 100g', 'Snacks', 90.00, 90),
  ('demo',  40, 'SO-1016', '2026-02-15', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 24),
  ('demo',  41, 'SO-1017', '2026-02-23', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Dishwashing liquid 1L', 'Household', 520.00, 17),
  ('demo',  42, 'SO-1018', '2026-03-03', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Basmati rice 5kg', 'Grocery', 1850.00, 19),
  ('demo',  43, 'SO-1019', '2026-03-05', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Mango juice 1L', 'Beverages', 330.00, 18),
  ('demo',  44, 'SO-1020', '2026-03-10', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Wheat flour 10kg', 'Grocery', 1400.00, 16),
  ('demo',  45, 'SO-1020', '2026-03-10', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 6),
  ('demo',  46, 'SO-1021', '2026-03-13', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Salted crisps 100g', 'Snacks', 90.00, 54),
  ('demo',  47, 'SO-1021', '2026-03-13', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Wheat flour 10kg', 'Grocery', 1400.00, 16),
  ('demo',  48, 'SO-1021', '2026-03-13', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Mineral water 6x1.5L', 'Beverages', 420.00, 18),
  ('demo',  49, 'SO-1022', '2026-03-25', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Wheat flour 10kg', 'Grocery', 1400.00, 6),
  ('demo',  50, 'SO-1022', '2026-03-25', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Basmati rice 5kg', 'Grocery', 1850.00, 9),
  ('demo',  51, 'SO-1022', '2026-03-25', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Mango juice 1L', 'Beverages', 330.00, 20),
  ('demo',  52, 'SO-1023', '2026-04-09', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Black tea 950g', 'Beverages', 1650.00, 5),
  ('demo',  53, 'SO-1023', '2026-04-09', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Wheat flour 10kg', 'Grocery', 1400.00, 18),
  ('demo',  54, 'SO-1024', '2026-04-09', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Cooking oil 5L', 'Grocery', 2750.00, 13),
  ('demo',  55, 'SO-1024', '2026-04-09', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Mineral water 6x1.5L', 'Beverages', 420.00, 26),
  ('demo',  56, 'SO-1025', '2026-04-10', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Salted crisps 100g', 'Snacks', 90.00, 53),
  ('demo',  57, 'SO-1026', '2026-04-14', 'Faisalabad Traders', 'accounts@faisalabadtraders.example', 'Faisalabad', 'Laundry powder 2kg', 'Household', 980.00, 12),
  ('demo',  58, 'SO-1027', '2026-04-17', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Mineral water 6x1.5L', 'Beverages', 420.00, 36),
  ('demo',  59, 'SO-1028', '2026-05-03', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Basmati rice 5kg', 'Grocery', 1850.00, 20),
  ('demo',  60, 'SO-1028', '2026-05-03', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Wheat flour 10kg', 'Grocery', 1400.00, 21),
  ('demo',  61, 'SO-1029', '2026-05-24', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Sugar 1kg', 'Grocery', 155.00, 38),
  ('demo',  62, 'SO-1029', '2026-05-24', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Mango juice 1L', 'Juices', 330.00, 39),
  ('demo',  63, 'SO-1029', '2026-05-24', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Dishwashing liquid 1L', 'Household', 520.00, 22),
  ('demo',  64, 'SO-1030', '2026-05-24', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Mango juice 1L', 'Beverages', 330.00, 45),
  ('demo',  65, 'SO-1030', '2026-05-24', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Dishwashing liquid 1L', 'Household', 520.00, 16),
  ('demo',  66, 'SO-1031', '2026-05-25', 'Hyderabad Store', 'hs@hyderabadstore.example', 'Hyderabad', 'Salted crisps 100g', 'Snacks', 90.00, 58),
  ('demo',  67, 'SO-1031', '2026-05-25', 'Hyderabad Store', 'hs@hyderabadstore.example', 'Hyderabad', 'Mineral water 6x1.5L', 'Beverages', 420.00, 33),
  ('demo',  68, 'SO-1032', '2026-06-06', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Black tea 950g, Sugar 1kg', 'Beverages, Grocery', 1805.00, 4),
  ('demo',  69, 'SO-1032', '2026-06-06', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Salted crisps 100g', 'Snacks', 90.00, 40),
  ('demo',  70, 'SO-1032', '2026-06-06', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Dishwashing liquid 1L', 'Household', 520.00, 10),
  ('demo',  71, 'SO-1033', '2026-06-07', 'Hyderabad Store', 'hs@hyderabad-store.example', 'Hyderabad', 'Salted crisps 100g', 'Snacks', 90.00, 95),
  ('demo',  72, 'SO-1033', '2026-06-07', 'Hyderabad Store', 'hs@hyderabadstore.example', 'Hyderabad', 'Basmati rice 5kg', 'Grocery', 1850.00, 16),
  ('demo',  73, 'SO-1034', '2026-06-15', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Sugar 1kg', 'Grocery', 155.00, 66),
  ('demo',  74, 'SO-1034', '2026-06-15', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Basmati rice 5kg', 'Grocery', 1850.00, 8),
  ('demo',  75, 'SO-1035', '2026-06-24', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Sugar 1kg', 'Grocery', 155.00, 44),
  ('demo',  76, 'SO-1035', '2026-06-24', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Salted crisps 100g', 'Snacks', 90.00, 26),
  ('demo',  77, 'SO-1036', '2026-07-01', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Basmati rice 5kg', 'Grocery', 1850.00, 19),
  ('demo',  78, 'SO-1036', '2026-07-01', 'Quetta Grocers', 'ali@quettagrocers.example', 'Quetta', 'Black tea 950g', 'Beverages', 1650.00, 6),
  ('demo',  79, 'SO-1037', '2026-07-03', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Mango juice 1L', 'Beverages', 330.00, 14),
  ('demo',  80, 'SO-1038', '2026-07-04', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Cooking oil 5L', 'Grocery', 2950.00, 9),
  ('demo',  81, 'SO-1038', '2026-07-04', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Black tea 950g', 'Beverages', 1650.00, 4),
  ('demo',  82, 'SO-1038', '2026-07-04', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Mineral water 6x1.5L', 'Beverages', 420.00, 24),
  ('demo',  83, 'SO-1039', '2026-07-27', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Basmati rice 5kg', 'Grocery', 1850.00, 11),
  ('demo',  84, 'SO-1039', '2026-07-27', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Black tea 950g', 'Beverages', 1650.00, 10),
  ('demo',  85, 'SO-1040', '2026-08-05', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Basmati rice 5kg', 'Grocery', 1850.00, 9),
  ('demo',  86, 'SO-1040', '2026-08-05', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Mineral water 6x1.5L', 'Beverages', 420.00, 33),
  ('demo',  87, 'SO-1040', '2026-08-05', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Sugar 1kg', 'Grocery', 155.00, 37),
  ('demo',  88, 'SO-1041', '2026-08-07', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Cooking oil 5L', 'Grocery', 2950.00, 14),
  ('demo',  89, 'SO-1042', '2026-08-18', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Mango juice 1L', 'Beverages', 330.00, 28),
  ('demo',  90, 'SO-1042', '2026-08-18', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Mineral water 6x1.5L', 'Beverages', 420.00, 17),
  ('demo',  91, 'SO-1042', '2026-08-18', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Dishwashing liquid 1L', 'Household', 520.00, 15),
  ('demo',  92, 'SO-1043', '2026-08-23', 'Quetta Grocers', 'ali@quettagrocers.example', 'Islamabad', 'Salted crisps 100g', 'Snacks', 90.00, 31),
  ('demo',  93, 'SO-1044', '2026-08-25', 'Quetta Grocers', 'ali@quettagrocers.example', 'Islamabad', 'Sugar 1kg', 'Grocery', 155.00, 80),
  ('demo',  94, 'SO-1044', '2026-08-25', 'Quetta Grocers', 'ali@quettagrocers.example', 'Islamabad', 'Mango juice 1L', 'Beverages', 330.00, 12),
  ('demo',  95, 'SO-1045', '2026-09-01', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 16),
  ('demo',  96, 'SO-1045', '2026-09-01', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Dishwashing liquid 1L', 'Household', 520.00, 11),
  ('demo',  97, 'SO-1045', '2026-09-01', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Basmati rice 5kg', 'Grocery', 1850.00, 10),
  ('demo',  98, 'SO-1046', '2026-09-10', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Sugar 1kg', 'Grocery', 155.00, 33),
  ('demo',  99, 'SO-1046', '2026-09-10', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Cooking oil 5L', 'Grocery', 2950.00, 10),
  ('demo', 100, 'SO-1047', '2026-09-10', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 9),
  ('demo', 101, 'SO-1047', '2026-09-10', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Cooking oil 5L', 'Grocery', 2950.00, 13),
  ('demo', 102, 'SO-1047', '2026-09-10', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Black tea 950g', 'Beverages', 1650.00, 4),
  ('demo', 103, 'SO-1048', '2026-09-14', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Mango juice 1L', 'Beverages', 330.00, 35),
  ('demo', 104, 'SO-1049', '2026-09-22', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 9),
  ('demo', 105, 'SO-1049', '2026-09-22', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Mineral water 6x1.5L', 'Beverages', 420.00, 18),
  ('demo', 106, 'SO-1049', '2026-09-22', 'Karachi Foods', 'orders@karachifoods.example', 'Karachi', 'Dishwashing liquid 1L', 'Household', 520.00, 11),
  ('demo', 107, 'SO-1050', '2026-09-26', 'Hyderabad Store', 'hs@hyderabadstore.example', 'Hyderabad', 'Basmati rice 5kg', 'Grocery', 1850.00, 17),
  ('demo', 108, 'SO-1050', '2026-09-26', 'Hyderabad Store', 'hs@hyderabadstore.example', 'Hyderabad', 'Sugar 1kg', 'Grocery', 155.00, 73),
  ('demo', 109, 'SO-1050', '2026-09-26', 'Hyderabad Store', 'hs@hyderabadstore.example', 'Hyderabad', 'Cooking oil 5L', 'Grocery', 2950.00, 11),
  ('demo', 110, 'SO-1051', '2026-10-06', 'Multan Kiryana', 'sana@multankiryana.example', 'Multan', 'Salted crisps 100g, Mango juice 1L, Chocolate biscuits 12-pack', 'Snacks, Beverages, Snacks', 900.00, 6),
  ('demo', 111, 'SO-1052', '2026-10-19', 'Quetta Grocers', 'ali@quettagrocers.example', 'Islamabad', 'Wheat flour 10kg', 'Grocery', 1400.00, 10),
  ('demo', 112, 'SO-1052', '2026-10-19', 'Quetta Grocers', 'ali@quettagrocers.example', 'Islamabad', 'Mineral water 6x1.5L', 'Beverages', 420.00, 16),
  ('demo', 113, 'SO-1052', '2026-10-19', 'Quetta Grocers', 'ali@quettagrocers.example', 'Islamabad', 'Sugar 1kg', 'Grocery', 155.00, 52),
  ('demo', 114, 'SO-1053', '2026-10-27', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Mineral water 6x1.5L', 'Beverages', 420.00, 39),
  ('demo', 115, 'SO-1054', '2026-10-28', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 11),
  ('demo', 116, 'SO-1055', '2026-11-03', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Mango juice 1L', 'Beverages', 330.00, 16),
  ('demo', 117, 'SO-1055', '2026-11-03', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Dishwashing liquid 1L', 'Household', 520.00, 9),
  ('demo', 118, 'SO-1055', '2026-11-03', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Cooking oil 5L', 'Grocery', 2950.00, 4),
  ('demo', 119, 'SO-1056', '2026-11-08', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Mineral water 6x1.5L', 'Beverages', 420.00, 15),
  ('demo', 120, 'SO-1056', '2026-11-08', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Basmati rice 5kg', 'Grocery', 1850.00, 10),
  ('demo', 121, 'SO-1057', '2026-11-14', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Mineral water 6x1.5L', 'Beverages', 420.00, 20),
  ('demo', 122, 'SO-1057', '2026-11-14', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Cooking oil 5L', 'Grocery', 2950.00, 10),
  ('demo', 123, 'SO-1058', '2026-11-16', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Wheat flour 10kg', 'Grocery', 1400.00, 12),
  ('demo', 124, 'SO-1058', '2026-11-16', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Mineral water 6x1.5L', 'Beverages', 420.00, 32),
  ('demo', 125, 'SO-1058', '2026-11-16', 'Lahore Mart', 'buying@lahoremart.example', 'Lahore', 'Chocolate biscuits 12-pack', 'Snacks', 480.00, 13),
  ('demo', 126, 'SO-1059', '2026-11-17', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Black tea 950g', 'Beverages', 1650.00, 12),
  ('demo', 127, 'SO-1059', '2026-11-17', 'Peshawar Wholesale', 'info@peshawarwholesale.example', 'Peshawar', 'Basmati rice 5kg', 'Grocery', 1850.00, 15),
  ('demo', 128, 'SO-1060', '2026-11-18', 'Islamabad Corner Shop', 'hello@cornershop.example', 'Islamabad', 'Sugar 1kg', 'Grocery', 155.00, 80);
