-- StreetChat server-managed sessions — auth piece 2.
-- One sessions table serves both channels: web login (token carried in an
-- httpOnly cookie by the future web app) and SMS (token is server-side only;
-- the phone number is the lookup key, never the identity).
-- The raw token is NEVER stored: only its SHA-256 hash. A leaked database
-- row cannot be used to impersonate anyone.
-- SMS sessions are temporary by design: 30 minutes of inactivity, 8 hours
-- absolute maximum. Web sessions live longer (default 30 days, no
-- inactivity limit) — the TTL is set by the caller at creation time.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- 'web' or 'sms'. The channel tells the caller which expiry rules apply.
    channel TEXT NOT NULL CHECK (channel IN ('web', 'sms')),
    -- Phone number for SMS sessions (normalized E.164, e.g. +13105551234);
    -- NULL for web sessions. A channel, never identity: the same person may
    -- legitimately use SMS from a borrowed number, so one number can be
    -- tied to different accounts over time, and one account to many numbers.
    channel_key TEXT,
    -- SHA-256 hex of the random token. The token itself exists only in the
    -- caller's hands (cookie, or server memory for SMS).
    token_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions (token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_user_channel ON sessions (user_id, channel);
CREATE INDEX IF NOT EXISTS idx_sessions_channel_key ON sessions (channel, channel_key) WHERE channel_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
