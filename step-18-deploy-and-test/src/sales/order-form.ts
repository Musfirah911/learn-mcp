/**
 * What the order form lets the user pick from: the company's own customers and
 * products, capped so the payload stays small. Read-only. Call it inside
 * forTenant with the company from the verified token; row-level security
 * also hides every other company's rows.
 */
import type { Db } from "../db/client";

export const FORM_LIST_LIMIT = 50;

export type FormCustomer = { name: string; email: string };
export type FormProduct = { name: string; price: number };
export type OrderFormChoices = {
  customers: FormCustomer[];
  products: FormProduct[];
  /** How many there are in all, so the widget can say the list was cut. */
  totals: { customers: number; products: number };
};

const CUSTOMERS = `
  SELECT name, email, count(*) OVER ()::int AS total
  FROM public.customers WHERE org_id = $1 ORDER BY name, email LIMIT $2`;
const PRODUCTS = `
  SELECT name, list_price::float8 AS price, count(*) OVER ()::int AS total
  FROM public.products WHERE org_id = $1 ORDER BY name LIMIT $2`;

export async function orderFormChoices(db: Db, orgId: string): Promise<OrderFormChoices> {
  const { rows: customers } = await db.query<FormCustomer & { total: number }>(CUSTOMERS, [orgId, FORM_LIST_LIMIT]);
  const { rows: products } = await db.query<FormProduct & { total: number }>(PRODUCTS, [orgId, FORM_LIST_LIMIT]);
  return {
    customers: customers.map(({ name, email }) => ({ name, email })),
    products: products.map(({ name, price }) => ({ name, price })),
    totals: { customers: customers[0]?.total ?? 0, products: products[0]?.total ?? 0 },
  };
}
