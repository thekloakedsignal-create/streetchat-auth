-- Peer advice submissions (Rose 2026-11-27): free-text, no preset themes.
-- One row per submission. No identity: no user_id, no phone, no name.
-- kind: which of the three Peer advice options the person picked.
-- status: pending until a human (Rose) approves; reject = deleted.
CREATE TABLE IF NOT EXISTS peer_advice (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    kind TEXT NOT NULL CHECK (kind IN ('feedback', 'resource', 'review')),
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_peer_advice_status
    ON peer_advice (status, created_at DESC);
