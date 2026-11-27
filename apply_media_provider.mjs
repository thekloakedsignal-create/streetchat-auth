// Migration for the OpenRouter creative-zone primaries (2026-11-27):
// 1. media_jobs.provider — so getVideoJob can tell an OpenRouter job
//    (heygen/heygen-video-1 via POST /api/v1/videos) from a fal.ai job.
//    Existing rows are fal jobs, so the default is 'fal'.
// 2. user_files.kind gains 'video' — a completed OpenRouter video is
//    downloaded and saved into the user's private files, like an image.
//    (storage.mjs assertKind/kindDir are extended alongside.)
// Idempotent: safe to re-run. Uses the serverless driver over HTTPS.
import { loadEnv } from './env.mjs';
import { neon } from '@neondatabase/serverless';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);

await sql.query(
  `ALTER TABLE media_jobs ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'fal'`,
  [],
);
console.log('media_jobs.provider: ok');

await sql.query(
  `ALTER TABLE user_files DROP CONSTRAINT IF EXISTS user_files_kind_check`,
  [],
);
await sql.query(
  `ALTER TABLE user_files ADD CONSTRAINT user_files_kind_check CHECK (kind IN ('document', 'image', 'video'))`,
  [],
);
console.log('user_files.kind now allows video: ok');

const check = await sql.query(
  `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'user_files'::regclass AND contype = 'c'`,
  [],
);
console.log(JSON.stringify(check, null, 2));
const cols = await sql.query(
  `SELECT column_name FROM information_schema.columns WHERE table_name = 'media_jobs' AND column_name = 'provider'`,
  [],
);
console.log('provider column present:', cols.length === 1);
