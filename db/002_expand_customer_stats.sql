-- 002 (EXPAND): add a precomputed read model next to the old tables.
-- Nothing is removed. Old code keeps working; new code can opt in per request
-- through the `customer_stats_read` flag.
--
-- Known bug, kept on purpose for the demo: the triggers below never look at
-- orders.status, so a refund (status 'paid' -> 'refunded') leaves the order in
-- the stats. The guardrail metric catches it; 004 fixes it.

CREATE TABLE IF NOT EXISTS customer_stats (
  customer_id    int PRIMARY KEY REFERENCES customers (id),
  order_count    int NOT NULL DEFAULT 0,
  lifetime_cents bigint NOT NULL DEFAULT 0,
  last_order_at  timestamptz,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Dual write: keep customer_stats in step with every new order and line.
CREATE OR REPLACE FUNCTION customer_stats_on_order() RETURNS trigger AS $$
BEGIN
  INSERT INTO customer_stats AS s (customer_id, order_count, last_order_at)
  VALUES (NEW.customer_id, 1, NEW.created_at)
  ON CONFLICT (customer_id) DO UPDATE
    SET order_count   = s.order_count + 1,
        last_order_at = greatest(s.last_order_at, EXCLUDED.last_order_at),
        updated_at    = now();
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION customer_stats_on_item() RETURNS trigger AS $$
BEGIN
  UPDATE customer_stats s
     SET lifetime_cents = s.lifetime_cents + NEW.qty * NEW.price_cents,
         updated_at     = now()
    FROM orders o
   WHERE o.id = NEW.order_id AND s.customer_id = o.customer_id;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS customer_stats_order_trg ON orders;
CREATE TRIGGER customer_stats_order_trg AFTER INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION customer_stats_on_order();

DROP TRIGGER IF EXISTS customer_stats_item_trg ON order_items;
CREATE TRIGGER customer_stats_item_trg AFTER INSERT ON order_items
  FOR EACH ROW EXECUTE FUNCTION customer_stats_on_item();

-- Backfill from history (correct: only paid orders count).
INSERT INTO customer_stats (customer_id, order_count, lifetime_cents, last_order_at)
SELECT c.id,
       count(DISTINCT o.id) FILTER (WHERE o.status = 'paid'),
       coalesce(sum(i.qty * i.price_cents) FILTER (WHERE o.status = 'paid'), 0),
       max(o.created_at) FILTER (WHERE o.status = 'paid')
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
LEFT JOIN order_items i ON i.order_id = o.id
GROUP BY c.id
ON CONFLICT (customer_id) DO NOTHING;
