-- StreetChat media usage + async jobs — piece 5 (voice + creative studio).
-- media_usage: per-user, per-kind, per-day counters. Caps are enforced in
-- code (media.mjs) BEFORE any paid API call; this table is the ledger.
-- media_jobs: async video jobs (fal.ai queue). One row per submitted clip;
-- status is updated by getVideoJob() as the provider queue progresses.
-- Generated files themselves live in the user's private files (user_files
-- via storage.mjs), never in the public RAG.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS media_usage (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('tts', 'stt', 'image', 'music', 'video')),
    day DATE NOT NULL,
    count INT NOT NULL DEFAULT 0,
    UNIQUE (user_id, kind, day)
);

CREATE INDEX IF NOT EXISTS idx_media_usage_user_day ON media_usage (user_id, day);

CREATE TABLE IF NOT EXISTS media_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('video')),
    prompt TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'done', 'failed')),
    result_url TEXT,
    provider_job_id TEXT,
    -- Which provider owns this job: 'openrouter' (HeyGen video-1 via
    -- POST /api/v1/videos, the primary) or 'fal' (fal.ai MiniMax queue,
    -- the fallback). getVideoJob routes on this column. Added 2026-11-27
    -- by apply_media_provider.mjs; existing rows default to 'fal'.
    provider TEXT NOT NULL DEFAULT 'fal',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_media_jobs_user ON media_jobs (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_media_jobs_provider ON media_jobs (provider_job_id);
