-- StreetChat user folders: metadata for each user's private files.
-- The bytes live in the private `uploads` object-storage bucket under
-- users/<user-id>/documents/ or users/<user-id>/images/.
-- This table is the listing/search index and the ownership record:
-- every lookup is scoped by user_id, so one user can never see another's rows.
-- Personal files are NEVER in the public services RAG tables (documents/chunks).

CREATE TABLE IF NOT EXISTS user_files (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bucket TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    filename TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('document', 'image', 'video')),
    mime_type TEXT,
    size_bytes BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (user_id, storage_key)
);

CREATE INDEX IF NOT EXISTS idx_user_files_user ON user_files (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_files_kind ON user_files (user_id, kind, created_at DESC);
