-- Web chat history — the signed-in account's past chat turns, saved on the
-- server so the conversation survives a reload or a different device.
-- Same shape as sms_history, keyed by user_id only: web chat always has an
-- account (anonymous chat is never saved — there is no account to save it
-- to). Only real chat turns are recorded — a questions turn has no reply.
-- History is message text only, never a phrase. Kept to the newest 20
-- rows — the same window the page keeps in memory (chatHistory, last 20).
CREATE TABLE IF NOT EXISTS web_chat_history (
    id SERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS web_chat_history_user_created_idx
  ON web_chat_history (user_id, created_at DESC, id DESC);
