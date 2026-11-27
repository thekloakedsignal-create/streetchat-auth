// refresh_housing_listings.mjs — weekly refresh of the OCHA Referral List in Neon.
//
// The Orange County Housing Authority publishes a "Referral List" of rental
// units for Housing Choice Voucher clients, normally updated every Friday at
// 10AM, as a dated PDF:
//   https://www.ochousing.org/sites/ocha/files/YYYY-MM/Referral%20Listings%20M-D-YY.pdf
// (redirects to housingauthority.oc.gov; both hosts are tried).
// There is no stable landing page linking the current edition, so discovery
// probes the last 6 Fridays' dated URLs (both "Listings"/"listings" casings).
//
// Update detection: SHA-256 of the extracted text is compared with
// data/housing_listings_state.json. If unchanged -> no-op (no re-embed, no
// re-load). If changed -> the old referral-list document(s) are DELETED from
// Neon (documents + chunks) and the new edition is chunked, embedded via the
// Neon AI Gateway (qwen3-embedding-0-6b, 1024-dim) and inserted. Deleting
// first is required because the loader dedupes on (source_url, chunk_index):
// a new edition at a new dated URL would otherwise pile up alongside stale
// editions, and the same-URL case would never reload.
//
// Usage:
//   node refresh_housing_listings.mjs            # check + refresh if changed
//   node refresh_housing_listings.mjs --check    # discover only, no writes
//   node refresh_housing_listings.mjs --force    # reload even if unchanged
//   node refresh_housing_listings.mjs --weeks=16 # look back more Fridays (default 6)
//
// Env: reads .env.local (DATABASE_URL, NEON_AI_GATEWAY_BASE_URL,
// NEON_AI_GATEWAY_TOKEN). Never prints secrets.
// Run weekly (e.g. Fridays after 10AM PT). Do NOT create the cron here;
// the main agent schedules it.
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
import { classifyChunk, costMetadata } from './cost_tiers.mjs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const MODEL = 'qwen3-embedding-0-6b';
const STATE_FILE = 'data/housing_listings_state.json';
const HOSTS = ['https://www.ochousing.org', 'https://housingauthority.oc.gov'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';

const env = {};
for (const line of fs.readFileSync('.env.local', 'utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0, i)] = line.slice(i + 1).replace(/^"|"$/g, '');
}
const GATEWAY = env.NEON_AI_GATEWAY_BASE_URL;
const TOKEN = env.NEON_AI_GATEWAY_TOKEN;

// --- discovery: most recent Fridays, dated PDF filenames -------------------
function recentFridays(n) {
  const out = [];
  const d = new Date();
  for (let i = 0; i < n * 7 + 7; i++) {
    const t = new Date(d);
    t.setDate(d.getDate() - i);
    if (t.getDay() === 5) out.push(t);
    if (out.length === n) break;
  }
  return out;
}

async function probe(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    const ct = r.headers.get('content-type') || '';
    if (!r.ok || !ct.includes('pdf')) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.subarray(0, 4).toString() !== '%PDF') return null;
    return buf;
  } catch { return null; }
}

async function discoverCurrent(weeks = 6) {
  for (const fri of recentFridays(weeks)) {
    const yyyy = fri.getFullYear();
    const yy = String(yyyy).slice(2);
    const mm = String(fri.getMonth() + 1).padStart(2, '0');
    const m = fri.getMonth() + 1;
    const day = fri.getDate();
    // Observed filename styles: "Referral Listings 6-19-26.pdf", "Referral listings 3-6-26.pdf",
    // "Referral Listings 1-09-26.pdf" (zero-padded day). Try both casings and both paddings.
    const names = [
      `Referral%20Listings%20${m}-${day}-${yy}.pdf`,
      `Referral%20listings%20${m}-${day}-${yy}.pdf`,
      `Referral%20Listings%20${m}-${String(day).padStart(2, '0')}-${yy}.pdf`,
      `Referral%20listings%20${m}-${String(day).padStart(2, '0')}-${yy}.pdf`,
    ];
    for (const host of HOSTS) {
      for (const name of names) {
        const url = `${host}/sites/ocha/files/${yyyy}-${mm}/${name}`;
        const buf = await probe(url);
        if (buf) return { url, buf, friday: fri.toISOString().slice(0, 10) };
      }
    }
  }
  return null;
}

// --- text extraction + chunking (mirrors chunk_embed_load.py: ~900 chars, 150 overlap) ---
function extractText(pdfBuf) {
  const tmp = '/tmp/referral_current.pdf';
  fs.writeFileSync(tmp, pdfBuf);
  return execFileSync('pdftotext', ['-layout', tmp, '-'], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
}

function chunkText(text, size = 900, overlap = 150) {
  const chunks = [];
  let start = 0;
  const clean = text.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  while (start < clean.length) {
    let end = Math.min(start + size, clean.length);
    if (end < clean.length) {
      const nl = clean.lastIndexOf('\n', end);
      if (nl > start + size * 0.5) end = nl;
    }
    const piece = clean.slice(start, end).trim();
    if (piece.length > 100) chunks.push(piece);
    if (end >= clean.length) break;
    start = end - overlap;
  }
  return chunks;
}

async function embedBatch(texts) {
  const r = await fetch(`${GATEWAY}/v1/embeddings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input: texts }),
  });
  if (!r.ok) throw new Error(`gateway ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const d = await r.json();
  return d.data.map(x => x.embedding);
}

const checkOnly = process.argv.includes('--check');
const force = process.argv.includes('--force');
const weeks = Number((process.argv.find(a => a.startsWith('--weeks=')) || '').split('=')[1] || 6);

const found = await discoverCurrent(weeks);
if (!found) {
  console.log('NO-EDITION-FOUND: no OCHA Referral List PDF found for the last 6 Fridays on either host. The list may have moved or paused; check https://www.ochousing.org/ manually. No changes made.');
  process.exit(0);
}
console.log(`discovered edition: ${found.url} (Friday ${found.friday})`);
const text = extractText(found.buf);
const hash = crypto.createHash('sha256').update(text).digest('hex');
console.log(`extracted chars=${text.length} sha256=${hash.slice(0, 16)}...`);

let state = {};
if (fs.existsSync(STATE_FILE)) state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));

if (!force && state.sha256 === hash) {
  state.last_checked = new Date().toISOString();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  console.log(`UNCHANGED: same edition as ${state.last_updated || 'previous run'} (${state.chunks || '?'} chunks). No Neon writes.`);
  process.exit(0);
}
if (checkOnly) {
  console.log(`CHANGED (check-only): edition differs from stored state (${state.sha256 ? state.sha256.slice(0, 16) : 'none'}). Re-run without --check to apply.`);
  process.exit(0);
}

// --- apply: delete old referral-list docs, insert the new edition ---------
const sql = neon(env.DATABASE_URL);
const oldDocs = await sql.query(
  `SELECT id, source_url FROM documents WHERE source_url LIKE '%Referral%Listings%' AND (source_url LIKE '%ochousing.org%' OR source_url LIKE '%housingauthority.oc.gov%')`);
console.log(`old referral-list documents in Neon: ${oldDocs.length}`);
for (const d of oldDocs) {
  await sql.query('DELETE FROM chunks WHERE document_id=$1', [d.id]);
  await sql.query('DELETE FROM documents WHERE id=$1', [d.id]);
  console.log(`  deleted: ${d.source_url}`);
}

const chunks = chunkText(text);
console.log(`chunked into ${chunks.length} chunks`);
const title = `OCHA Referral List — Orange County Housing Authority (edition ${found.friday})`;
const ins = await sql.query(
  `INSERT INTO documents (source_url, title, category, fetched_at, text) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
  [found.url, title, 'housing-listings', new Date().toISOString(), text]);
const docId = ins[0].id;

let embedded = 0;
for (let start = 0; start < chunks.length; start += 20) {
  const batch = chunks.slice(start, start + 20);
  const vecs = await embedBatch(batch);
  if (vecs[0].length !== 1024) throw new Error(`dim ${vecs[0].length} != 1024`);
  for (let i = 0; i < batch.length; i++) {
    const vecStr = '[' + vecs[i].join(',') + ']';
    await sql.query(
      `INSERT INTO chunks (document_id, chunk_index, text, embedding, model, metadata) VALUES ($1,$2,$3,$4::vector,$5,$6)`,
      [docId, start + i, batch[i], vecStr, MODEL, JSON.stringify({ source_url: found.url, category: 'housing-listings',
        ...costMetadata(classifyChunk(batch[i], 'housing-listings', {}, title)) })]);
    embedded++;
  }
  console.log(`embedded ${embedded}/${chunks.length}`);
}
state = { last_edition_url: found.url, last_edition_friday: found.friday, sha256: hash, chars: text.length, chunks: chunks.length, last_updated: new Date().toISOString(), last_checked: new Date().toISOString() };
fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
console.log(`DONE: referral list refreshed to edition ${found.friday}: ${embedded} chunks, doc id ${docId}. State saved to ${STATE_FILE}.`);
