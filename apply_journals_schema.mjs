// Apply journals_schema.sql to Neon via the serverless driver (HTTPS, no TCP).
// Reads DATABASE_URL from .env.local. Never prints credentials.
//
// The schema has a dollar-quoted function body (search_journal_entries)
// whose inner SELECT ends with a semicolon, so a naive split on ';' would
// cut the function in half. This script extracts the function block first
// and runs it as one statement, then splits the rest naively.
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
import { loadEnv } from './env.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);

const raw = fs.readFileSync('journals_schema.sql', 'utf8');
const cleaned = raw
  .split('\n')
  .filter((l) => !l.trim().startsWith('--'))
  .join('\n');

// Pull the function block out before splitting: from CREATE OR REPLACE
// FUNCTION through the closing "$$ LANGUAGE sql STABLE;".
const fnStart = cleaned.indexOf('CREATE OR REPLACE FUNCTION search_journal_entries');
const fnEndMarker = '$$ LANGUAGE sql STABLE;';
const fnEnd = cleaned.indexOf(fnEndMarker, fnStart);
if (fnStart < 0 || fnEnd < 0) throw new Error('search_journal_entries function block not found in journals_schema.sql');
const fnBlock = cleaned.slice(fnStart, fnEnd + fnEndMarker.length);
const rest = cleaned.slice(0, fnStart) + cleaned.slice(fnEnd + fnEndMarker.length);

const statements = rest.split(';').map((s) => s.trim()).filter(Boolean);
for (const stmt of statements) {
  await sql.query(stmt, []);
  console.log('OK:', stmt.split('\n')[0].slice(0, 70));
}
await sql.query(fnBlock, []);
console.log('OK: CREATE OR REPLACE FUNCTION search_journal_entries');

const tables = await sql`
  SELECT table_name FROM information_schema.tables
  WHERE table_schema = 'public' AND table_name = 'journal_entries'`;
console.log('journal_entries table present:', tables.length === 1);
const fns = await sql`
  SELECT routine_name FROM information_schema.routines
  WHERE routine_schema = 'public' AND routine_name = 'search_journal_entries'`;
console.log('search_journal_entries function present:', fns.length === 1);
