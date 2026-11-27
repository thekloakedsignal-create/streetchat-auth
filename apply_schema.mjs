import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const sql = neon(process.env.NEON_DATABASE_URL);
// schema.sql uses psql \set, strip it and split on semicolons at line ends
let text = fs.readFileSync('schema.sql','utf8').replace(/^\\set EMBED_DIM.*$/m,'').replace(/:EMBED_DIM/g,'1024');
const stmts = text.split(/;\s*\n/).map(s=>s.trim()).filter(s=>s && !s.startsWith('--'));
for (const s of stmts) {
  console.log('RUN:', s.slice(0,80).replace(/\n/g,' '));
  await sql.query(s, []);
  console.log('  ok');
}
console.log('SCHEMA DONE');
