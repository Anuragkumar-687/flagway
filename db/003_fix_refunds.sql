-- 003 (FIX): refunds must leave customer_stats.
-- Found by the `read_mismatch` guardrail during the first experiment: the
-- dual-write triggers in 002 only handled inserts, so refunded orders stayed in
-- order_count and lifetime_cents.

CREATE OR REPLACE FUNCTION customer_stats_on_status() RETURNS trigger AS $$
DECLARE sign int := CASE WHEN NEW.status = 'refunded' THEN -1 ELSE 1 END;
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  UPDATE customer_stats s
     SET order_count    = s.order_count + sign,
         lifetime_cents = s.lifetime_cents + sign * coalesce(
           (SELECT sum(qty * price_cents) FROM order_items WHERE order_id = NEW.id), 0),
         last_order_at  = (SELECT max(created_at) FROM orders
                            WHERE customer_id = NEW.customer_id AND status = 'paid'),
         updated_at     = now()
   WHERE s.customer_id = NEW.customer_id;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS customer_stats_status_trg ON orders;
CREATE TRIGGER customer_stats_status_trg AFTER UPDATE OF status ON orders
  FOR EACH ROW EXECUTE FUNCTION customer_stats_on_status();

-- Repair rows the bug already drifted.
UPDATE customer_stats s
   SET order_count = t.order_count, lifetime_cents = t.lifetime_cents,
       last_order_at = t.last_order_at, updated_at = now()
  FROM (
    SELECT c.id AS customer_id,
           count(DISTINCT o.id) FILTER (WHERE o.status = 'paid') AS order_count,
           coalesce(sum(i.qty * i.price_cents) FILTER (WHERE o.status = 'paid'), 0) AS lifetime_cents,
           max(o.created_at) FILTER (WHERE o.status = 'paid') AS last_order_at
    FROM customers c
    LEFT JOIN orders o ON o.customer_id = c.id
    LEFT JOIN order_items i ON i.order_id = o.id
    GROUP BY c.id
  ) t
 WHERE s.customer_id = t.customer_id
   AND (s.order_count, s.lifetime_cents, s.last_order_at)
       IS DISTINCT FROM (t.order_count, t.lifetime_cents, t.last_order_at);
