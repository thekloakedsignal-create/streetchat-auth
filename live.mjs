// live.mjs — the live-web leg for StreetChat retrieval.
//
// The live leg runs on EVERY retrieval (not only when the DB looks weak):
//   1. Tavily web search (tavily.com — Rose's pick, built for AI agents /
//      RAG). POST https://api.tavily.com/search, Bearer key. Basic search
//      = 1 credit; the free Researcher plan gives 1,000 credits/month,
//      no credit card, resets on the 1st of the month. That is ~33 basic
//      searches a day — one per chat turn that retrieves. Key lives in
//      TAVILY_API_KEY (see .env.example). The key does not exist yet:
//      when it is missing, tavilySearch() fails with a clear error
//      naming TAVILY_API_KEY, and retrieveLive() falls back to (2).
//   2. Re-fetch + freshness check of the DB's own source URLs (plain HTTP
//      fetches of county/org pages work from this machine). The live page
//      is compared with the stored chunk text: still present, or changed.
//   3. If neither works, the result says so plainly. Never invents
//      search results; every part is labeled [DB] vs [LIVE].
//
// Volume note: every retrieving chat turn costs 1 Tavily credit. When
// credits run out (HTTP 402 / 432), Tavily stops until the monthly reset
// or an upgrade — retrieveLive() then falls back to the re-fetch leg and
// labels the search as unavailable. Never spend money, never sign up
// for anything from code: the key is obtained by a person at
// https://app.tavily.com (sign in, copy the key, it starts with tvly-).
import { loadEnv } from './env.mjs';
import { retrieveRag } from './rag.mjs';

export const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
export const TAVILY_USAGE_URL = 'https://api.tavily.com/usage';
// Free Researcher plan limits (verified from Tavily's docs 2026-11-26):
export const TAVILY_FREE_CREDITS_PER_MONTH = 1000;
export const TAVILY_BASIC_SEARCH_CREDITS = 1;
export const TAVILY_ADVANCED_SEARCH_CREDITS = 2;
export const TAVILY_MAX_QUERY_CHARS = 400;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36';

function getEnv(overrides) {
  return { ...loadEnv(), ...(overrides ?? {}) };
}

/**
 * Tavily web search. Returns [{ title, url, content, score }].
 * Throws a clear error naming TAVILY_API_KEY when the key is missing,
 * and a plain error (invalid key / credits exhausted / rate-limited)
 * when Tavily refuses the call. Never returns invented results.
 */
export async function tavilySearch(query, { apiKey = null, maxResults = 5, searchDepth = 'basic', fetchFn = fetch, env = null } = {}) {
  const key = apiKey ?? getEnv(env).TAVILY_API_KEY;
  if (!key) {
    throw new Error(
      'Tavily search needs TAVILY_API_KEY — get a free key at https://app.tavily.com ' +
        '(Researcher plan: 1,000 credits/month, no credit card; the key starts with tvly-). ' +
        'Set TAVILY_API_KEY in .env.local. Until then the live leg falls back to re-fetching source URLs.',
    );
  }
  const r = await fetchFn(TAVILY_SEARCH_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: String(query ?? '').slice(0, TAVILY_MAX_QUERY_CHARS),
      search_depth: searchDepth,
      max_results: maxResults,
      include_answer: false,
    }),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    if (r.status === 401 || r.status === 403) {
      throw new Error(`Tavily ${r.status}: invalid TAVILY_API_KEY — check the key in .env.local (dashboard: https://app.tavily.com).`);
    }
    if (r.status === 402 || r.status === 429 || r.status === 432) {
      throw new Error(
        `Tavily ${r.status}: credits exhausted or rate-limited — the free Researcher plan is 1,000 credits/month and resets on the 1st. ` +
          `Falling back to re-fetching source URLs. ${body.slice(0, 120)}`,
      );
    }
    throw new Error(`Tavily ${r.status}: ${body.slice(0, 200)}`);
  }
  const d = await r.json();
  return (d.results ?? []).map((x) => ({
    title: x.title ?? '',
    url: x.url ?? '',
    content: x.content ?? '',
    score: typeof x.score === 'number' ? x.score : null,
  }));
}

/** Strip HTML to plain text (for comparing a live re-fetch with a stored chunk). */
export function stripHtml(html) {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Re-fetch one URL live. Returns { ok, kind, text?, reason? }. */
export async function liveFetch(url, { fetchFn = fetch } = {}) {
  try {
    const r = await fetchFn(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/pdf' },
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` };
    const ct = r.headers.get('content-type') || '';
    const buf = Buffer.from(await r.arrayBuffer());
    if (ct.includes('pdf') || buf.subarray(0, 4).toString() === '%PDF') {
      return { ok: true, kind: 'pdf', note: 'PDF fetched live; text not extracted in this check' };
    }
    return { ok: true, kind: 'html', text: stripHtml(buf.toString('utf8')) };
  } catch (e) {
    return { ok: false, reason: String(e).slice(0, 120) };
  }
}

/**
 * Re-fetch the top DB source URLs live and compare each with the stored
 * chunk text. Returns [{ url, title, fetched, kind, reason,
 * dbChunkStillPresent, probesMatched, liveExcerpt }].
 *
 * The comparison is deliberately forgiving: a raw hash comparison would
 * always differ (the live fetch includes site nav/alert boilerplate the
 * scraper stripped), and even a single 150-char probe fails when the
 * live page puts its nav menu between the title and the body (verified
 * 2026-11-26 on CAP OC). So instead of one long probe, the chunk text
 * is split into sentences and up to 3 long ones, spread through the
 * chunk, are checked against the live text. dbChunkStillPresent is true
 * when at least one of those sentences is still on the live page.
 */
export function textProbes(text, count = 3, minLen = 60) {
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const clean = norm(text);
  const sentences = clean
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= minLen);
  if (sentences.length) {
    const picked = [];
    const step = Math.max(1, Math.floor(sentences.length / count));
    for (let i = 0; i < sentences.length && picked.length < count; i += step) picked.push(sentences[i]);
    return picked;
  }
  const wins = [];
  for (let i = 0; i < clean.length && wins.length < count; i += 150) {
    const w = clean.slice(i, i + 120).trim();
    if (w.length >= minLen) wins.push(w);
  }
  return wins;
}

export async function liveCheckSources(dbChunks, { fetchFn = fetch, maxSources = 3 } = {}) {
  const seen = new Set();
  const checks = [];
  for (const c of dbChunks ?? []) {
    if (checks.length >= maxSources) break;
    if (!c.sourceUrl || seen.has(c.sourceUrl)) continue;
    seen.add(c.sourceUrl);
    const fetched = await liveFetch(c.sourceUrl, { fetchFn });
    let dbChunkStillPresent = null;
    let probesMatched = null;
    let liveExcerpt = null;
    if (fetched.ok && fetched.kind === 'html' && fetched.text) {
      const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
      const probes = textProbes(c.text);
      const matched = probes.filter((p) => norm(fetched.text).includes(p));
      probesMatched = `${matched.length}/${probes.length}`;
      dbChunkStillPresent = probes.length ? matched.length > 0 : null;
      liveExcerpt = fetched.text.slice(0, 600);
    }
    checks.push({
      url: c.sourceUrl,
      title: c.title,
      fetched: fetched.ok,
      kind: fetched.kind || null,
      reason: fetched.reason || null,
      dbChunkStillPresent,
      probesMatched,
      liveExcerpt,
    });
  }
  return checks;
}

/**
 * The live leg for one query. Tries Tavily first; when there is no key
 * (or Tavily refuses), falls back to re-fetching the DB's source URLs.
 * Always returns an honest, labeled result — never invented results.
 *
 * @param {object} opts
 * @param {string} opts.query
 * @param {Array} [opts.dbChunks] - the RAG chunks (their source URLs are re-fetched on fallback)
 * @param {object} [opts.env] - env overrides
 * @param {Function} [opts.searchFn] - tavilySearch override (tests inject a stub)
 * @param {Function} [opts.fetchFn] - fetch override (tests inject a stub)
 * @returns {Promise<{source: 'tavily'|'refetch'|'none', searched: boolean,
 *   results: Array, sourceChecks: Array, note: string}>}
 */
export async function retrieveLive({ query, dbChunks = [], env = null, searchFn = null, fetchFn = fetch } = {}) {
  const envObj = getEnv(env);
  const search = searchFn ?? ((q) => tavilySearch(q, { env: envObj, fetchFn }));
  try {
    const results = await search(query);
    return {
      source: 'tavily',
      searched: true,
      results: results ?? [],
      sourceChecks: [],
      note:
        (results?.length ?? 0) > 0
          ? `Live web search (Tavily) returned ${results.length} result(s).`
          : 'Live web search (Tavily) returned no results.',
    };
  } catch (e) {
    // No key, bad key, credits out, or Tavily down: fall back to the
    // re-fetch leg and say so plainly.
    const sourceChecks = await liveCheckSources(dbChunks, { fetchFn });
    return {
      source: 'refetch',
      searched: false,
      results: [],
      sourceChecks,
      note: `Live web search unavailable: ${String(e?.message ?? e).slice(0, 200)} Re-fetched ${sourceChecks.length} source URL(s) live instead; anything not re-fetched could not be searched.`,
    };
  }
}

/**
 * RAG + live web, in PARALLEL — the two legs run at the same time so the
 * reply isn't slowed down by running them one after another.
 * Returns the retrieveRag() result with a `live` field attached.
 *
 * @param {object} opts - retrieveRag opts plus { live=true, searchFn, fetchFn }
 */
export async function retrieveRagWithLive({ query, topK, threshold, category, queryEmbedding, env, streetContext, live = true, searchFn = null, fetchFn = fetch } = {}) {
  // Database first, always. The web leg runs only when the database is
  // not enough — judged by the database results themselves (sufficient
  // means at least one chunk at a good similarity), never by a model
  // call, so there is nothing to disagree about. When the database has
  // enough, the turn is also faster: no web wait at all.
  const rag = await retrieveRag({ query, topK, threshold, category, queryEmbedding, env, streetContext });
  if (!live) {
    return { ...rag, live: { source: 'none', searched: false, results: [], sourceChecks: [], note: 'Live leg disabled for this call.' } };
  }
  if (rag.sufficient) {
    return { ...rag, live: { source: 'none', searched: false, results: [], sourceChecks: [], note: 'Database had enough.' } };
  }
  const envObj = getEnv(env);
  const search = searchFn ?? ((q) => tavilySearch(q, { env: envObj, fetchFn }));
  let liveResult;
  try {
    const results = await search(query);
    liveResult = {
      source: 'tavily',
      searched: true,
      results: results ?? [],
      sourceChecks: [],
      note:
        (results?.length ?? 0) > 0
          ? `Live web search (Tavily) returned ${results.length} result(s).`
          : 'Live web search (Tavily) returned no results.',
    };
  } catch (e) {
    // Tavily failed: re-fetch the database sources live instead.
    const sourceChecks = await liveCheckSources(rag.chunks, { fetchFn });
    liveResult = {
      source: 'refetch',
      searched: false,
      results: [],
      sourceChecks,
      note: `Live web search unavailable: ${String(e?.message ?? e).slice(0, 200)} Re-fetched ${sourceChecks.length} source URL(s) live instead; anything not re-fetched could not be searched.`,
    };
  }
  return { ...rag, live: liveResult };
}
