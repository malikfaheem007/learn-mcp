import type { Db } from "./db";

// open_order_form: what the OrderForm widget needs to let a person enter an
// order themselves: the company's customers and products to pick from, with
// each product's current list price for an estimated total. It reads only;
// the order itself is created by create_order, which the widget calls through
// the host when the person presses "Create order".
//
// Both queries name the company ($1) in their WHERE, and run inside
// forTenant, where row-level security limits them to the same company: two
// guards, as in every tool.

// The most customers or products the form lists. A distributor with more
// needs a search box, not a longer list; the tool says when a list was cut.
export const MAX_FORM_CHOICES = 200;

export interface FormCustomer {
  customer_id: number;
  name: string;
  city: string;
}

export interface FormProduct {
  product_id: number;
  name: string;
  category: string;
  list_price: string; // money as text, so no cents are lost
}

export interface OrderFormChoices {
  customers: FormCustomer[];
  products: FormProduct[];
  truncated: boolean;
}

export async function orderFormChoices(db: Db, orgId: string): Promise<OrderFormChoices> {
  // One more than the limit, to know whether the list was cut.
  const customers = await db.query<FormCustomer>(
    `SELECT customer_id::int AS customer_id, name, city
       FROM customers
      WHERE org_id = $1
      ORDER BY name, customer_id
      LIMIT $2`,
    [orgId, MAX_FORM_CHOICES + 1],
  );
  const products = await db.query<FormProduct>(
    `SELECT p.product_id::int AS product_id, p.name, c.name AS category,
            p.list_price::numeric(12,2)::text AS list_price
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1
      ORDER BY p.name, p.product_id
      LIMIT $2`,
    [orgId, MAX_FORM_CHOICES + 1],
  );
  return {
    customers: customers.rows.slice(0, MAX_FORM_CHOICES),
    products: products.rows.slice(0, MAX_FORM_CHOICES),
    truncated: customers.rows.length > MAX_FORM_CHOICES || products.rows.length > MAX_FORM_CHOICES,
  };
}
