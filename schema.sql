-- Neon Postgres + pgvector schema
-- Orange County unhoused-services RAG
--
-- Run once, after NEON_DATABASE_URL is set, e.g.:
--   psql "$NEON_DATABASE_URL" -f schema.sql
--
-- EMBED_DIM is configurable in one place: edit the \set line below
-- (4096 for the 8B model, 2048 for the 1B fallback) before running.
-- Verified 2026-11-25 from OpenRouter:
--   nvidia/nemotron-3.5-embed-8b:free  -> 4096-dim vectors
--   nvidia/nemotron-3.5-embed-1b:free  -> 2048-dim vectors
--   (https://openrouter.ai/nvidia/nemotron-3.5-embed-8b:free
--    https://openrouter.ai/nvidia/nemotron-3.5-embed-1b%3Afree)
-- If you switch models, change the \set line below and
-- re-embed everything: vectors from different models/dimensions
-- must NOT be mixed in one table.

\set EMBED_DIM 1024

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS documents (
    id          SERIAL PRIMARY KEY,
    source_url  TEXT NOT NULL UNIQUE,
    title       TEXT NOT NULL,
    category    TEXT NOT NULL,
    fetched_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    text        TEXT NOT NULL,
    char_count  INT GENERATED ALWAYS AS (char_length(text)) STORED
);

CREATE TABLE IF NOT EXISTS chunks (
    id          SERIAL PRIMARY KEY,
    document_id INT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    chunk_index INT NOT NULL,
    text        TEXT NOT NULL,
    embedding   vector(:EMBED_DIM),
    model       TEXT,
    -- Cost-tier metadata (see cost_tiers.mjs — the classifier — and
    -- backfill_cost_tiers.mjs). Street-context retrieval filters and
    -- orders on these tags; the chat model never sees them directly.
    --   metadata.cost_tier: 'free' | 'low-cost' | 'paid'
    --                      | 'private-pay' | 'unknown'
    --   metadata.no_id_needed: true         — text says no ID required
    --   metadata.no_insurance_needed: true  — text says no insurance required
    --   metadata.walk_in: true              — walk-in / drop-in / no appointment
    metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (document_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_chunks_document_id ON chunks (document_id);
CREATE INDEX IF NOT EXISTS idx_documents_category ON documents (category);

-- HNSW is preferred on Neon for approximate nearest-neighbour search
-- (fast, good recall). IVFFlat is the alternative if HNSW is
-- unavailable on an older pgvector. Create HNSW; if it fails,
-- replace with:
--   CREATE INDEX idx_chunks_embedding_ivf
--     ON chunks USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);
CREATE INDEX IF NOT EXISTS idx_chunks_embedding_hnsw
    ON chunks USING hnsw (embedding vector_cosine_ops);

-- Vector similarity search.
-- Usage: SELECT * FROM search_chunks('[0.1, ...]'::vector, 5);
-- The query embedding must have the same dimension as the table.
CREATE OR REPLACE FUNCTION search_chunks(
    query_embedding vector,
    top_k INT DEFAULT 5,
    category_filter TEXT DEFAULT NULL
)
RETURNS TABLE (
    chunk_id   INT,
    document_id INT,
    source_url TEXT,
    title      TEXT,
    category   TEXT,
    chunk_index INT,
    text       TEXT,
    similarity FLOAT
) AS $$
    SELECT
        c.id,
        c.document_id,
        d.source_url,
        d.title,
        d.category,
        c.chunk_index,
        c.text,
        1 - (c.embedding <=> query_embedding) AS similarity
    FROM chunks c
    JOIN documents d ON d.id = c.document_id
    WHERE c.embedding IS NOT NULL
      AND (category_filter IS NULL OR d.category = category_filter)
    ORDER BY c.embedding <=> query_embedding
    LIMIT top_k;
$$ LANGUAGE sql STABLE;
