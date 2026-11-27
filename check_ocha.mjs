import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const sql = neon(env.DATABASE_URL);
console.log('docs for OCHA referral URL:', await sql`SELECT id, title, left(text,60) AS t FROM documents WHERE source_url LIKE '%Referral%Listings%8-14-26%'`);
console.log('chunk counts per doc:', await sql`SELECT document_id, count(*) AS c, min(chunk_index) AS mn, max(chunk_index) AS mx FROM chunks WHERE document_id IN (SELECT id FROM documents WHERE source_url LIKE '%Referral%Listings%8-14-26%') GROUP BY document_id`);
const fileIdx = new Set();
for (const line of fs.readFileSync('data/chunks.jsonl','utf8').trim().split('\n')) {
  const c = JSON.parse(line);
  if (c.source_url.includes('Referral%20Listings%208-14-26')) fileIdx.add(c.chunk_index);
}
console.log('file chunk indices for that URL:', [...fileIdx].sort((a,b)=>a-b).length, 'min', Math.min(...fileIdx), 'max', Math.max(...fileIdx));
