// Apply the journal v2 columns to Neon (journal_entries already exists):
//   source     — 'user' (the person wrote/saved it) vs 'model' (the AI's own
//                journal about them). The Journal tab shows only 'user'.
//   media_kind / media_url — an optional photo/song/video saved with an
//                entry (Journal upload, or Art Studio "Save to journal").
// Existing rows default to source='model', so the AI's entries stop
// appearing in anyone's Journal tab the moment this lands.
// Reads DATABASE_URL from .env.local. Never prints credentials.
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);

await sql.query(
  `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'model' CHECK (source IN ('user', 'model'))`,
  [],
);
console.log('OK: source');

await sql.query(
  `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS media_kind TEXT CHECK (media_kind IN ('image', 'audio', 'video'))`,
  [],
);
console.log('OK: media_kind');

await sql.query(`ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS media_url TEXT`, []);
console.log('OK: media_url');

const cols = await sql`
  SELECT column_name FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'journal_entries'
    AND column_name IN ('source', 'media_kind', 'media_url')
  ORDER BY column_name`;
console.log(
  'columns present:',
  cols.map((c) => c.column_name).join(', '),
);
