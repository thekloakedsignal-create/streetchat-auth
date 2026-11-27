// Load a single source_url's chunks (used to recover after an interrupted load).
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
import { classifyChunk, costMetadata } from './cost_tiers.mjs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const GATEWAY = env.NEON_AI_GATEWAY_BASE_URL, TOKEN = env.NEON_AI_GATEWAY_TOKEN, MODEL = 'qwen3-embedding-0-6b';
const url = process.argv[2];
const chunks = fs.readFileSync('data/chunks.jsonl','utf8').trim().split('\n').map(l=>JSON.parse(l)).filter(c=>c.source_url===url);
const manifest = JSON.parse(fs.readFileSync('data/manifest.json','utf8'));
const doc = manifest.find(m=>(m.source_url||m.url)===url);
if (!doc) { console.log('NOT IN MANIFEST:', url); process.exit(1); }
const text = fs.readFileSync(doc.text_file,'utf8');
console.log(chunks.length, 'chunks for', url);
const r = await fetch(`${GATEWAY}/v1/embeddings`, { method:'POST', headers:{Authorization:`Bearer ${TOKEN}`,'Content-Type':'application/json'}, body: JSON.stringify({model:MODEL, input: chunks.map(c=>c.text)}) });
if (!r.ok) throw new Error(`gateway ${r.status}: ${(await r.text()).slice(0,200)}`);
const vecs = (await r.json()).data.map(x=>x.embedding);
const sql = neon(env.DATABASE_URL);
const ins = await sql.query(`INSERT INTO documents (source_url, title, category, fetched_at, text) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (source_url) DO NOTHING RETURNING id`, [url, doc.title, doc.category, doc.fetched_at, text]);
const docId = ins.length ? ins[0].id : (await sql.query('SELECT id FROM documents WHERE source_url=$1', [url]))[0].id;
for (let i=0;i<chunks.length;i++) {
  const c = chunks[i];
  const meta = { source_url: c.source_url, category: c.category };
  if (c.metadata) Object.assign(meta, c.metadata);
  // Cost tier + access flags, same classifier as the backfill (cost_tiers.mjs).
  Object.assign(meta, costMetadata(classifyChunk(c.text, c.category, meta, doc.title)));
  await sql.query(`INSERT INTO chunks (document_id, chunk_index, text, embedding, model, metadata) VALUES ($1,$2,$3,$4::vector,$5,$6) ON CONFLICT (document_id, chunk_index) DO NOTHING`,
    [docId, c.chunk_index, c.text, '['+vecs[i].join(',')+']', MODEL, JSON.stringify(meta)]);
}
console.log('LOADED', chunks.length, 'chunks, doc id', docId);
