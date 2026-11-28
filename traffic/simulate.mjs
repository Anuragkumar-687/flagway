#!/usr/bin/env node
// Simulated customers using the orders API. The customers are scripted; the
// measurements are not: every read time is a real query against real Postgres.
//
//   node traffic/simulate.mjs [--customers 2000] [--visits 4] [--concurrency 16]
//
// Each customer opens their dashboard a few times. Some place an order, some
// get a refund and then look at their dashboard again (that is how a stale read
// model shows up: the refund is in orders but not in customer_stats).

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) : fallback;
};
const API = process.env.ORDERS_API ?? 'http://localhost:3000';
const CUSTOMERS = arg('customers', 2000);
const VISITS = arg('visits', 4);
const CONCURRENCY = arg('concurrency', 16);
const ORDER_RATE = 0.15;
const REFUND_RATE = 0.06;

const stats = { reads: 0, legacy: [], stats_table: [], orders: 0, refunds: 0, errors: 0 };
const pick = (n) => 1 + Math.floor(Math.random() * n);

async function read(customerId) {
  const res = await fetch(`${API}/customers/${customerId}/dashboard`);
  if (!res.ok) throw new Error(`dashboard ${res.status}`);
  await res.arrayBuffer();
  stats.reads++;
  stats[res.headers.get('x-read-path')]?.push(Number(res.headers.get('x-read-ms')));
}

async function customerSession(customerId) {
  for (let v = 0; v < VISITS; v++) {
    await read(customerId);
    if (Math.random() < ORDER_RATE) {
      const items = Array.from({ length: pick(3) }, () => ({
        product_id: pick(200), qty: pick(3), price_cents: 199 + pick(9800),
      }));
      const res = await fetch(`${API}/orders`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ customer_id: customerId, items }),
      });
      if (res.ok) stats.orders++;
    }
    if (Math.random() < REFUND_RATE) {
      const res = await fetch(`${API}/customers/${customerId}/refund-latest`, { method: 'POST' });
      if (res.ok) {
        stats.refunds++;
        await read(customerId); // "did my refund go through?"
      }
    }
  }
}

const queue = Array.from({ length: CUSTOMERS }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
const started = Date.now();
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (queue.length) {
    const id = queue.pop();
    try {
      await customerSession(id);
    } catch (err) {
      stats.errors++;
      if (stats.errors < 5) console.error(`customer ${id}: ${err.message}`);
    }
  }
}));

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const p95 = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length * 0.95)] : 0);
console.log(JSON.stringify({
  customers: CUSTOMERS,
  seconds: Math.round((Date.now() - started) / 1000),
  reads: stats.reads,
  orders: stats.orders,
  refunds: stats.refunds,
  errors: stats.errors,
  legacy: { reads: stats.legacy.length, mean_ms: +mean(stats.legacy).toFixed(3), p95_ms: +p95(stats.legacy).toFixed(3) },
  stats_table: { reads: stats.stats_table.length, mean_ms: +mean(stats.stats_table).toFixed(3), p95_ms: +p95(stats.stats_table).toFixed(3) },
}, null, 2));
