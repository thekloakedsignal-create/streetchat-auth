import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const sql = neon(env.DATABASE_URL);
for (const [label, f] of [['Medi-Cal SUD', '/tmp/qvec4.txt'], ['Project Kinship', '/tmp/qvec5.txt']]) {
  const qv = fs.readFileSync(f,'utf8');
  const r = await sql.query(`SELECT left(text,80) AS snip, category, round(similarity::numeric,3) AS sim FROM search_chunks($1::vector, 2)`, [qv]);
  console.log(label, '->', JSON.stringify(r));
}
