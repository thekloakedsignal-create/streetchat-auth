// Apply auth_schema.sql to Neon via the serverless driver (HTTPS, no TCP).
// Reads DATABASE_URL from .env.local. Never prints credentials.
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';

const env = {};
for (const line of fs.readFileSync('.env.local', 'utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0, i)] = line.slice(i + 1).replace(/^"|"$/g, '');
}
const sql = neon(env.DATABASE_URL);

const raw = fs.readFileSync('auth_schema.sql', 'utf8');
// Strip full-line comments first (the naive splitter must not see them),
// then split on semicolons. This schema has no dollar-quoted bodies.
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
const tables = await sql`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name='users'`;
console.log('users table present:', tables.length === 1);
