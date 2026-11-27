import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const sql = neon(env.DATABASE_URL);
console.log('counts:', await sql`SELECT (SELECT count(*) FROM documents) AS docs, (SELECT count(*) FROM chunks) AS chunks, (SELECT count(*) FROM chunks WHERE embedding IS NOT NULL) AS embedded`);
console.log('size:', await sql`SELECT pg_size_pretty(pg_database_size(current_database())) AS size`);
console.log('per-category:', await sql`SELECT d.category, count(*) AS chunks FROM chunks c JOIN documents d ON d.id=c.document_id GROUP BY d.category ORDER BY chunks DESC`);
console.log('usvets chunks:', await sql`SELECT count(*) AS c FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.source_url='https://USVets.org/locations/los-angeles/'`);
console.log('private_pay chunks:', await sql`SELECT count(*) AS c FROM chunks WHERE metadata->>'private_pay'='true'`);
console.log('orangewood phone in Neon:', await sql`SELECT count(*) AS c FROM chunks WHERE text LIKE '%(714) 619-0200%'`);
console.log('sud 800 line in Neon:', await sql`SELECT count(*) AS c FROM chunks WHERE text LIKE '%800) 723-8641%'`);
console.log('sud oc links in Neon:', await sql`SELECT count(*) AS c FROM chunks WHERE text LIKE '%855) 625-4657%' OR text LIKE '%855-625-4657%'`);
console.log('caloptima bh line in Neon:', await sql`SELECT count(*) AS c FROM chunks WHERE text LIKE '%855-877-3885%'`);
console.log('kinship phone in Neon:', await sql`SELECT count(*) AS c FROM chunks WHERE text LIKE '%(714) 941-8009%'`);
console.log('ocha referral docs:', await sql`SELECT count(*) AS c FROM documents WHERE source_url LIKE '%Referral%Listings%'`);
// orphan check vs file
const fileChunks = new Map();
for (const line of fs.readFileSync('data/chunks.jsonl','utf8').trim().split('\n')) {
  const c = JSON.parse(line);
  if (!fileChunks.has(c.source_url)) fileChunks.set(c.source_url, new Set());
  fileChunks.get(c.source_url).add(c.chunk_index);
}
const neonRows = await sql`SELECT d.source_url, c.chunk_index FROM chunks c JOIN documents d ON d.id=c.document_id`;
let orphans = 0; const byUrl = {};
for (const r of neonRows) {
  const set = fileChunks.get(r.source_url);
  if (!set || !set.has(r.chunk_index)) { orphans++; byUrl[r.source_url]=(byUrl[r.source_url]||0)+1; }
}
console.log('orphan chunks in Neon not in file:', orphans, JSON.stringify(byUrl));
