// The two ways to answer "what does this customer's dashboard say?".
// Both return the same shape so they can be compared field by field.

import { pool } from './db.js';

// Control: the query the service has always run. Aggregates every paid order
// line the customer has ever had, on every read.
export async function legacy(customerId) {
  const { rows } = await pool.query(
    `SELECT count(DISTINCT o.id)::int                       AS order_count,
            coalesce(sum(i.qty * i.price_cents), 0)::bigint AS lifetime_cents,
            max(o.created_at)                               AS last_order_at
       FROM orders o
       JOIN order_items i ON i.order_id = o.id
      WHERE o.customer_id = $1 AND o.status = 'paid'`,
    [customerId],
  );
  return normalise(rows[0]);
}

// Variant: one primary-key lookup on the read model added by 002.
export async function statsTable(customerId) {
  const { rows } = await pool.query(
    'SELECT order_count, lifetime_cents, last_order_at FROM customer_stats WHERE customer_id = $1',
    [customerId],
  );
  return normalise(rows[0]);
}

function normalise(row) {
  return {
    order_count: Number(row?.order_count ?? 0),
    lifetime_cents: Number(row?.lifetime_cents ?? 0),
    last_order_at: row?.last_order_at ? new Date(row.last_order_at).toISOString() : null,
  };
}

export function sameDashboard(a, b) {
  return a.order_count === b.order_count
    && a.lifetime_cents === b.lifetime_cents
    && a.last_order_at === b.last_order_at;
}
