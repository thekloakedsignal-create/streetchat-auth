// query_live.mjs — ask a question against the Neon RAG, with a live-web fallback.
//
// 1. Searches Neon first (search_chunks via the serverless HTTP driver, question
//    embedded with the Neon AI Gateway, qwen3-embedding-0-6b, 1024-dim).
// 2. Decides whether the DB answer is good enough. Live fallback is triggered when:
//      - top similarity < THRESHOLD (default 0.45), OR
//      - the best chunks are stale (fetched_at older than STALE_DAYS, default 90), OR
//      - the question is time-sensitive (hours, availability, waitlist, phone numbers,
//        "open now", "current", "today", new programs, deadlines).
// 3. Live check (best effort — see LIMITATIONS): re-fetches the top source pages
//    directly and compares them with the stored text, and tries a Brave web search.
//    The answer says plainly which parts came from the database and which from a
//    live check, and flags anything it could not verify.
//
// LIMITATIONS (verified 2026-11-26): no programmatic web-search API works from
// this machine right now — DuckDuckGo HTML returns a bot-check page, Brave
// returns 429, Mojeek 403, Bing returns degraded results. So the live leg is:
// (a) direct re-fetch of the top source URLs (works — plain HTTP fetches of
//     county/org pages succeed), and (b) a best-effort Brave search that is
//     reported as unavailable when it fails. If both fail, the answer lists the
//     live source URLs to check by hand instead of inventing fresh facts.
//
// Usage:
//   node query_live.mjs "how do I enroll in coordinated entry Orange County"
//   node query_live.mjs --top-k 8 --threshold 0.5 "is the Be Well sobering center open now"
//   node query_live.mjs --no-live "what is CES"
//   node query_live.mjs --json "question"   # machine-readable output
//
// Env: reads .env.local (DATABASE_URL, NEON_AI_GATEWAY_BASE_URL,
// NEON_AI_GATEWAY_TOKEN). Never prints secrets.
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';

const MODEL = 'qwen3-embedding-0-6b';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';
const TIME_SENSITIVE = /\b(hours|open now|open today|available|availability|waitlist|waiting list|phone|call|number|current|today|now|new program|deadline|apply now|status|is .* open|still open|closed)\b/i;

const args = process.argv.slice(2);
const question = args.find(a => !a.startsWith('--'));
const topK = Number((args.find(a => a.startsWith('--top-k=')) || '').split('=')[1] || 5);
const threshold = Number((args.find(a => a.startsWith('--threshold=')) || '').split('=')[1] || 0.45);
const staleDays = Number((args.find(a => a.startsWith('--stale-days=')) || '').split('=')[1] || 90);
const noLive = args.includes('--no-live');
const asJson = args.includes('--json');
if (!question) { console.error('Usage: node query_live.mjs [--top-k=N] [--threshold=0.45] [--stale-days=90] [--no-live] [--json] "question"'); process.exit(1); }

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
    body: JSON.stringify({ model: MODEL, input: [text] }),
  });
  if (!r.ok) throw new Error(`gateway ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).data[0].embedding;
}

function stripHtml(html) {
  return html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
}

async function liveFetch(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/pdf' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` };
    const ct = r.headers.get('content-type') || '';
    const buf = Buffer.from(await r.arrayBuffer());
    if (ct.includes('pdf') || buf.subarray(0, 4).toString() === '%PDF') return { ok: true, kind: 'pdf', note: 'PDF fetched live; text not extracted in this check' };
    return { ok: true, kind: 'html', text: stripHtml(buf.toString('utf8')) };
  } catch (e) { return { ok: false, reason: String(e).slice(0, 120) }; }
}

async function braveSearch(q) {
  try {
    const r = await fetch(`https://search.brave.com/search?q=${encodeURIComponent(q)}&source=web`, {
      headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    if (!r.ok) return { ok: false, reason: `Brave HTTP ${r.status}` };
    const html = await r.text();
    const links = [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map(m => m[1])
      .filter(u => !u.includes('brave.com') && !u.includes('search.brave'))
      .filter((u, i, a) => a.indexOf(u) === i).slice(0, 5);
    return links.length ? { ok: true, links } : { ok: false, reason: 'Brave returned no result links' };
  } catch (e) { return { ok: false, reason: String(e).slice(0, 120) }; }
}

// --- 1. Neon search ---------------------------------------------------------
const vec = '[' + (await embed(question)).join(',') + ']';
const rows = await sql.query(
  `SELECT chunk_id, document_id, source_url, title, category,
          chunk_index, text, similarity FROM search_chunks($1::vector, $2)`,
  [vec, topK]);
// search_chunks does not return fetched_at; pull it from documents.
const docIds = [...new Set(rows.map(r => r.document_id))];
const fetchedMap = {};
if (docIds.length) {
  const frows = await sql.query(
    `SELECT id, fetched_at FROM documents WHERE id = ANY($1::int[])`,
    [docIds]);
  for (const f of frows) fetchedMap[f.id] = f.fetched_at;
}
for (const r of rows) r.fetched_at = fetchedMap[r.document_id] || null;
const now = Date.now();
const enriched = rows.map(r => ({ ...r, age_days: r.fetched_at ? Math.round((now - new Date(r.fetched_at).getTime()) / 86400000) : null }));
const topSim = enriched.length ? Number(enriched[0].similarity) : 0;
const maxAge = enriched.length ? Math.max(...enriched.map(r => r.age_days ?? 0)) : null;
const timeSensitive = TIME_SENSITIVE.test(question);

// --- 2. Decide on live fallback ---------------------------------------------
const reasons = [];
if (!enriched.length) reasons.push('no database hits at all');
if (enriched.length && topSim < threshold) reasons.push(`top similarity ${topSim.toFixed(3)} < threshold ${threshold}`);
if (maxAge !== null && maxAge > staleDays) reasons.push(`best chunks are ${maxAge} days old (> ${staleDays} days)`);
if (timeSensitive) reasons.push('question is time-sensitive (hours/availability/waitlist/phone/current status)');
const needsLive = !noLive && reasons.length > 0;

// --- 3. Live check -----------------------------------------------------------
const live = { attempted: needsLive, reasons, source_checks: [], web_search: null };
if (needsLive) {
  const seen = new Set();
  for (const r of enriched.slice(0, 3)) {
    if (seen.has(r.source_url)) continue;
    seen.add(r.source_url);
    const fetched = await liveFetch(r.source_url);
    let chunkPresent = null, liveExcerpt = null;
    if (fetched.ok && fetched.kind === 'html' && fetched.text) {
      // Meaningful comparison: does the live page still contain the DB chunk's
      // text? (A raw hash comparison would always differ — the live fetch
      // includes site nav/alert boilerplate the scraper stripped.)
      const norm = s => s.replace(/\s+/g, ' ').trim();
      const probe = norm(r.text).slice(0, 150);
      chunkPresent = probe.length > 50 && norm(fetched.text).includes(probe);
      liveExcerpt = fetched.text.slice(0, 600);
    }
    live.source_checks.push({ url: r.source_url, title: r.title, fetched: fetched.ok, kind: fetched.kind || null, reason: fetched.reason || null, db_chunk_still_present_live: chunkPresent, live_excerpt: liveExcerpt });
  }
  live.web_search = await braveSearch(question);
}

const out = {
  question, threshold, stale_days: staleDays,
  db: { hits: enriched.length, top_similarity: topSim, max_chunk_age_days: maxAge, time_sensitive: timeSensitive, results: enriched.map(r => ({ similarity: Number(r.similarity), title: r.title, category: r.category, source_url: r.source_url, fetched_at: r.fetched_at, age_days: r.age_days, snippet: r.text.slice(0, 300) })) },
  live_fallback: live,
  verdict: needsLive
    ? 'LIVE CHECK NEEDED — database answer is not sufficient on its own (see reasons). Parts below marked [LIVE] come from a live fetch; parts marked [DB] come from the database snapshot.'
    : 'DATABASE SUFFICIENT — top hit is strong and fresh, and the question is not time-sensitive. Answer from the database; no live check needed.',
};

if (asJson) { console.log(JSON.stringify(out, null, 2)); process.exit(0); }

console.log(`\nQUESTION: ${question}\n`);
console.log(`DATABASE (snapshot, scraped 2026-11-25/26): ${enriched.length} hits, top similarity ${topSim.toFixed(3)}, oldest top chunk ${maxAge} days old.`);
for (const r of enriched) {
  console.log(`\n[DB] sim=${Number(r.similarity).toFixed(3)} | ${r.title} (${r.category}, fetched ${r.fetched_at ? String(r.fetched_at).slice(0, 10) : '?'}, ${r.age_days}d old)`);
  console.log(`     ${r.source_url}`);
  console.log(`     ${r.text.slice(0, 280).replace(/\s+/g, ' ')}`);
}
if (!needsLive) {
  console.log(`\nVERDICT: ${out.verdict}`);
} else {
  console.log(`\nLIVE CHECK TRIGGERED — reasons: ${reasons.join('; ')}`);
  for (const c of live.source_checks) {
    if (!c.fetched) { console.log(`\n[LIVE] ${c.url}\n     could NOT be re-fetched live (${c.reason}). Treat the DB copy as unverified — check this page by hand.`); continue; }
    if (c.kind === 'pdf') { console.log(`\n[LIVE] ${c.url}\n     fetched live (PDF). Text not re-extracted here; DB copy may be stale — open the PDF to confirm.`); continue; }
    console.log(`\n[LIVE] ${c.url}\n     re-fetched live; ${c.db_chunk_still_present_live === null ? 'could not compare text' : c.db_chunk_still_present_live ? 'the DB chunk text is STILL PRESENT on the live page — the snapshot matches what is live now' : 'the DB chunk text is NOT FOUND on the live page — the page may have changed; treat the DB copy as possibly stale'}.\n     live excerpt: ${c.live_excerpt}`);
  }
  if (live.web_search?.ok) console.log(`\n[LIVE] web search returned: ${live.web_search.links.join('\n     ')}`);
  else console.log(`\n[LIVE] web search unavailable (${live.web_search?.reason}). No fresh search results — the live source re-fetches above are the only live check.`);
  console.log(`\nVERDICT: ${out.verdict}`);
}
