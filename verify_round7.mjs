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
console.log('deleted-source check:', await sql`SELECT count(*) AS c FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.source_url IN ('https://USVets.org/locations/los-angeles/')`);
console.log('private_pay chunks:', await sql`SELECT count(*) AS c FROM chunks WHERE metadata->>'private_pay' = 'true'`);
console.log('private_pay docs:', await sql`SELECT d.title FROM documents d WHERE EXISTS (SELECT 1 FROM chunks c WHERE c.document_id=d.id AND c.metadata->>'private_pay'='true')`);
// orphans: file chunk set vs Neon
const fileChunks = new Map();
for (const line of fs.readFileSync('data/chunks.jsonl','utf8').trim().split('\n')) {
  const c = JSON.parse(line);
  if (!fileChunks.has(c.source_url)) fileChunks.set(c.source_url, new Set());
  fileChunks.get(c.source_url).add(c.chunk_index);
}
const neonRows = await sql`SELECT d.source_url, c.chunk_index FROM chunks c JOIN documents d ON d.id=c.document_id`;
let orphans = [];
for (const r of neonRows) {
  const set = fileChunks.get(r.source_url);
  if (!set || !set.has(r.chunk_index)) orphans.push([r.source_url, r.chunk_index]);
}
console.log('orphan chunks in Neon not in file:', orphans.length);
const byUrl = {};
for (const [u, i] of orphans) byUrl[u] = (byUrl[u]||0)+1;
console.log(JSON.stringify(byUrl, null, 1));
