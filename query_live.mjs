// query_live.mjs — ask a question against the Neon RAG, with the live-web leg.
//
// 1. Searches Neon (retrieveRag: question embedded with the Neon AI Gateway,
//    qwen3-embedding-0-6b, 1024-dim; street-context defaults apply).
// 2. The live leg ALWAYS runs alongside it (retrieveRagWithLive — RAG +
//    Tavily in parallel), unless --no-live. Tavily needs TAVILY_API_KEY;
//    without it the live leg falls back to re-fetching the top source URLs
//    live and says so plainly. Nothing here invents search results.
// 3. Every part is labeled [DB] vs [LIVE], and the verdict says which leg
//    produced what — including what could not be searched.
//
// Usage:
//   node query_live.mjs "how do I enroll in coordinated entry Orange County"
//   node query_live.mjs --top-k 8 "is the Be Well sobering center open now"
//   node query_live.mjs --no-live "what is CES"
//   node query_live.mjs --json "question"   # machine-readable output
//
// Env: reads .env.local (DATABASE_URL, NEON_AI_GATEWAY_BASE_URL,
// NEON_AI_GATEWAY_TOKEN, TAVILY_API_KEY). Never prints secrets.
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { retrieveRagWithLive } from './live.mjs';

const args = process.argv.slice(2);
let question = null;
let topK = 5;
let threshold = 0.45;
let noLive = false;
let asJson = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--no-live') noLive = true;
  else if (a === '--json') asJson = true;
  else if (a === '--top-k') topK = Number(args[++i] ?? 5);
  else if (a.startsWith('--top-k=')) topK = Number(a.split('=')[1]);
  else if (a === '--threshold') threshold = Number(args[++i] ?? 0.45);
  else if (a.startsWith('--threshold=')) threshold = Number(a.split('=')[1]);
  else if (!a.startsWith('--') && question === null) question = a;
  else if (!a.startsWith('--')) question += ` ${a}`; // multi-word question without quotes
}
if (!question) {
  console.error('Usage: node query_live.mjs [--top-k N] [--threshold 0.45] [--no-live] [--json] "question"');
  process.exit(1);
}

const env = loadEnv();
const result = await retrieveRagWithLive({
  query: question,
  topK,
  threshold,
  live: !noLive,
  env,
});

// Chunk ages (for the freshness note): retrieveRag does not return
// fetched_at, so pull it from documents for the returned chunk docs.
const sql = neon(env.DATABASE_URL);
const docIds = [...new Set(result.chunks.map((c) => c.documentId))];
const fetchedMap = {};
if (docIds.length) {
  const frows = await sql.query('SELECT id, fetched_at FROM documents WHERE id = ANY($1::int[])', [docIds]);
  for (const f of frows) fetchedMap[f.id] = f.fetched_at;
}
const now = Date.now();
const enriched = result.chunks.map((c) => ({
  ...c,
  fetchedAt: fetchedMap[c.documentId] || null,
  ageDays: fetchedMap[c.documentId] ? Math.round((now - new Date(fetchedMap[c.documentId]).getTime()) / 86400000) : null,
}));
const topSim = result.topSimilarity;
const maxAge = enriched.length ? Math.max(...enriched.map((r) => r.ageDays ?? 0)) : null;
const live = result.live;

const out = {
  question,
  threshold,
  db: {
    hits: enriched.length,
    top_similarity: topSim,
    max_chunk_age_days: maxAge,
    sufficient: result.sufficient,
    confidence: result.confidence,
    results: enriched.map((r) => ({
      similarity: Number(r.similarity),
      title: r.title,
      category: r.category,
      source_url: r.sourceUrl,
      fetched_at: r.fetchedAt,
      age_days: r.ageDays,
      snippet: r.text.slice(0, 300),
    })),
  },
  live: {
    ran: !noLive,
    source: live.source,
    searched: live.searched,
    results: live.results,
    source_checks: live.sourceChecks,
    note: live.note,
  },
  verdict: noLive
    ? 'DATABASE ONLY (--no-live) — the live leg was disabled for this call. Answer from the database snapshot.'
    : live.source === 'tavily'
      ? 'LIVE LEG RAN (Tavily) — RAG + live web search ran in parallel. Parts marked [LIVE] come from a Tavily search just now; parts marked [DB] come from the database snapshot.'
      : 'LIVE LEG FELL BACK (re-fetch) — Tavily was unavailable, so the top source URLs were re-fetched live instead. Parts marked [LIVE] come from those re-fetches; anything not re-fetched could not be searched.',
};

if (asJson) {
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

console.log(`\nQUESTION: ${question}\n`);
console.log(`DATABASE (snapshot, scraped 2026-11-25/26): ${enriched.length} hits, top similarity ${topSim.toFixed(3)}, oldest top chunk ${maxAge} days old, confidence=${result.confidence}.`);
for (const r of enriched) {
  console.log(`\n[DB] sim=${Number(r.similarity).toFixed(3)} | ${r.title} (${r.category}, fetched ${r.fetchedAt ? String(r.fetchedAt).slice(0, 10) : '?'}, ${r.ageDays}d old)`);
  console.log(`     ${r.sourceUrl}`);
  console.log(`     ${r.text.slice(0, 280).replace(/\s+/g, ' ')}`);
}
if (noLive) {
  console.log(`\nVERDICT: ${out.verdict}`);
} else if (live.source === 'tavily') {
  console.log(`\n[LIVE] Tavily web search (${live.results.length} result(s)) — ${live.note}`);
  for (const res of live.results) {
    console.log(`\n[LIVE] ${res.title}\n     ${res.url}\n     ${String(res.content ?? '').slice(0, 280).replace(/\s+/g, ' ')}`);
  }
  console.log(`\nVERDICT: ${out.verdict}`);
} else {
  console.log(`\n[LIVE] Tavily unavailable — ${live.note}`);
  for (const c of live.sourceChecks) {
    if (!c.fetched) {
      console.log(`\n[LIVE] ${c.url}\n     could NOT be re-fetched live (${c.reason}). Treat the DB copy as unverified — check this page by hand.`);
      continue;
    }
    if (c.kind === 'pdf') {
      console.log(`\n[LIVE] ${c.url}\n     fetched live (PDF). Text not re-extracted here; DB copy may be stale — open the PDF to confirm.`);
      continue;
    }
    console.log(
      `\n[LIVE] ${c.url}\n     re-fetched live; ${
        c.dbChunkStillPresent === null
          ? 'could not compare text'
          : c.dbChunkStillPresent
            ? `the DB chunk text is STILL PRESENT on the live page (${c.probesMatched ?? '?'} stored sentences found live) — the snapshot matches what is live now`
            : 'the DB chunk text is NOT FOUND on the live page — the page may have changed; treat the DB copy as possibly stale'
      }.\n     live excerpt: ${c.liveExcerpt}`,
    );
  }
  console.log(`\nVERDICT: ${out.verdict}`);
}
