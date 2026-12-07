# Step 05 notes

Live MCP URL: https://learn-mcp-step-05.mcp-bootcamp-4821.workers.dev/mcp

## What it is

The step 4 server (Better Auth sign-in, companies and roles in D1), now with a
business database: Neon Postgres. The KV notes are gone. A year of sales arrives
as a messy spreadsheet, and migrations take it through the first three normal
forms into the tables the sales tools will read.

- **Driver:** node-postgres (`pg`), one client per request, opened and closed in
  `src/db.ts`, the only file that talks to Postgres. Step 6 puts Hyperdrive in
  front of it.
- **Migrations:** numbered SQL files in `db/migrations/`, applied once each and
  in order by `scripts/migrate.ts`, which records them in
  `public.schema_migrations` and refuses a file that changed after it ran.
- **Branches:** `step-05` (deployed), `step-05-dev` (experiments), and a
  throwaway `test-run-…` branch for every `npm test`, deleted afterwards.
- **One database role for now:** the Neon owner runs the migrations and the
  server. Step 6 adds a least-privilege role and row-level security.

## Normalizing Stockroom's sales sheet

### The flat sheet (0001)

`staging.flat_sales`: 128 rows, one per order line, 60 orders from December 2025
to November 2026, for the demo company (`org_id = 'demo'`). The customer's name,
email and city and the product's name, category and price are typed again on
every row. Its anomalies, shown with the queries in
`db/explore/flat_sales_anomalies.sql`:

- **Update anomaly.** One fact lives on many rows, so the rows drift apart.
  Quetta Grocers is in Quetta on 17 rows and in Islamabad on 6 (it moved in
  August, and only new rows say so). Karachi Foods' email is on 18 rows:
  changing it on one order's 3 rows leaves 15 with the old one.
- **Insert anomaly.** A new product (Green tea 100 bags) or a new customer can't
  be added until someone orders: every row must be an order line, and the insert
  fails with `null value in column "order_no"`.
- **Delete anomaly.** Cancelling Faisalabad Traders' only order (SO-1026)
  deletes everything we knew about Faisalabad Traders and about Laundry powder
  2kg: 1 row each before, 0 after.

### First normal form (0002)

- **Rule:** every cell holds one value, and a key tells every row apart.
- **What breaks it:** `product_name` and `category` on rows 31, 68 and 110 hold
  lists ("Basmati rice 5kg, Cooking oil 5L"), and those rows' `unit_price` and
  `quantity` describe a set, not one product.
- **The fix:** `staging.sales_1nf`, key `(org_id, order_no, product_name)`. Each
  list becomes one row per product, paired with the category at the same
  position. Each product takes its own price from its nearest single-product
  sale (the set's price was the sum: 4,600 = 1,850 + 2,750), and the set count
  as its quantity.
- **A decision:** SO-1013 then sold Basmati rice twice at the same price (row
  31's set and row 32), so they become one line of 3 + 18 = 21 bags.
- **The check:** revenue is still 1,703,715.00, and no cell holds a list. 128
  rows became 131 lines.

### Second normal form (0003)

- **Rule:** in 1NF, and every non-key column depends on the whole key, not part
  of it.
- **What breaks it:** with the key `(org_id, order_no, product_name)`,
  `order_date`, `customer_name`, `customer_email` and `customer_city` depend on
  `order_no` alone (facts about the order), and `category` depends on
  `product_name` alone (a fact about the product). Only `unit_price` and
  `quantity` depend on the whole key.
- **The fix:** split by what each fact is about: `staging.orders_2nf` (60
  orders), `staging.products_2nf` (11 products) and `staging.order_lines_2nf`
  (131 lines), linked by foreign keys.
- **Decisions, where copies of one fact disagreed:** order SO-1033's two lines
  had two emails (row 71's typo), so each order takes the email its customer
  uses most. Mango juice was "Beverages" on 12 lines and "Juices" on 1, so each
  product takes its most common category.
- **What 2NF doesn't fix:** each order still carries its customer's city, so
  Quetta Grocers still has two.

### Third normal form (0004)

- **Rule:** in 2NF, and no column depends on another non-key column.
- **What breaks it:** in `orders_2nf`, `customer_email` and `customer_city`
  depend on `customer_name`, not on the order:
  `order_no → customer_name → city`. In `products_2nf`, the category is free
  text, so a typo makes a new category and a category can't exist without a
  product.
- **The fix:** `customers`, `categories`, `products`, `orders` and `order_items`
  in the `public` schema, each with a numeric ID so a rename changes one row.
- **Decisions:** a customer's city is the city on their latest order, so Quetta
  Grocers is in Islamabad. A product's `list_price` is its latest sale price, so
  Cooking oil 5L is 2,950.
- **The check:** 4 categories, 11 products, 8 customers, 60 orders, 131 order
  items, and the same revenue as the sheet.

### The copy we keep on purpose: `order_items.unit_price`

It looks like `products.list_price` stored again, which 3NF tells us to avoid.
But it is a different fact: the price this sale was made at. Cooking oil went
from 2,750 to 2,950 rupees on 1 July 2026. February's sales must still say
2,750, or every past invoice and revenue total would change when the catalog
does. So `unit_price` depends on the line, and it stays.

### The company in every key (book lesson 19.7)

Every table has `org_id`, every primary key starts with it (for example
`(org_id, order_id)`), and every foreign key includes it (for example
`(org_id, customer_id) → customers (org_id, customer_id)`). An order line can
then only point at an order and a product of its own company: the database
refuses a row that points at another company's row, even if the numbers match. A
test checks exactly that.

### Constraints

- **NOT NULL** on every column: a customer without an email, or a line without a
  price, can't be stored.
- **CHECK:** quantity above 0, prices not negative (list price above 0), names
  and cities not empty, an email that looks like one, and order numbers shaped
  like `SO-1234`.
- **UNIQUE** within a company: a customer's email, a category's name, a
  product's name and an order number.
- **Foreign keys:** deleting an order deletes its lines (`ON DELETE CASCADE`)
  and nothing else; a product or customer that has sales can't be deleted.

### The anomalies, after

| Anomaly | In the sheet                                                              | In 3NF                                             |
| ------- | ------------------------------------------------------------------------- | -------------------------------------------------- |
| Update  | Quetta Grocers has two cities; changing an email means changing every row | One `customers` row: change the city or email once |
| Insert  | A product or customer can't exist before its first order                  | Insert into `products` or `customers` any time     |
| Delete  | Cancelling SO-1026 erases Faisalabad Traders and Laundry powder           | Deleting the order removes its lines only          |

### ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "has"
    products ||--o{ order_items : "is sold as"

    categories {
        text org_id PK
        bigint category_id PK
        text name "unique per company"
    }
    products {
        text org_id PK, FK
        bigint product_id PK
        bigint category_id FK
        text name "unique per company"
        numeric list_price "today's price, above 0"
    }
    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "unique per company"
        text city "where they are now"
    }
    orders {
        text org_id PK, FK
        bigint order_id PK
        text order_no "SO-1234, unique per company"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        bigint order_id PK, FK
        bigint product_id PK, FK
        integer quantity "above 0"
        numeric unit_price "price at the sale, a copy on purpose"
    }
```

## Seeding my company

The demo data belongs to the company `demo`. To see it when signed in, copy it
into your own company:

1. Find your company's org ID in the sign-in database (use the email you signed
   up with):

   ```bash
   npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId WHERE u.email = 'you@example.com'"
   ```

2. Copy the demo data into it: `npm run db:seed:step-05 -- <org id>` for the
   deployed branch, or `npm run db:seed -- <org id>` for the dev branch. Running
   it twice copies nothing the second time.

## The read-only tools

Three tools sit on the normalized tables (`src/sales-tools.ts`). All three are
marked `readOnlyHint`, run only SQL written in this project, and work only on
the signed-in user's company: the company comes from the verified token and is
always `$1`. No tool takes SQL, a table name or a company ID.

- **`describe_schema`**: each table's purpose, columns, primary key, foreign
  keys, unique and check rules, read from Postgres's own catalog so it always
  matches the migrations, plus how many rows your company has in each. No sample
  rows. `include_flat_sheet` adds `staging.flat_sales`.
- **`answer_business_question`**: one of ten named questions
  (`src/questions.ts`), each a fixed, parameterized query: monthly_revenue,
  top_products, best_customers, revenue_by_category, revenue_by_city,
  order_summary, largest_orders, price_changes, slow_products and
  lapsed_customers. Optional `from` and `to` dates and a `limit` of up to 25
  rows. Every query starts from one `sales` block that applies the company and
  the period, so no question can forget them.
- **`compare_designs`**: asks one question of the flat sheet and of the
  normalized tables, lists where the answers differ and names the anomaly
  (`src/compare-designs.ts`). For the demo data it finds Quetta Grocers in two
  cities, Mango juice in two categories, Hyderabad Store split in two by an
  email typo, and the list cells' made-up categories, while total revenue is the
  same in both designs.

`test/sales-tools.test.ts` calls them through the MCP server as three companies:
a copy of the demo company, a company with one sale that reuses the same row
IDs, and an empty one. Each company sees only its own rows.

## Reflection

- **What I learned:** Mujhe samajh aaya ke tables alag karne se data saaf rehta hai.
- **What was hard and how I got past it:** Edge mein sign-in page nahi khula, "connection reset" aaya. Chrome mein khul gaya.
- **What I will learn next on my own:** SQL achi tarah seekhunga, docs aur practice se.

