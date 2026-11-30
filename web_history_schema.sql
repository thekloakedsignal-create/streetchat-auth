-- Web chat history, grouped into threads — the signed-in account's past
-- conversations, saved on the server so they survive a reload or a
-- different device. A thread is one conversation: it opens in the Threads
-- tab, named from its first queries with a date, and re-opens into chat.
-- The current chat window always starts empty — old turns load only when
-- a thread is opened. Anonymous chat is never saved: there is no account
-- to save it to. Only real chat turns are recorded — a questions turn has
-- no reply. History is message text only, never a phrase.
--
-- Retention: newest 100 rows per thread, newest 50 threads per account.
-- Older threads (and their turns, via CASCADE) go when the cap is hit.

CREATE TABLE IF NOT EXISTS web_chat_threads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS web_chat_threads_user_updated_idx
  ON web_chat_threads (user_id, updated_at DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS web_chat_history (
    id SERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    thread_id UUID REFERENCES web_chat_threads(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS web_chat_history_user_created_idx
  ON web_chat_history (user_id, created_at DESC, id DESC);

-- The table was created 2026-11-30 before threads existed; add the column
-- for tables that already have it missing. This runs before the
-- thread_id index below, which needs the column to exist.
ALTER TABLE web_chat_history ADD COLUMN IF NOT EXISTS thread_id UUID REFERENCES web_chat_threads(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS web_chat_history_thread_created_idx
  ON web_chat_history (thread_id, created_at ASC, id ASC);
