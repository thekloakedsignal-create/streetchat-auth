import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const sql = neon(env.DATABASE_URL);
console.log(await sql`SELECT d.title, count(*) AS chunks FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.source_url ILIKE '%SUD%' OR d.title ILIKE '%Continuum of Care%' OR d.title ILIKE '%DMC-ODS%' OR d.title ILIKE '%Drug Medi-Cal%' GROUP BY d.title`);
console.log('800-723-8641 chunks:', await sql`SELECT count(*) FROM chunks WHERE text LIKE '%723-8641%'`);
