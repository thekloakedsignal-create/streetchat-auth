// Verification for the complaints RAG load (2026-11-26). Reads credentials from .env.local, never prints them.
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
const env = loadEnv();
const sql = neon(env.DATABASE_URL);

const docs = await sql`select count(*)::int as n from documents`;
const chunks = await sql`select count(*)::int as n from chunks`;
const emb = await sql`select count(*)::int as n from chunks where embedding is not null`;
const comp = await sql`select count(distinct d.id)::int as docs, count(c.id)::int as chunks from documents d left join chunks c on c.document_id = d.id where d.category = 'complaints'`;
const compDocs = await sql`select d.title, count(c.id)::int as chunks from documents d left join chunks c on c.document_id = d.id where d.category = 'complaints' group by d.title order by chunks desc`;
console.log('TOTAL docs=' + docs[0].n + ' chunks=' + chunks[0].n + ' embedded=' + emb[0].n);
console.log('COMPLAINTS docs=' + comp[0].docs + ' chunks=' + comp[0].chunks);
for (const r of compDocs) console.log('  ' + r.chunks + '  ' + r.title.slice(0, 80));

// Search test: embed the query via the AI Gateway, then search_chunks
const q = 'how do I file a complaint about my CalFresh case in Orange County';
const r = await fetch(`${env.NEON_AI_GATEWAY_BASE_URL}/v1/embeddings`, {
  method: 'POST',
  headers: { 'Authorization': `Bearer ${env.NEON_AI_GATEWAY_TOKEN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'qwen3-embedding-0-6b', input: [q] }),
});
const j = await r.json();
const qv = '[' + j.data[0].embedding.join(',') + ']';
const hits = await sql.query(`SELECT d.title, d.category, round(similarity::numeric,3) AS sim, left(c.text,110) AS snip FROM search_chunks($1::vector, 5) s JOIN chunks c ON c.id = s.chunk_id JOIN documents d ON d.id = c.document_id`, [qv]);
console.log('\nSEARCH: "' + q + '"');
for (const h of hits) console.log('  sim=' + h.sim + ' [' + h.category + '] ' + h.title.slice(0, 70) + '\n    ' + h.snip.replace(/\s+/g, ' '));

// Phone-number spot-checks in loaded complaints chunks
const phones = ['714-834-5548','1-888-587-8088','1-800-952-5253','714-589-2360','1-800-772-1213','1-800-669-9777','714-569-0823','308-3074','1-888-452-8609','714-765-1900','714-738-6715','1-888-466-2219'];
console.log('\nPHONE SPOT-CHECKS (chunks in complaints category containing the number):');
for (const p of phones) {
  const n = await sql`select count(*)::int as n from chunks c join documents d on d.id = c.document_id where d.category = 'complaints' and c.text ilike ${'%' + p + '%'}`;
  console.log('  ' + p + ': ' + n[0].n + ' chunk(s)');
}
