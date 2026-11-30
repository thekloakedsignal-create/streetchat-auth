-- StreetChat dual autobiographical journals, plus the person's own diary.
--
-- Two channels in one table (the model's memory):
--   user_id = a user's UUID  -> that person's personal journal
--   user_id IS NULL          -> the general-knowledge journal
--
-- And one authorship split that decides what the person SEES:
--   source = 'model' -> written by the AI (its own journal about the
--             person: conversation summaries, facts it was asked to
--             remember). This is the model's memory. It is NEVER shown in
--             the person's Journal tab.
--   source = 'user'  -> written by the person themself: a Journal-tab
--             entry (words, a photo), or an Art Studio item they saved to
--             their journal. The Journal tab shows ONLY source='user'.
--
-- Entries are written by the model, in readable plain language, first
-- person, a few sentences — so the person can read their own journal.
-- The general journal must NEVER contain personal data (names, phone
-- numbers, addresses, case details). That rule is enforced in journals.mjs
-- before any general entry is written; the table itself cannot tell a
-- personal detail from a service fact, so the guard lives in code.
--
-- Retrieval is by embedding similarity AND recency, per channel:
-- search_journal_entries() returns the top_k personal entries and the
-- top_k general entries for a user, each scored 0.8 * similarity +
-- 0.2 * recency (recency halves roughly every 30 days).

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS journal_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- NULL = general-knowledge journal; a UUID = that user's personal journal.
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    -- Plain readable prose, first person, as the model writing about its
    -- own experience: what happened, what it learned, what matters.
    entry_text TEXT NOT NULL,
    entry_type TEXT NOT NULL CHECK (entry_type IN ('session', 'learning', 'preference', 'milestone')),
    -- 'user' = the person wrote/saved it; 'model' = the AI wrote it about
    -- them. The Journal tab shows only 'user'. Defaults to 'model' so the
    -- AI's existing entries never appear in anyone's diary.
    source TEXT NOT NULL DEFAULT 'model' CHECK (source IN ('user', 'model')),
    -- Optional media saved with the entry: a photo the person uploaded in
    -- the Journal, or an Art Studio item saved to the journal. media_url is
    -- a data URL (image/audio, up to 5 MB) or a remote URL (video).
    media_kind TEXT CHECK (media_kind IN ('image', 'audio', 'video')),
    media_url TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    embedding vector(1024)
);

CREATE INDEX IF NOT EXISTS idx_journal_user_created ON journal_entries (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_journal_embedding_hnsw ON journal_entries USING hnsw (embedding vector_cosine_ops);

-- Find relevant journal entries for a user: top_k personal + top_k general,
-- each scored by similarity and recency. NULL user entries are the general
-- channel and are returned for every user.
CREATE OR REPLACE FUNCTION search_journal_entries(
    query_embedding vector,
    p_user_id UUID,
    top_k INT DEFAULT 5
)
RETURNS TABLE (
    entry_id UUID,
    channel TEXT,
    entry_text TEXT,
    entry_type TEXT,
    created_at TIMESTAMPTZ,
    similarity FLOAT,
    score FLOAT
) AS $$
    WITH ranked AS (
        SELECT
            j.id AS entry_id,
            CASE WHEN j.user_id IS NULL THEN 'general' ELSE 'personal' END AS channel,
            j.entry_text,
            j.entry_type,
            j.created_at,
            1 - (j.embedding <=> query_embedding) AS similarity,
            0.8 * (1 - (j.embedding <=> query_embedding))
                + 0.2 * (1.0 / (1.0 + EXTRACT(EPOCH FROM (now() - j.created_at)) / 2592000.0)) AS score
        FROM journal_entries j
        WHERE j.embedding IS NOT NULL
          AND (j.user_id = p_user_id OR j.user_id IS NULL)
    ),
    personal AS (
        SELECT * FROM ranked WHERE channel = 'personal' ORDER BY score DESC LIMIT top_k
    ),
    general AS (
        SELECT * FROM ranked WHERE channel = 'general' ORDER BY score DESC LIMIT top_k
    )
    SELECT entry_id, channel, entry_text, entry_type, created_at, similarity, score
    FROM (SELECT * FROM personal UNION ALL SELECT * FROM general) u
    ORDER BY channel, score DESC;
$$ LANGUAGE sql STABLE;
