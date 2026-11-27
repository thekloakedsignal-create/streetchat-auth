import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const sql = neon(env.DATABASE_URL);
console.log('orangewood docs:', await sql`SELECT id, title FROM documents WHERE source_url='https://orangewoodfoundation.org/'`);
console.log('orangewood chunks:', await sql`SELECT chunk_index, left(text,80) AS t FROM chunks WHERE document_id IN (SELECT id FROM documents WHERE source_url='https://orangewoodfoundation.org/') ORDER BY chunk_index`);
console.log('counts:', await sql`SELECT (SELECT count(*) FROM documents) AS docs, (SELECT count(*) FROM chunks) AS chunks, (SELECT count(*) FROM chunks WHERE embedding IS NOT NULL) AS embedded`);
console.log('size:', await sql`SELECT pg_size_pretty(pg_database_size(current_database())) AS size`);
