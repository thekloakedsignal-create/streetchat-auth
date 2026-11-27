// test_rag_money.mjs — "I need money fast" multi-option retrieval + the
// live-web leg (live.mjs), tested against the real Neon database and the
// real Neon AI Gateway (no chat-model calls).
//
// What it checks:
//   1. Money queries return a VARIETY of resource types in the top
//      results (not just the single best match): at least two different
//      categories, including benefits (GR) and at least one of
//      employment (gig work) / emergency-cash (churches & funds).
//   2. The prompt context carries the range WITH each option's conditions:
//      General Relief + its check-by-phone condition, gig-work conditions
//      (car / ID / bank account), emergency-cash conditions (interview /
//      eviction or shut-off notice).
//   3. The persona carries the multi-option money rule (RANGE, conditions,
//      never assume).
//   4. The live leg: Tavily with no key fails clearly naming
//      TAVILY_API_KEY; the fallback re-fetches real source URLs live;
//      a stubbed Tavily success flows through retrieveRagWithLive and
//      renders as a [LIVE] section in the prompt.
//   5. A skipped-retrieval prompt (plain conversation) has no RAG block
//      at all — not even the "no relevant information" line.
//
// Usage: node test_rag_money.mjs
// Env: reads .env.local (DATABASE_URL, NEON_AI_GATEWAY_BASE_URL,
// NEON_AI_GATEWAY_TOKEN). No TAVILY_API_KEY is needed (the no-key path
// is what's tested); a stub stands in for Tavily.
import { retrieveRag, isMoneyNeed, diversifyByCategory } from './rag.mjs';
import { buildChatPrompt } from './prompt.mjs';
import { retrieveLive, retrieveRagWithLive, tavilySearch } from './live.mjs';
import fs from 'node:fs';

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`  PASS ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function humanText(messages) {
  const last = messages[messages.length - 1];
  return String(last?.content ?? '');
}
function systemText(messages) {
  return String(messages[0]?.content ?? '');
}

// --- 0. Money-need detection (pure, no gateway) --------------------------
console.log('--- money-need detection ---');
for (const q of ['I need money fast', 'I need cash today', 'I need money for food tonight']) {
  check(`isMoneyNeed(${JSON.stringify(q)})`, isMoneyNeed(q) === true);
}
check('isMoneyNeed("hi") is false', isMoneyNeed('hi') === false);
check('isMoneyNeed("where can I get Narcan") is false', isMoneyNeed('where can I get Narcan') === false);

console.log('\n--- diversifyByCategory (pure, no gateway) ---');
const fake = [
  { category: 'benefits', similarity: 0.9 },
  { category: 'benefits', similarity: 0.8 },
  { category: 'employment', similarity: 0.7 },
  { category: 'benefits', similarity: 0.6 },
  { category: 'emergency-cash', similarity: 0.5 },
];
const div = diversifyByCategory(fake, 3);
check(
  'diversify picks best-per-category first',
  div.length === 3 && div[0].category === 'benefits' && div[1].category === 'employment' && div[2].category === 'emergency-cash',
  div.map((c) => c.category).join(','),
);

// --- 1. Money retrieval variety (live Neon) -------------------------------
console.log('\n--- money retrieval variety (live Neon) ---');
const MONEY_QUERIES = ['I need money fast', 'I need cash today', 'I need money for food tonight'];
for (const q of MONEY_QUERIES) {
  const r = await retrieveRag({ query: q, topK: 8 });
  const cats = [...new Set(r.chunks.map((c) => c.category))];
  console.log(`\n"${q}" topSim=${r.topSimilarity.toFixed(3)} confidence=${r.confidence} moneyNeed=${r.moneyNeed} variety=[${r.moneyVariety.join(', ')}] guaranteed=[${(r.moneyGuaranteed ?? []).join(', ')}]`);
  r.chunks.forEach((c, i) =>
    console.log(
      `  #${i + 1} [${c.category}] sim=${c.similarity.toFixed(3)} moneyBoosted=${c.moneyBoosted ? 'yes' : 'no'} tier=${c.costTier} :: ${c.title.slice(0, 80)}`,
    ),
  );
  check(`"${q}": moneyNeed detected`, r.moneyNeed === true);
  check(`"${q}": top results span >= 2 resource types`, cats.length >= 2, `categories: ${cats.join(', ')}`);
  check(`"${q}": GR (benefits) is in the top results`, r.chunks.some((c) => c.category === 'benefits' && /general relief/i.test(c.text + ' ' + c.title)), `categories: ${cats.join(', ')}`);
  check(
    `"${q}": gig work (employment) or emergency cash is in the top results`,
    r.chunks.some((c) => c.category === 'employment' || c.category === 'emergency-cash'),
    `categories: ${cats.join(', ')}`,
  );
  check(`"${q}": no paid/private-pay chunk in the top results`, r.chunks.every((c) => c.costTier !== 'paid' && c.costTier !== 'private-pay'));

  // --- 2. Prompt context carries the range WITH conditions ---------------
  const messages = buildChatPrompt({ message: q, ragChunks: r.chunks, ragConfidence: r.confidence });
  const ctx = humanText(messages);
  check(`"${q}": prompt context names General Relief`, /general relief/i.test(ctx));
  check(
    `"${q}": prompt context has the GR check condition (call to check)`,
    /800-281-9799/.test(ctx) || /call.*check/i.test(ctx),
  );
  check(
    `"${q}": prompt context has gig-work conditions (car / ID / bank account)`,
    /car/i.test(ctx) && (/bank account/i.test(ctx) || /\bID\b/.test(ctx)),
  );
  check(
    `"${q}": prompt context has emergency-cash conditions (interview / eviction or shut-off notice)`,
    /interview/i.test(ctx) || /eviction/i.test(ctx),
  );
}

// --- 3. Persona carries the multi-option money rule -----------------------
console.log('\n--- persona money rule ---');
const personaMsgs = buildChatPrompt({ message: 'I need money fast', ragChunks: [], ragConfidence: 'none' });
const persona = systemText(personaMsgs);
check('persona says give the RANGE with conditions, never one answer', /RANGE/i.test(persona) && /never one answer/i.test(persona));
check('persona says never assume GR status / allowance spent', /may or may not already get it/i.test(persona) && /may or may not have spent/i.test(persona));

// --- 4. Live leg ----------------------------------------------------------
console.log('\n--- live leg: Tavily with no key ---');
let tavilyErr = null;
try {
  await tavilySearch('where can I get Narcan in Orange County', { apiKey: '' });
} catch (e) {
  tavilyErr = e;
}
check(
  'tavilySearch with no key fails clearly naming TAVILY_API_KEY',
  tavilyErr !== null && /TAVILY_API_KEY/.test(tavilyErr.message),
  tavilyErr ? tavilyErr.message.slice(0, 120) : 'no error thrown',
);

console.log('\n--- live leg: re-fetch fallback (real source URLs) ---');
// Realistic probe text: the first 300 chars of the actual scraped page
// text (what the loader stored), so the freshness comparison is real.
const capOcText = fs.readFileSync('data_money/raw/05_community-action-partnership-of-orange-county-cap-oc-address.txt', 'utf8').slice(0, 300);
const dashText = fs.readFileSync('data_money/raw/01_doordash-sign-up-to-deliver-in-the-u-s-dasher-requirements-2.txt', 'utf8').slice(0, 300);
const fakeDbChunks = [
  {
    sourceUrl: 'https://www.capoc.org/addressing-immediate-needs/',
    title: 'CAP OC — Addressing Immediate Needs',
    text: capOcText,
  },
  {
    sourceUrl: 'https://dasher.doordash.com/en-us',
    title: 'DoorDash — Sign up to deliver',
    text: dashText,
  },
];
const fallback = await retrieveLive({
  query: 'I need money fast',
  dbChunks: fakeDbChunks,
  searchFn: async () => {
    throw new Error('Tavily search needs TAVILY_API_KEY (stub)');
  },
});
console.log(`  fallback: source=${fallback.source} searched=${fallback.searched}`);
for (const c of fallback.sourceChecks) {
  console.log(`    ${c.url} fetched=${c.fetched} kind=${c.kind} chunkStillPresent=${c.dbChunkStillPresent} probes=${c.probesMatched}`);
}
check('fallback source is refetch, searched is false', fallback.source === 'refetch' && fallback.searched === false);
check('fallback note names the missing key', /TAVILY_API_KEY/.test(fallback.note));
check('fallback re-fetched the source URLs live', fallback.sourceChecks.length === 2 && fallback.sourceChecks.every((c) => c.fetched === true));
check(
  'fallback re-fetch found the stored CAP OC text still present on the live page',
  fallback.sourceChecks[0].dbChunkStillPresent === true,
  `CAP OC chunkStillPresent=${fallback.sourceChecks[0].dbChunkStillPresent}`,
);
console.log(`    (DoorDash chunkStillPresent=${fallback.sourceChecks[1].dbChunkStillPresent} — JS-heavy signup page; the fetch worked, the text comparison is best-effort there.)`);

console.log('\n--- live leg: stubbed Tavily success through retrieveRagWithLive ---');
const stubResults = [
  { title: 'OC General Relief — apply by phone', url: 'https://example.org/gr', content: 'Call 800-281-9799 to apply for General Relief.', score: 0.9 },
  { title: 'Same-day gig work in Orange County', url: 'https://example.org/gig', content: 'Wonolo and Instawork offer same-day gig work; bank account required.', score: 0.8 },
];
const withLive = await retrieveRagWithLive({
  query: 'I need money fast',
  topK: 8,
  searchFn: async () => stubResults,
});
check('retrieveRagWithLive returns RAG chunks', withLive.chunks.length > 0, `${withLive.chunks.length} chunks`);
check('retrieveRagWithLive live leg source is tavily (stub)', withLive.live.source === 'tavily' && withLive.live.searched === true);
check('retrieveRagWithLive live results flow through', withLive.live.results.length === 2);
const liveMsgs = buildChatPrompt({
  message: 'I need money fast',
  ragChunks: withLive.chunks,
  ragConfidence: withLive.confidence,
  live: withLive.live,
});
const liveCtx = humanText(liveMsgs);
check('prompt renders a [LIVE] section with the search results', /\[LIVE 1\]/.test(liveCtx) && /OC General Relief — apply by phone/.test(liveCtx));
check('prompt keeps the [DB] section alongside [LIVE]', /From the Orange County services database/.test(liveCtx));

// --- 5. Skipped-retrieval prompt has no RAG block -------------------------
console.log('\n--- skipped-retrieval prompt (plain conversation) ---');
const skippedMsgs = buildChatPrompt({ message: 'hi', ragChunks: [], ragConfidence: 'none', retrievalSkipped: true });
const skippedCtx = humanText(skippedMsgs);
check(
  'skipped prompt has no "no relevant information" line',
  !/No relevant information was found/.test(skippedCtx),
);
check('skipped prompt has no RAG database section', !/From the Orange County services database/.test(skippedCtx));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
