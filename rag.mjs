// rag.mjs — RAG retrieval for StreetChat.
//
// Embeds the user's message with the Neon AI Gateway (qwen3-embedding-0-6b,
// 1024-dim — the same model and dimensions the public services RAG was loaded
// with), then calls search_chunks() in Neon Postgres. The query is embedded
// first because search_chunks() takes an embedding vector, not raw text.
//
// Two known weak spots are mitigated here, not ignored:
//  1. "where can I get clean needles in Orange County" used to rank an
//     unrelated housing page first. Keyword re-ranking now boosts chunks
//     that actually contain the query's content words.
//  2. "I am using alone, who can I call to stay safe" did not surface
//     Never Use Alone (800-484-3731) in the top 3. A hotline boost now
//     detects safety/crisis phrasing, boosts chunks containing the right
//     number, and — if none made the cut — looks the number up directly
//     and injects the best matching chunk (with its real similarity).
//  3. "which shelters allow pets" used to rank a housing-policy page first
//     with no pets chunk in the top 3. A topic boost now lifts the matching
//     category (pets, shelters) when the question is clearly about it.
//  4. Narcan questions used to surface pharmacy purchase first. A free-
//     naloxone boost (FREE_NALOXONE) now lifts chunks naming a FREE source
//     (NEXT Distro, Recovery Road, Solace, CalOptima/DHCS distribution) so
//     the answer leads with free — standing rule, 2026-11-26.
//  5. Street context (standing rule, 2026-11-26 — applies to EVERYTHING,
//     not just Narcan): the person asking is unhoused, likely has no
//     money, no insurance, possibly no ID and no phone. The RAG enforces
//     this in code, not by hoping the model figures it out: every chunk
//     carries metadata.cost_tier (see cost_tiers.mjs), and by default
//     retrieveRag() excludes 'paid' / 'private-pay' chunks, boosts
//     'free' + walk-in / no-ID-needed chunks, and only lets paid options
//     through — clearly flagged — when no free option exists at all.
//     The query embedding alone cannot know any of this.
//
// A similarity threshold decides when the answer must say it doesn't know
// rather than guess, and confidence bands (strong >= 0.50, weak 0.25-0.50,
// none < 0.25) tell the prompt whether to answer confidently or hedge:
// pure gibberish still scores ~0.47, so a single cutoff cannot separate
// "weak but real" (transit and mental-health questions legitimately score
// 0.24-0.44) from nonsense. Weak matches are answered from what was found,
// hedged plainly, with a number to call to confirm.
//
// Env: DATABASE_URL, NEON_AI_GATEWAY_BASE_URL, NEON_AI_GATEWAY_TOKEN
// (read from .env.local via loadEnv(); never printed).
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';

export const EMBED_MODEL = 'qwen3-embedding-0-6b';
export const EMBED_DIM = 1024;
export const DEFAULT_THRESHOLD = 0.25;
export const DEFAULT_TOP_K = 8;
export const FETCH_K = 20; // fetch more than we return, so re-ranking has room

// Safety numbers the retrieval must never lose. `patterns` match the user's
// phrasing; `numbers` are the digit strings as they appear in loaded text.
// Keep this list short and exact — these are the numbers StreetChat must be
// able to hand someone in a crisis.
export const HOTLINES = [
  {
    id: 'never-use-alone',
    numbers: ['800-484-3731'],
    patterns: [
      /using alone/i,
      /use alone/i,
      /alone\b.*\b(use|using|shoot|inject|fix)\b/i,
      /\bnever use alone\b/i,
      /stay safe/i,
      /someone (to )?(call|stay|talk)/i,
    ],
    label: 'Never Use Alone — 800-484-3731. Call before you use and someone stays on the line with you.',
  },
  {
    id: 'safespot',
    numbers: ['800-972-0590', '1-800-972-0590'],
    patterns: [/safespot/i, /spotter/i, /someone (to )?watch/i],
    label: 'SafeSpot — 1-800-972-0590. A person on the phone while you use.',
  },
  {
    id: '988',
    numbers: ['988'],
    patterns: [
      /suicid/i,
      /kill (myself|me)\b/i,
      /hurt (myself|me)\b/i,
      /self[- ]?harm/i,
      /don'?t want to (live|be here)/i,
      /end (it|my life)/i,
    ],
    label: '988 Suicide and Crisis Lifeline — call or text 988, any time.',
  },
  {
    id: 'oc-links',
    numbers: ['855-625-4657'],
    patterns: [
      /mental health crisis/i,
      /\bcrisis\b/i,
      /having a (breakdown|panic|episode)/i,
      /be ?well/i,
      /sobering/i,
      /intoxicated/i,
      /detox/i,
    ],
    label: 'OC Links — (855) 625-4657. OC mental health and substance-use help, 24/7.',
  },
  {
    id: 'overdose-911',
    numbers: ['911'],
    patterns: [/overdos/i, /\bnarcan\b/i, /\bnaloxone\b/i, /not breathing/i, /unresponsive/i, /blue lips/i],
    label: 'Overdose: call 911, give Narcan, repeat every 2-3 minutes. California Good Samaritan law protects the caller.',
  },
];

// Free Narcan first (standing rule, 2026-11-26): people on the streets
// don't have money to buy Narcan at the pharmacy. For Narcan/naloxone
// questions, chunks naming a FREE source get a lift so the answer leads
// with free, never with pharmacy purchase (CalRx $17.50 is only ever a
// last resort). Markers are the verified free sources already in the RAG.
export const FREE_NALOXONE = {
  patterns: [/\bnarcan\b/i, /\bnaloxone\b/i, /\boverdose\b/i],
  markers: [
    'next distro',
    'recovery road',
    'solace',
    'caloptima',
    'naloxone distribution project',
    'free naloxone',
    'standing order',
  ],
  boost: 0.15,
};

// Street context (standing rule, 2026-11-26). The person asking is
// unhoused, likely has no money, no insurance, possibly no ID and no
// phone. This is baked into every call — it is NOT per-query, and the
// query embedding alone cannot know it, so the retrieval code enforces
// it on the metadata tags (chunks.metadata.cost_tier, no_id_needed,
// walk_in — see cost_tiers.mjs):
//   - 'paid' / 'private-pay' chunks are excluded from the top-k by
//     default (EXCLUDED_COST_TIERS). More candidates are fetched so
//     the top-k stays full.
//   - Among near-tied candidates, free chunks come first, then
//     walk-in / no-ID-needed ones (sortStreetAware). The preference is
//     deliberately a TIEBREAK, not an additive boost: a flat +0.15 for
//     free was tried first and it broke two verified behaviors — bus
//     directions stopped ranking a transit chunk in the top 3 and
//     pet-friendly shelters stopped ranking a pets chunk in the top 3,
//     because 5,100 of 7,021 chunks are 'free' and the boost swamped
//     topic relevance. The tiebreak epsilon (0.03) is smaller than one
//     keyword-hit step (0.04): scores closer than that are genuinely
//     ambiguous, so cost decides; anything further apart is decided
//     by relevance.
//   - Only when NO free or low-cost option exists for the query may
//     paid options appear, flagged paidFallback and with a plain note.
//   - streetContext: false is the explicit override for the rare case
//     the person directly asks about paid/private options
//     ("I have insurance, what private rehab takes PPO").
export const STREET_TIE_EPSILON = 0.03;
export const EXCLUDED_COST_TIERS = ['paid', 'private-pay'];
export const PAID_FALLBACK_NOTE =
  'No free option was found in the database for this question. The options marked PAID below cost money — call 211 (dial 2-1-1) to ask about a free path to the same help.';

const STREET_RANK = { free: 0, 'low-cost': 1, unknown: 2, paid: 3, 'private-pay': 3 };

/**
 * Street-aware ordering (pure function — no DB, so it is
 * unit-testable). Sorts by adjustedSimilarity, except that candidates
 * within STREET_TIE_EPSILON of each other are ordered free-first,
 * then walk-in / no-ID-needed first, then by score. Paid tiers rank
 * last here, but they are normally filtered out by applyStreetContext
 * before this matters.
 */
export function sortStreetAware(scored) {
  return [...scored].sort((a, b) => {
    const diff = b.adjustedSimilarity - a.adjustedSimilarity;
    if (Math.abs(diff) > STREET_TIE_EPSILON) return diff;
    const rankDiff = (STREET_RANK[a.costTier] ?? 2) - (STREET_RANK[b.costTier] ?? 2);
    if (rankDiff !== 0) return rankDiff;
    const accessA = a.noIdNeeded || a.walkIn ? 0 : 1;
    const accessB = b.noIdNeeded || b.walkIn ? 0 : 1;
    if (accessA !== accessB) return accessA - accessB;
    return diff;
  });
}

/**
 * Apply the street-context filter to re-ranked candidates (pure
 * function — no DB, so it is unit-testable). `scored` must already be
 * sorted by adjustedSimilarity descending, with costTier set on each
 * chunk. Returns { chunks, paidFallback, paidFallbackNote }.
 */
export function applyStreetContext(scored, topK) {
  const allowed = scored.filter((c) => !EXCLUDED_COST_TIERS.includes(c.costTier));
  const freeOptions = allowed.filter((c) => c.costTier === 'free' || c.costTier === 'low-cost');
  if (freeOptions.length > 0) {
    return { chunks: allowed.slice(0, topK), paidFallback: false, paidFallbackNote: null };
  }
  // No free option exists for this query: paid options may appear,
  // but only after the free/unknown ones, clearly flagged, with the
  // note. If the allowed chunks alone fill the top-k, no paid chunk
  // is shown at all.
  const paid = scored
    .filter((c) => EXCLUDED_COST_TIERS.includes(c.costTier))
    .map((c) => ({ ...c, paidFallback: true }));
  const chunks = [...allowed, ...paid].slice(0, topK);
  const shownPaid = chunks.some((c) => c.paidFallback);
  return {
    chunks,
    paidFallback: shownPaid,
    paidFallbackNote: shownPaid ? PAID_FALLBACK_NOTE : null,
  };
}

// Topic boosts: when the question is clearly about one topic, chunks from
// that category get a lift. This fixes the third known weak spot — "which
// shelters allow pets" used to rank a housing-policy page first with no
// pets chunk in the top 3, even though the pet-policy chunks exist.
export const TOPIC_BOOSTS = [
  {
    id: 'pets',
    category: 'pets',
    boost: 0.15,
    patterns: [/\bpet(s)?\b/i, /\bdog(s)?\b/i, /\bcat(s)?\b/i, /\bESA\b/, /service animal/i, /\banimal(s)?\b/i],
  },
  {
    id: 'shelters',
    category: 'shelters',
    boost: 0.1,
    patterns: [/\bshelter(s)?\b/i, /emergency housing/i, /place to (sleep|stay)/i, /\bhomeless shelter\b/i],
  },
];

// "I need money fast": variety with conditions (Rose, 2026-11-26).
// The answer is a RANGE of options, each with its conditions — never one
// answer, never an assumption about the person's situation. A GR
// application is ONE resource (they may or may not already receive GR,
// and may or may not have already spent the monthly allowance); gig work
// is another (depends on car, ID, phone, bank account); churches/funds
// with emergency cash are another. So for a money-need query:
//   (1) chunks whose text names a money option get a lift (MONEY_MARKERS),
//       so GR / gig / emergency-cash chunks actually surface instead of
//       drowning under blank-form boilerplate (SAWS 1 / SSA-8000), and
//   (2) the returned top-k is diversified by category
//       (diversifyByCategory): best chunk per distinct category first,
//       then fill by score — so the prompt context carries the range.
// Price is ONE signal inside relevance, not the system: the street
// context (free first, paid excluded) still applies first.
export const MONEY_PATTERNS = [
  /\bmoney fast\b/i,
  /\b(fast|quick|urgent|emergency)\s+(cash|money)\b/i,
  /\bneed (money|cash)\b/i,
  /\bmoney for (food|rent|gas|tonight|today)\b/i,
  /\bgeneral relief\b/i,
  /\bcash aid\b/i,
  /\bcash assistance\b/i,
  /\bemergency (cash|assistance|funds?)\b/i,
  /\bday labor\b/i,
  /\bgig (work|job|apps?)\b/i,
];

export const MONEY_MARKERS = [
  ['general relief', 0.1],
  ['cash aid', 0.1],
  ['cash assistance', 0.1],
  ['emergency assistance', 0.08],
  ['emergency cash', 0.08],
  ['emergency rent', 0.08],
  ['day labor', 0.08],
  ['gig', 0.06],
  ['same-day pay', 0.06],
  ['wonolo', 0.06],
  ['instawork', 0.06],
  ['salvation army', 0.05],
  ['st. vincent', 0.05],
  ['st vincent', 0.05],
  ['cap oc', 0.05],
  ['community action partnership', 0.05],
  ['south county outreach', 0.05],
  ['share our selves', 0.05],
];

export function isMoneyNeed(query) {
  return MONEY_PATTERNS.some((re) => re.test(String(query ?? '')));
}

// Money-need guarantee: the canonical money options must reach the
// person even when vector similarity ranks them out of the fetch pool.
// Verified 2026-11-26: for "I need money fast" NO General Relief chunk
// ranks in the top 100 by similarity — formal program language vs a
// colloquial urgent query — so no boost or diversity step can surface
// it. Same pattern as the hotline guarantee above: a targeted
// text/category lookup, ordered by embedding similarity, injected only
// when that option type is not already in the top-k. One chunk per type
// (two for GR: what it is + how to apply, with the phone number).
export const MONEY_GUARANTEES = [
  {
    id: 'gr',
    label: 'General Relief',
    limit: 2,
    // Title match, NOT chunk-text match: a text match pulls the closest
    // chunk that merely MENTIONS General Relief in passing (a CalFresh
    // doc, the TAY guide) — not the program itself. The title match
    // pulls the actual GR program docs ("What is General Relief?",
    // "How to Apply for General Relief"), whose chunks carry the
    // eligibility, the phone number, and the apply steps. Same for the
    // presence check: a passing mention in another doc does not count
    // as "the GR option is present".
    present: (c) => /general relief/i.test(c.title ?? ''),
    where: `d.title ILIKE '%general relief%'`,
  },
  {
    id: 'gig',
    label: 'gig work',
    limit: 1,
    present: (c) => /wonolo|instawork|joroute|doordash|uber — driver requirements/i.test(c.title ?? ''),
    where: `(d.title ILIKE '%wonolo%' OR d.title ILIKE '%instawork%' OR d.title ILIKE '%joroute%' OR d.title ILIKE '%doordash%' OR (d.title ILIKE '%uber%' AND d.title ILIKE '%requirement%'))`,
  },
  {
    id: 'emergency-cash',
    label: 'emergency cash (churches & funds)',
    limit: 1,
    present: (c) => c.category === 'emergency-cash',
    where: `d.category = 'emergency-cash'`,
  },
];

// Entry-point guarantee for immediate shelter in Anaheim / Santa Ana
// (Rose, 2026-11-29 — the root fix for the model leading with 211):
// nothing in the code or the retrieved chunks ever tells the model to
// say 211 — the generic model says it on its own, because the retrieved
// context gives it no stronger first step to lead with. No City Net
// chunk ranks into the top-k for a shelter query,
// so the model never SEES the entry point as evidence — only as a
// one-line instruction it can hedge. Same pattern as the hotline and
// money guarantees: when the query is an immediate-shelter need in
// Anaheim or Santa Ana and no City Net chunk is in the top-k, look the
// closest City Net chunk up directly and put it FIRST, so the model
// answers from a concrete first step instead of its own default.
// The 211 pages stay in the database, untouched, for the information
// they carry — nothing here demotes or removes them.
export const CITY_NET_GUARANTEE = {
  id: 'city-net',
  label: 'City Net entry point',
  limit: 1,
  patterns: [/\bshelter(s)?\b/i, /place to (sleep|stay)/i, /emergency housing/i, /\bhomeless shelter\b/i],
  cities: [/\banaheim\b/i, /\bsanta ana\b/i],
  present: (c) => /city net/i.test(c.title ?? ''),
  where: `d.title ILIKE '%city net%'`,
};

/**
 * Diversify a scored (already ordered) candidate list by category: the
 * best chunk per distinct category first (in score order), then fill the
 * remaining slots by score. Pure function — no DB, unit-testable.
 */
export function diversifyByCategory(scored, topK) {
  const picked = [];
  const seen = new Set();
  for (const c of scored) {
    if (picked.length >= topK) break;
    if (!seen.has(c.category)) {
      seen.add(c.category);
      picked.push(c);
    }
  }
  for (const c of scored) {
    if (picked.length >= topK) break;
    if (!picked.includes(c)) picked.push(c);
  }
  return picked;
}

// Confidence bands on the top similarity. Real questions score 0.63-0.78
// on strong categories; transit and mental-health questions legitimately
// score 0.24-0.44. Pure gibberish still scores ~0.47, so a single cutoff
// cannot separate "weak but real" from "nonsense" — hence bands:
//   strong >= 0.50 — answer from the chunks with confidence.
//   weak 0.25-0.50 — answer from the chunks but hedge plainly, offer a
//                     number to call to confirm, never state uncertain
//                     details as fact.
//   none < 0.25     — say it doesn't know.
export const STRONG_THRESHOLD = 0.5;
export function confidenceFor(topSimilarity) {
  if (topSimilarity >= STRONG_THRESHOLD) return 'strong';
  if (topSimilarity >= DEFAULT_THRESHOLD) return 'weak';
  return 'none';
}

const STOPWORDS = new Set([
  'what', 'where', 'when', 'which', 'who', 'whom', 'whose', 'how', 'can', 'could',
  'should', 'would', 'do', 'does', 'did', 'is', 'are', 'was', 'were', 'am', 'be',
  'been', 'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'than', 'so', 'for',
  'of', 'to', 'in', 'on', 'at', 'by', 'with', 'from', 'about', 'into', 'over',
  'after', 'before', 'there', 'here', 'this', 'that', 'these', 'those', 'it', 'its',
  'i', 'me', 'my', 'we', 'you', 'your', 'he', 'she', 'they', 'them', 'his', 'her',
  'their', 'please', 'get', 'gets', 'getting', 'find', 'help', 'need', 'want', 'know',
  'tell', 'give', 'any', 'some', 'all', 'more', 'much', 'many', 'very', 'just',
  'like', 'also', 'only', 'even', 'still', 'now', 'today', 'county', 'orange',
]);

function contentWords(query) {
  return [...new Set(
    String(query ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !STOPWORDS.has(w)),
  )];
}

function matchHotlines(query) {
  return HOTLINES.filter((h) => h.patterns.some((re) => re.test(query)));
}

export function getEnv(overrides) {
  return { ...loadEnv(), ...(overrides ?? {}) };
}

function requireEnv(env, name) {
  const v = env[name];
  if (!v) throw new Error(`Missing env var ${name} — set it in .env.local (see .env.example).`);
  return v;
}

/** Embed one or more texts via the Neon AI Gateway. Returns number[][] (1024-dim). */
export async function embedTexts(texts, envOverrides) {
  const env = getEnv(envOverrides);
  const base = requireEnv(env, 'NEON_AI_GATEWAY_BASE_URL');
  const token = requireEnv(env, 'NEON_AI_GATEWAY_TOKEN');
  const list = Array.isArray(texts) ? texts : [texts];
  const r = await fetch(`${base}/v1/embeddings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: EMBED_MODEL, input: list }),
  });
  if (!r.ok) throw new Error(`Neon AI Gateway ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const d = await r.json();
  const vecs = d.data.map((x) => x.embedding);
  for (const v of vecs) {
    if (!Array.isArray(v) || v.length !== EMBED_DIM) {
      throw new Error(`Gateway returned ${v?.length} dimensions, expected ${EMBED_DIM} (${EMBED_MODEL}).`);
    }
  }
  return vecs;
}

/** Embed a single text. Returns a 1024-dim number[]. */
export async function embedText(text, envOverrides) {
  return (await embedTexts([text], envOverrides))[0];
}

function vecString(vec) {
  return '[' + vec.join(',') + ']';
}

/**
 * Retrieve RAG chunks for a user message.
 *
 * @param {object} opts
 * @param {string} opts.query - the user's message (raw text)
 * @param {number} [opts.topK=8] - how many chunks to return
 * @param {number} [opts.threshold=0.25] - below this top similarity, sufficient=false
 * @param {string} [opts.category] - per-category filter (documents.category)
 * @param {number[]} [opts.queryEmbedding] - reuse an embedding you already have
 * @param {object} [opts.env] - env overrides (defaults to loadEnv())
 * @param {boolean} [opts.streetContext=true] - street-context defaults:
 *   exclude 'paid'/'private-pay' chunks, boost 'free' + walk-in/no-ID.
 *   Pass false ONLY when the person directly asks about paid/private
 *   options (e.g. "I have insurance, what private rehab takes PPO").
 * @returns {Promise<{query, queryEmbedding, chunks, topSimilarity, sufficient, hotlinesMatched, threshold, topK, streetContext, paidFallback, paidFallbackNote}>}
 *   chunks: [{chunkId, documentId, sourceUrl, title, category, chunkIndex, text,
 *              similarity, adjustedSimilarity, boosted, hotline, costTier,
 *              noIdNeeded, noInsuranceNeeded, walkIn, paidFallback}]
 */
export async function retrieveRag({ query, topK = DEFAULT_TOP_K, threshold = DEFAULT_THRESHOLD, category = null, queryEmbedding = null, env = null, streetContext = true } = {}) {
  if (!query || !String(query).trim()) throw new Error('retrieveRag: query is required.');
  const envObj = getEnv(env);
  const dbUrl = requireEnv(envObj, 'DATABASE_URL');
  const sql = neon(dbUrl);

  const vec = queryEmbedding ?? (await embedText(query, envObj));
  const vecStr = vecString(vec);
  // Street context fetches more candidates: paid/private-pay chunks are
  // filtered out after scoring, so the top-k must still come out full.
  const fetchK = streetContext ? Math.max(topK * 4, 40) : Math.max(topK * 2, FETCH_K);

  const rows = await sql.query(
    `SELECT chunk_id, document_id, source_url, title, category, chunk_index, text, similarity
     FROM search_chunks($1::vector, $2, $3)`,
    [vecStr, fetchK, category ?? null],
  );

  // Cost-tier metadata for the candidates (search_chunks() does not
  // return metadata): one query for all candidate ids.
  const metaById = new Map();
  if (rows.length) {
    const placeholders = rows.map((_, i) => `$${i + 1}`).join(',');
    const metaRows = await sql.query(
      `SELECT id, metadata FROM chunks WHERE id IN (${placeholders})`,
      rows.map((r) => r.chunk_id),
    );
    for (const m of metaRows) metaById.set(m.id, m.metadata ?? {});
  }

  const words = contentWords(query);
  const hotlines = matchHotlines(query);
  const hotlineNumbers = new Set(hotlines.flatMap((h) => h.numbers));
  const topics = TOPIC_BOOSTS.filter((t) => t.patterns.some((re) => re.test(query)));
  const narcanQuestion = FREE_NALOXONE.patterns.some((re) => re.test(query));
  const moneyNeed = isMoneyNeed(query);

  // Re-rank: keyword overlap + topic boost + hotline boost + free-Narcan
  // boost on top of vector similarity.
  const scoredUnsorted = rows.map((r) => {
    const text = String(r.text ?? '');
    const lower = text.toLowerCase();
    let keywordHits = 0;
    for (const w of words) if (lower.includes(w)) keywordHits++;
    const keywordBoost = Math.min(keywordHits * 0.04, 0.16);
    const hasHotlineNumber = [...hotlineNumbers].some((n) => text.includes(n));
    const hotlineBoost = hasHotlineNumber ? 0.15 : 0;
    const topicBoost = topics.some((t) => t.category === r.category)
      ? Math.max(...topics.filter((t) => t.category === r.category).map((t) => t.boost))
      : 0;
    // Free Narcan first: for Narcan questions, chunks naming a free source
    // (NEXT Distro, Recovery Road, Solace, CalOptima/DHCS distribution)
    // get a lift so the answer leads with free, never with pharmacy purchase.
    const freeNaloxoneBoost =
      narcanQuestion && FREE_NALOXONE.markers.some((m) => lower.includes(m)) ? FREE_NALOXONE.boost : 0;
    // Money-need lift: for "I need money fast" and kin, chunks whose
    // text names a money option (GR, cash aid, emergency cash, gig work,
    // the OC charities) get a lift so they surface instead of drowning
    // under blank-form boilerplate. The lift is the strongest matching
    // marker only — it never stacks.
    const moneyBoost = moneyNeed
      ? Math.max(0, ...MONEY_MARKERS.filter(([m]) => lower.includes(m)).map(([, b]) => b))
      : 0;
    // Street context: free chunks lead; walk-in / no-ID-needed chunks
    // get a lift too — the person asking likely has no money, no
    // insurance, possibly no ID and no phone. This is a tiebreak
    // preference applied at sort time (sortStreetAware), NOT an
    // additive boost: a flat +0.15 here broke bus/pets topic ranking.
    const meta = metaById.get(r.chunk_id) ?? {};
    const costTier = meta.cost_tier ?? 'unknown';
    const noIdNeeded = meta.no_id_needed === true;
    const noInsuranceNeeded = meta.no_insurance_needed === true;
    const walkIn = meta.walk_in === true;
    return {
      chunkId: r.chunk_id,
      documentId: r.document_id,
      sourceUrl: r.source_url,
      title: r.title,
      category: r.category,
      chunkIndex: r.chunk_index,
      text,
      similarity: Number(r.similarity),
      adjustedSimilarity: Number(r.similarity) + keywordBoost + hotlineBoost + topicBoost + freeNaloxoneBoost + moneyBoost,
      boosted: keywordBoost > 0 || hotlineBoost > 0 || topicBoost > 0 || freeNaloxoneBoost > 0 || moneyBoost > 0,
      hotline: hasHotlineNumber,
      freeNaloxone: freeNaloxoneBoost > 0,
      moneyBoosted: moneyBoost > 0,
      costTier,
      noIdNeeded,
      noInsuranceNeeded,
      walkIn,
      streetBoosted: streetContext && (costTier === 'free' || noIdNeeded || walkIn),
      paidFallback: false,
    };
  });
  // Relevance first; among near-ties the street context decides
  // (free first, then walk-in / no-ID). Without street context this
  // is a plain sort by adjusted similarity.
  const scored = streetContext ? sortStreetAware(scoredUnsorted) : [...scoredUnsorted].sort((a, b) => b.adjustedSimilarity - a.adjustedSimilarity);

  // Street context: paid / private-pay chunks are excluded from the
  // top-k by default; they only appear (flagged, with a note) when no
  // free or low-cost option exists for the query at all.
  // Money-need queries draw from a WIDER allowed pool (topK * 3) so the
  // diversity step below has GR + gig + emergency-cash candidates to
  // choose from, not just the single best-matching form.
  const moneyPoolK = moneyNeed ? topK * 3 : topK;
  let chunks;
  let paidFallback = false;
  let paidFallbackNote = null;
  if (streetContext) {
    ({ chunks, paidFallback, paidFallbackNote } = applyStreetContext(scored, moneyPoolK));
  } else {
    chunks = scored.slice(0, moneyPoolK);
  }

  // Hotline guarantee: if a safety intent matched and no returned chunk
  // contains the number, look it up directly (same embedding, text filter)
  // and inject the best one. The number must reach the person.
  const missing = hotlines.filter(
    (h) => !chunks.some((c) => h.numbers.some((n) => c.text.includes(n))),
  );
  for (const h of missing) {
    const like = `%${h.numbers[0]}%`;
    const found = await sql.query(
      `SELECT c.id AS chunk_id, c.document_id, d.source_url, d.title, d.category,
              c.chunk_index, c.text, c.metadata, 1 - (c.embedding <=> $1::vector) AS similarity
       FROM chunks c JOIN documents d ON d.id = c.document_id
       WHERE c.embedding IS NOT NULL AND c.text ILIKE $2
       ORDER BY c.embedding <=> $1::vector LIMIT 2`,
      [vecStr, like],
    );
    for (const f of found) {
      // Hotline chunks bypass the paid filter on purpose: the number
      // must reach the person. (A hotline number is not a paid
      // service; its cost tier is still reported on the chunk.)
      const fMeta = f.metadata ?? {};
      chunks.unshift({
        chunkId: f.chunk_id,
        documentId: f.document_id,
        sourceUrl: f.source_url,
        title: f.title,
        category: f.category,
        chunkIndex: f.chunk_index,
        text: f.text,
        similarity: Number(f.similarity),
        adjustedSimilarity: Number(f.similarity) + 0.15,
        boosted: true,
        hotline: true,
        costTier: fMeta.cost_tier ?? 'unknown',
        noIdNeeded: fMeta.no_id_needed === true,
        noInsuranceNeeded: fMeta.no_insurance_needed === true,
        walkIn: fMeta.walk_in === true,
        streetBoosted: false,
        paidFallback: false,
      });
    }
  }
  // Money-need guarantee (see MONEY_GUARANTEES): for each canonical
  // money option not already in the top-k, look it up directly and
  // inject the closest chunk. GR program docs rank below the top 100
  // for "I need money fast", so without this the range the model is
  // supposed to present would be missing its first option.
  const moneyGuaranteed = [];
  if (moneyNeed) {
    for (const g of MONEY_GUARANTEES) {
      if (chunks.some(g.present)) continue;
      const found = await sql.query(
        `SELECT c.id AS chunk_id, c.document_id, d.source_url, d.title, d.category,
                c.chunk_index, c.text, c.metadata, 1 - (c.embedding <=> $1::vector) AS similarity
         FROM chunks c JOIN documents d ON d.id = c.document_id
         WHERE c.embedding IS NOT NULL AND ${g.where}
         ORDER BY c.embedding <=> $1::vector LIMIT ${g.limit}`,
        [vecStr],
      );
      for (const f of found) {
        if (chunks.some((c) => c.chunkId === f.chunk_id)) continue;
        const fMeta = f.metadata ?? {};
        // Never inject a paid option as a guarantee: the guarantee is
        // for options the person can actually use.
        if (EXCLUDED_COST_TIERS.includes(fMeta.cost_tier)) continue;
        chunks.unshift({
          chunkId: f.chunk_id,
          documentId: f.document_id,
          sourceUrl: f.source_url,
          title: f.title,
          category: f.category,
          chunkIndex: f.chunk_index,
          text: f.text,
          similarity: Number(f.similarity),
          adjustedSimilarity: Number(f.similarity) + 0.1,
          boosted: true,
          hotline: false,
          freeNaloxone: false,
          moneyBoosted: true,
          moneyGuaranteed: true,
          costTier: fMeta.cost_tier ?? 'unknown',
          noIdNeeded: fMeta.no_id_needed === true,
          noInsuranceNeeded: fMeta.no_insurance_needed === true,
          walkIn: fMeta.walk_in === true,
          streetBoosted: false,
          paidFallback: false,
        });
        moneyGuaranteed.push(g.id);
      }
    }
  }

  // City Net entry-point guarantee (see CITY_NET_GUARANTEE): for an
  // immediate-shelter need in Anaheim or Santa Ana, the closest City
  // Net chunk must be the FIRST thing the model reads — the entry
  // point is evidence in the retrieved info, not just an instruction.
  const cityNetNeed =
    CITY_NET_GUARANTEE.patterns.some((re) => re.test(query)) &&
    CITY_NET_GUARANTEE.cities.some((re) => re.test(query));
  if (cityNetNeed && !chunks.some(CITY_NET_GUARANTEE.present)) {
    const found = await sql.query(
      `SELECT c.id AS chunk_id, c.document_id, d.source_url, d.title, d.category,
              c.chunk_index, c.text, c.metadata, 1 - (c.embedding <=> $1::vector) AS similarity
       FROM chunks c JOIN documents d ON d.id = c.document_id
       WHERE c.embedding IS NOT NULL AND ${CITY_NET_GUARANTEE.where}
       ORDER BY c.embedding <=> $1::vector LIMIT ${CITY_NET_GUARANTEE.limit}`,
      [vecStr],
    );
    for (const f of found) {
      if (chunks.some((c) => c.chunkId === f.chunk_id)) continue;
      const fMeta = f.metadata ?? {};
      chunks.unshift({
        chunkId: f.chunk_id,
        documentId: f.document_id,
        sourceUrl: f.source_url,
        title: f.title,
        category: f.category,
        chunkIndex: f.chunk_index,
        text: f.text,
        similarity: Number(f.similarity),
        adjustedSimilarity: Number(f.similarity) + 0.1,
        boosted: true,
        hotline: false,
        freeNaloxone: false,
        moneyBoosted: false,
        entryPoint: true,
        costTier: fMeta.cost_tier ?? 'unknown',
        noIdNeeded: fMeta.no_id_needed === true,
        noInsuranceNeeded: fMeta.no_insurance_needed === true,
        walkIn: fMeta.walk_in === true,
        streetBoosted: false,
        paidFallback: false,
      });
    }
  }

  chunks = chunks.slice(0, moneyPoolK + missing.length * 2);

  // Money-need variety: the returned top-k must carry the RANGE (GR +
  // gig work + emergency cash + the rest), not just the single best
  // match. Best chunk per distinct category first, then fill by score.
  if (moneyNeed) {
    chunks = diversifyByCategory(chunks, topK);
  }

  const topSimilarity = chunks.length ? Math.max(...chunks.map((c) => c.similarity)) : 0;
  const sufficient = chunks.length > 0 && topSimilarity >= threshold;
  const confidence = confidenceFor(topSimilarity);

  return {
    query,
    queryEmbedding: vec,
    chunks,
    topSimilarity,
    sufficient,
    confidence,
    hotlinesMatched: hotlines.map((h) => ({ id: h.id, label: h.label })),
    topicsMatched: topics.map((t) => t.id),
    freeNaloxoneBoosted: chunks.some((c) => c.freeNaloxone),
    moneyNeed,
    moneyVariety: moneyNeed ? [...new Set(chunks.map((c) => c.category))] : [],
    moneyGuaranteed,
    streetContext,
    paidFallback,
    paidFallbackNote,
    threshold,
    topK,
  };
}
