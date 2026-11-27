// verify_rounds56.mjs — counts, per-category counts, DB size, and search tests.
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';

const env = {};
for (const line of fs.readFileSync('.env.local', 'utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0, i)] = line.slice(i + 1).replace(/^"|"$/g, '');
}
const sql = neon(env.DATABASE_URL);

async function embed(text) {
  const r = await fetch(`${env.NEON_AI_GATEWAY_BASE_URL}/v1/embeddings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.NEON_AI_GATEWAY_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'qwen3-embedding-0-6b', input: [text] }),
  });
  if (!r.ok) throw new Error(`gateway ${r.status}`);
  return (await r.json()).data[0].embedding;
}

console.log('== counts ==');
console.log(await sql`SELECT (SELECT count(*) FROM documents) AS docs, (SELECT count(*) FROM chunks) AS chunks, (SELECT count(*) FROM chunks WHERE embedding IS NOT NULL) AS embedded`);
console.log('== per-category (chunks) ==');
console.log(await sql`SELECT d.category, count(*) AS chunks FROM chunks c JOIN documents d ON d.id=c.document_id GROUP BY d.category ORDER BY chunks DESC`);
console.log('== per-category (documents) ==');
console.log(await sql`SELECT category, count(*) AS docs FROM documents GROUP BY category ORDER BY docs DESC`);
console.log('== sizes ==');
console.log(await sql`SELECT pg_size_pretty(pg_database_size(current_database())) AS db_size, pg_size_pretty(pg_total_relation_size('chunks')) AS chunks_table, pg_size_pretty(pg_total_relation_size('documents')) AS documents_table`);

for (const q of ['how do I enroll in coordinated entry Orange County', 'HMIS access points Orange County policies procedures']) {
  const vec = '[' + (await embed(q)).join(',') + ']';
  const rows = await sql.query(
    `SELECT title, category, round(similarity::numeric,3) AS sim, left(text,120) AS snippet FROM search_chunks($1::vector, 3)`,
    [vec]);
  console.log(`\n== search: "${q}" ==`);
  console.log(rows);
}
