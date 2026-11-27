import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const sql = neon(process.env.NEON_DATABASE_URL);
console.log('counts:', await sql`SELECT (SELECT count(*) FROM documents) AS docs, (SELECT count(*) FROM chunks) AS chunks, (SELECT count(*) FROM chunks WHERE embedding IS NOT NULL) AS embedded`);
const qv = fs.readFileSync('/tmp/qvec2.txt','utf8');
console.log('search:', await sql.query(`SELECT left(text,90) AS snippet, category, round(similarity::numeric,3) AS sim FROM search_chunks($1::vector, 3)`, [qv]));
