import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const sql = neon(env.DATABASE_URL);
console.log(await sql`SELECT (SELECT count(*) FROM documents) AS docs, (SELECT count(*) FROM chunks) AS chunks, (SELECT count(*) FROM chunks WHERE embedding IS NOT NULL) AS embedded`);
console.log(await sql`SELECT d.category, count(*) AS n FROM chunks c JOIN documents d ON d.id=c.document_id GROUP BY d.category ORDER BY n DESC`);
