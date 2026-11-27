-- StreetChat SMS login conversation state — which step of the login flow
-- each phone number is on. This is login plumbing only: it holds the
-- pending username (normalized, public by nature — the person typed it) and
-- NEVER a phrase. Rows are deleted as soon as the login succeeds or fails,
-- so a half-finished login leaves no residue. A live SMS session in the
-- `sessions` table is what "logged in" means; this table only tracks the
-- two steps before that.

CREATE TABLE IF NOT EXISTS sms_conversations (
    phone_number TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('awaiting_username', 'awaiting_phrase')),
    pending_username TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
