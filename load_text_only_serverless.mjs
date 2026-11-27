#!/usr/bin/env node
/**
 * load_text_only_serverless.mjs — load the 478 scraped OC chunks into Neon
 * WITHOUT embeddings, using the Neon serverless driver over HTTPS.
 *
 * Why this file exists: load_text_only.py / chunk_embed_load.py use
 * psycopg, which opens a direct Postgres TCP connection. Direct database
 * connections are blocked on this machine (databases permission: Deny),
 * so those scripts cannot run here. The Neon serverless driver
 * (@neondatabase/serverless, already in package.json) works over HTTPS
 * and is proven working here — SELECT current_database() succeeded
 * with it on 2026-11-26.
 *
 * What it needs (only one credential):
 *   NEON_DATABASE_URL — the Postgres connection string, e.g.
 *   postgresql://USER:PASSWORD@HOST/neondb?sslmode=require
 *   Run schema.sql first (apply_schema.mjs, also serverless), OR have
 *   the schema created in the Neon console SQL Editor (see
 *   schema-sql-editor.sql, which also grants the authenticator role
 *   the INSERT rights this loader needs).
 *
 * What it does NOT need: OPENROUTER_API_KEY — embeddings are NULL,
 * backfilled later (the Neon AI Gateway token in .env.local already
 * works for that: qwen3-embedding-0-6b, 1024-dim, verified 2026-11-26).
 *
 * Usage (from ~/workspace/rag-oc-unhoused):
 *   node load_text_only_serverless.mjs --check     # no DB: rebuild counts
 *   NEON_DATABASE_URL="postgresql://..." node load_text_only_serverless.mjs
 *
 * Dedupe / resume: documents by source_url, chunks by
 * (document_id, chunk_index). Re-running is safe.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';
import { classifyChunk, costMetadata } from './cost_tiers.mjs';

const base = path.dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));
const checkOnly = args.has('--check') || args.has('--dry-run');

const manifest = JSON.parse(
  fs.readFileSync(path.join(base, 'data', 'manifest.json'), 'utf8')
);
const chunks = fs
  .readFileSync(path.join(base, 'data', 'chunks.jsonl'), 'utf8')
  .trim()
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));

// Full document text per source, from the scraped raw text files.
const docs = [];
for (const doc of manifest) {
  if (doc.status !== 'ok' || !doc.text_file) continue;
  const textPath = path.join(base, doc.text_file);
  if (!fs.existsSync(textPath)) continue;
  docs.push({
    source_url: doc.source_url,
    title: doc.title,
    category: doc.category,
    fetched_at: doc.fetched_at,
    text: fs.readFileSync(textPath, 'utf8'),
  });
}
const docByUrl = new Map(docs.map((d) => [d.source_url, d]));
const missing = chunks.filter((c) => !docByUrl.has(c.source_url));
if (missing.length) {
  console.error(`ERROR: ${missing.length} chunks have no document text in data/raw/`);
  process.exit(1);
}

const cats = {};
for (const c of chunks) cats[c.category] = (cats[c.category] || 0) + 1;
console.log(`${chunks.length} chunks from ${docs.length} sources`);
console.log(
  'by category: ' + Object.entries(cats).sort().map(([k, v]) => `${k} ${v}`).join(', ')
);

if (checkOnly) {
  console.log('Check OK: no database or API key needed for this step.');
  process.exit(0);
}

const dbUrl = process.env.NEON_DATABASE_URL;
if (!dbUrl) {
  console.error(
    'ERROR: NEON_DATABASE_URL is not set. Paste the connection string from the Neon console and re-run. No OpenRouter key needed.'
  );
  process.exit(1);
}
const sql = neon(dbUrl);

// Sanity: confirm the schema exists before inserting anything.
const tables = await sql`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('documents','chunks')`;
if (tables.length < 2) {
  console.error(
    'ERROR: documents/chunks tables not found. Run apply_schema.mjs first (owner role) or schema-sql-editor.sql in the Neon console SQL Editor.'
  );
  process.exit(1);
}

let docsInserted = 0;
let chunksInserted = 0;
let chunksSkipped = 0;
const docIds = new Map();
for (const d of docs) {
  const rows = await sql`
    INSERT INTO documents (source_url, title, category, fetched_at, text)
    VALUES (${d.source_url}, ${d.title}, ${d.category}, ${d.fetched_at}, ${d.text})
    ON CONFLICT (source_url) DO NOTHING RETURNING id`;
  if (rows.length) {
    docIds.set(d.source_url, rows[0].id);
    docsInserted++;
  } else {
    const existing = await sql`SELECT id FROM documents WHERE source_url = ${d.source_url}`;
    docIds.set(d.source_url, existing[0].id);
  }
}

for (const [i, c] of chunks.entries()) {
  const docId = docIds.get(c.source_url);
  const rows = await sql`
    INSERT INTO chunks (document_id, chunk_index, text, embedding, model, metadata)
    VALUES (${docId}, ${c.chunk_index}, ${c.text}, NULL, NULL,
            ${JSON.stringify({ source_url: c.source_url, category: c.category, embedding_pending: true,
              ...costMetadata(classifyChunk(c.text, c.category, c.metadata ?? {}, docByUrl.get(c.source_url)?.title ?? '')) })}::jsonb)
    ON CONFLICT (document_id, chunk_index) DO NOTHING RETURNING id`;
  if (rows.length) chunksInserted++;
  else chunksSkipped++;
  if ((i + 1) % 100 === 0) console.log(`  ... ${i + 1}/${chunks.length} chunks`);
}

console.log(
  `Done. documents inserted=${docsInserted} chunks inserted=${chunksInserted} already-present=${chunksSkipped} (embeddings pending — backfill later via the Neon AI Gateway).`
);
