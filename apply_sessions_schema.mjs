// Apply sessions_schema.sql + webhook_schema.sql to Neon via the serverless
// driver (HTTPS, no TCP). Reads DATABASE_URL from .env.local.
// Never prints credentials.
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
import { loadEnv } from './env.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);

for (const file of ['sessions_schema.sql', 'webhook_schema.sql', 'sms_schema.sql']) {
  const raw = fs.readFileSync(file, 'utf8');
  // Strip full-line comments first (the naive splitter must not see them),
  // then split on semicolons. These schemas have no dollar-quoted bodies.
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
    console.log(`OK [${file}]:`, stmt.split('\n')[0].slice(0, 70));
  }
}

const tables = await sql`
  SELECT table_name FROM information_schema.tables
  WHERE table_schema = 'public' AND table_name IN ('sessions', 'webhook_deliveries')
  ORDER BY table_name`;
console.log('tables present:', tables.map((t) => t.table_name).join(', '));
