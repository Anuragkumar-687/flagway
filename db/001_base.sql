-- 001: the schema the orders service has been running on for years.
-- The customer dashboard is computed on every read by aggregating every order
-- and order line the customer has ever had.

CREATE TABLE IF NOT EXISTS customers (
  id   serial PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id   serial PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id          bigserial PRIMARY KEY,
  customer_id int NOT NULL REFERENCES customers (id),
  status      text NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'refunded')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_items (
  order_id    bigint NOT NULL REFERENCES orders (id),
  product_id  int NOT NULL REFERENCES products (id),
  qty         int NOT NULL,
  price_cents int NOT NULL
);

CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders (customer_id);
CREATE INDEX IF NOT EXISTS order_items_order_idx ON order_items (order_id);
-- Covering index that exists only so the dashboard aggregation can skip the heap.
-- Every order line written pays for it.
CREATE INDEX IF NOT EXISTS order_items_dashboard_idx ON order_items (order_id) INCLUDE (qty, price_cents);

-- Synthetic history: 2,000 customers, ~120,000 orders, ~480,000 order lines.
INSERT INTO customers (name)
SELECT 'Customer ' || g FROM generate_series(1, 2000) g
WHERE NOT EXISTS (SELECT 1 FROM customers);

INSERT INTO products (name)
SELECT 'Product ' || g FROM generate_series(1, 200) g
WHERE NOT EXISTS (SELECT 1 FROM products);

INSERT INTO orders (customer_id, status, created_at)
SELECT 1 + (random() * 1999)::int,
       CASE WHEN random() < 0.04 THEN 'refunded' ELSE 'paid' END,
       now() - (random() * interval '900 days')
FROM generate_series(1, 120000)
WHERE NOT EXISTS (SELECT 1 FROM orders);

INSERT INTO order_items (order_id, product_id, qty, price_cents)
SELECT o.id, 1 + (random() * 199)::int, 1 + (random() * 3)::int, 199 + (random() * 9800)::int
FROM orders o, generate_series(1, 4)
WHERE NOT EXISTS (SELECT 1 FROM order_items);

ANALYZE;
