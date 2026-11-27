// load_gateway.mjs — embed chunks via Neon AI Gateway, load into Neon via HTTP driver.
// No OpenRouter key needed. No direct Postgres TCP needed (uses @neondatabase/serverless over HTTPS).
// Env: NEON_DATABASE_URL, NEON_AI_GATEWAY_BASE_URL, NEON_AI_GATEWAY_TOKEN
// Model: qwen3-embedding-0-6b, 1024-dim — must match schema.sql EMBED_DIM=1024.
// Usage: node load_gateway.mjs [--check] [--limit N]
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
import { classifyChunk, costMetadata } from './cost_tiers.mjs';

const GATEWAY = process.env.NEON_AI_GATEWAY_BASE_URL;
const TOKEN = process.env.NEON_AI_GATEWAY_TOKEN;
const MODEL = 'qwen3-embedding-0-6b';
const BATCH = 20;

async function embedBatch(texts) {
  const r = await fetch(`${GATEWAY}/v1/embeddings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input: texts }),
  });
  if (!r.ok) throw new Error(`gateway ${r.status}: ${await r.text().then(t=>t.slice(0,300))}`);
  const d = await r.json();
  return d.data.map(x => x.embedding);
}

const chunks = fs.readFileSync('data_harm_reduction/chunks.jsonl','utf8').trim().split('\n').map(l=>JSON.parse(l));
const manifest = JSON.parse(fs.readFileSync('data_harm_reduction/manifest.json','utf8'));
const docs = new Map();
for (const m of manifest) {
  if (m.status !== 'ok' || !m.text_file) continue;
  const text = fs.readFileSync(m.text_file,'utf8');
  docs.set(m.source_url || m.url, { title: m.title, category: m.category, fetched_at: m.fetched_at, text });
}
console.log(`${chunks.length} chunks, ${docs.size} documents`);
if (process.argv.includes('--check')) { console.log('Check OK'); process.exit(0); }

const sql = neon(process.env.NEON_DATABASE_URL);
const limit = Number((process.argv.find(a=>a.startsWith('--limit='))||'').split('=')[1] || chunks.length);
let embedded = 0, skipped = 0;
for (let start = 0; start < Math.min(limit, chunks.length); start += BATCH) {
  const batch = chunks.slice(start, start+BATCH);
  // skip already-loaded
  const todo = [];
  for (const c of batch) {
    const rows = await sql.query(
      'SELECT 1 FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.source_url=$1 AND c.chunk_index=$2',
      [c.source_url, c.chunk_index]);
    if (rows.length === 0) todo.push(c); else skipped++;
  }
  if (!todo.length) continue;
  const vecs = await embedBatch(todo.map(c=>c.text));
  if (vecs[0].length !== 1024) throw new Error(`dim ${vecs[0].length} != 1024`);
  for (let i=0; i<todo.length; i++) {
    const c = todo[i], vec = vecs[i], doc = docs.get(c.source_url) || { title: c.title, category: c.category, fetched_at: c.fetched_at, text: '' };
    const vecStr = '[' + vec.join(',') + ']';
    const ins = await sql.query(
      `INSERT INTO documents (source_url, title, category, fetched_at, text) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (source_url) DO NOTHING RETURNING id`,
      [c.source_url, doc.title, doc.category, doc.fetched_at, doc.text]);
    let docId;
    if (ins.length) docId = ins[0].id;
    else docId = (await sql.query('SELECT id FROM documents WHERE source_url=$1', [c.source_url]))[0].id;
    const meta = { source_url: c.source_url, category: c.category };
    // carry through per-chunk metadata from chunks.jsonl when present
    // (e.g. private_pay flag for private-pay treatment centers)
    if (c.metadata && typeof c.metadata === 'object') Object.assign(meta, c.metadata);
    // Cost tier + access flags, same classifier as the backfill
    // (cost_tiers.mjs) — every new chunk gets tagged at load time.
    Object.assign(meta, costMetadata(classifyChunk(c.text, c.category, meta, doc.title)));
    await sql.query(
      `INSERT INTO chunks (document_id, chunk_index, text, embedding, model, metadata)
       VALUES ($1,$2,$3,$4::vector,$5,$6) ON CONFLICT (document_id, chunk_index) DO NOTHING`,
      [docId, c.chunk_index, c.text, vecStr, MODEL, JSON.stringify(meta)]);
    embedded++;
  }
  console.log(`embedded ${embedded} (skipped ${skipped})`);
  await new Promise(r=>setTimeout(r,500));
}
console.log(`DONE embedded=${embedded} skipped=${skipped} model=${MODEL}`);
