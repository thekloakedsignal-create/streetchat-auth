// Apply menu_schema.sql to Neon via the serverless driver (HTTPS, no TCP).
// Reads DATABASE_URL from .env.local. Never prints credentials.
//
// The schema has no dollar-quoted bodies, so a naive split on ';' is safe
// (same pattern as apply_sessions_schema.mjs).
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
import { loadEnv } from './env.mjs';

const env = loadEnv();
if (!env.DATABASE_URL) {
  console.error('DATABASE_URL missing from .env.local');
  process.exit(1);
}
const sql = neon(env.DATABASE_URL);

const raw = fs.readFileSync('menu_schema.sql', 'utf8');
const cleaned = raw
  .split('\n')
  .filter((l) => !l.trim().startsWith('--'))
  .join('\n');
const statements = cleaned
  .split(';')
  .map((s) => s.trim())
  .filter(Boolean);

for (const stmt of statements) {
  await sql.query(stmt, []);
  console.log('OK:', stmt.split('\n')[0].slice(0, 70));
}

const tables = await sql`
  SELECT table_name FROM information_schema.tables
  WHERE table_schema = 'public'
    AND table_name IN ('starred_resources', 'goals', 'goal_progress', 'contacts', 'appointments')
  ORDER BY table_name`;
console.log('tables present:', tables.map((t) => t.table_name).join(', '));
const expected = ['appointments', 'contacts', 'goal_progress', 'goals', 'starred_resources'];
const missing = expected.filter((t) => !tables.some((r) => r.table_name === t));
if (missing.length) {
  console.error('MISSING tables:', missing.join(', '));
  process.exit(1);
}
console.log('menu schema applied: all 5 tables present');
