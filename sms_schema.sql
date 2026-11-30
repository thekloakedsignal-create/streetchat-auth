-- StreetChat SMS conversation state — which step of the login flow each
-- phone number is on, or 'guest' when the number is chatting without an
-- account. This is login plumbing only: it holds the pending username
-- (normalized, public by nature — the person typed it) and NEVER a phrase.
-- A 'guest' row marks a number chatting as a guest; its updated_at is the
-- 30-minute window after which the first-text intro is shown again. Rows
-- are deleted as soon as the login succeeds or fails, so a half-finished
-- login leaves no residue. A live SMS session in the `sessions` table is
-- what "logged in" means; this table only tracks the steps before that,
-- plus guest activity.
--
-- Live change 2026-11-29: the CHECK was widened to include 'guest'
-- (apply_guest_state.mjs); fresh setups get it from this file.

CREATE TABLE IF NOT EXISTS sms_conversations (
    phone_number TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('awaiting_username', 'awaiting_phrase', 'guest')),
    pending_username TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-number SMS conversation history, so a text thread remembers what
-- was already said. The web passes history from the client; SMS has no
-- client to do that, so the server keeps it. Only real chat turns are
-- recorded — commands and login-flow messages are not. History is
-- message text only, never a phrase.
-- ISOLATION (the thing that matters): a thread belongs to an account.
-- Logged-in turns are keyed by user_id, so one account's thread never
-- shows in another account's thread, on any phone. Guest turns have
-- user_id NULL and are keyed by phone number — a guest thread is the
-- phone's, and never mixes with any account's thread. Kept to the newest
-- 6 turns per thread (the decider and the prompt only use the last 6).
CREATE TABLE IF NOT EXISTS sms_history (
    id SERIAL PRIMARY KEY,
    phone_number TEXT NOT NULL,
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sms_history_phone_created_idx
  ON sms_history (phone_number, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sms_history_user_created_idx
  ON sms_history (user_id, created_at DESC, id DESC);
