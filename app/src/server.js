// Orders API. One endpoint is under migration: GET /customers/:id/dashboard.
//
// Every read records two things in Flagsmith Experimentation:
//   dashboard_read_ms  the database time of the read path that served it (Mean, lower is better)
//   read_mismatch      the new path disagreed with the legacy path (Occurrence, guardrail)
// The new path is shadow-checked against the legacy one on SHADOW_RATE of reads.

import express from 'express';
import { performance } from 'node:perf_hooks';
import { pool } from './db.js';
import { flagsmith, readPathFor } from './flags.js';
import { legacy, sameDashboard, statsTable } from './readPaths.js';

const SHADOW_RATE = Number(process.env.SHADOW_RATE ?? 0.5);
const PORT = Number(process.env.PORT ?? 3000);
const app = express();
app.use(express.json());

app.get('/health', (_req, res) => res.json({ ok: true }));

app.get('/customers/:id/dashboard', async (req, res, next) => {
  try {
    const customerId = Number(req.params.id);
    const identifier = `c_${customerId}`;
    const path = await readPathFor(identifier);

    const t0 = performance.now();
    const dashboard = path === 'stats_table' ? await statsTable(customerId) : await legacy(customerId);
    const ms = performance.now() - t0;
    flagsmith.trackEvent('dashboard_read_ms', { identifier, value: Number(ms.toFixed(3)) });

    if (path === 'stats_table' && Math.random() < SHADOW_RATE) {
      const expected = await legacy(customerId);
      if (!sameDashboard(dashboard, expected)) {
        flagsmith.trackEvent('read_mismatch', { identifier, metadata: { got: dashboard, expected } });
        console.warn(`read_mismatch ${identifier}`, JSON.stringify({ got: dashboard, expected }));
      }
    }

    res.set('x-read-path', path).set('x-read-ms', ms.toFixed(3)).json(dashboard);
  } catch (err) {
    next(err);
  }
});

// Writes the traffic simulator uses: new orders and refunds.
app.post('/orders', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { customer_id: customerId, items } = req.body;
    await client.query('BEGIN');
    const { rows } = await client.query('INSERT INTO orders (customer_id) VALUES ($1) RETURNING id', [customerId]);
    for (const item of items) {
      await client.query(
        'INSERT INTO order_items (order_id, product_id, qty, price_cents) VALUES ($1, $2, $3, $4)',
        [rows[0].id, item.product_id, item.qty, item.price_cents],
      );
    }
    await client.query('COMMIT');
    res.status(201).json({ id: rows[0].id });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

app.post('/orders/:id/refund', async (req, res, next) => {
  try {
    const { rowCount } = await pool.query(
      "UPDATE orders SET status = 'refunded' WHERE id = $1 AND status = 'paid'", [req.params.id],
    );
    res.status(rowCount ? 200 : 404).json({ refunded: rowCount === 1 });
  } catch (err) {
    next(err);
  }
});

// Refund the customer's most recent paid order.
app.post('/customers/:id/refund-latest', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `UPDATE orders SET status = 'refunded'
        WHERE id = (SELECT id FROM orders WHERE customer_id = $1 AND status = 'paid'
                     ORDER BY created_at DESC LIMIT 1)
        RETURNING id`,
      [req.params.id],
    );
    res.status(rows.length ? 200 : 404).json({ refunded: rows[0]?.id ?? null });
  } catch (err) {
    next(err);
  }
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: err.message });
});

const server = app.listen(PORT, () => console.log(`orders-api on :${PORT}`));

async function shutdown() {
  server.close();
  await flagsmith.close(); // send buffered events before exiting
  await pool.end();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
