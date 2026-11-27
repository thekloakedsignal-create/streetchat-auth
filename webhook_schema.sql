-- TextBee webhook delivery log: idempotency for incoming webhook events.
-- TextBee retries a delivery up to 10 times (5xx) or 3 times (3xx/4xx), and
-- every attempt of one delivery carries the same idempotencyKey. A unique
-- index on the key makes "already processed" a cheap, race-free check:
-- the webhook returns 200 without re-processing a duplicate.
-- Rows older than 30 days can be pruned (TextBee stops retrying a delivery
-- 30 days after the event), e.g. DELETE FROM webhook_deliveries WHERE
-- received_at < now() - interval '30 days'.

CREATE TABLE IF NOT EXISTS webhook_deliveries (
    idempotency_key TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_received ON webhook_deliveries (received_at);
