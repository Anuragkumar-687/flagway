-- CONTRACT: remove what only the legacy dashboard read path needed.
-- Applied by `pilot approve contract` only, after the flag serves the new path
-- to everyone and a human has typed the approval. Not reversible without a
-- rebuild of the index (minutes on a large table), so it runs last.

DROP INDEX CONCURRENTLY IF EXISTS order_items_dashboard_idx;
