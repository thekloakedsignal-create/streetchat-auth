// Apply profile_schema.sql to Neon via the serverless driver (HTTPS).
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';

const env = {};
for (const line of fs.readFileSync('.env.local', 'utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0, i)] = line.slice(i + 1).replace(/^"|"$/g, '');
}
const sql = neon(env.DATABASE_URL);

const raw = fs.readFileSync('profile_schema.sql', 'utf8');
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
const cols = await sql`SELECT column_name FROM information_schema.columns WHERE table_name IN ('users', 'user_files') AND column_name IN ('nickname', 'age', 'pets', 'city', 'theme', 'language', 'voice', 'profile_photo', 'data') ORDER BY column_name`;
console.log('profile columns present:', cols.map((c) => c.column_name).join(', '));
