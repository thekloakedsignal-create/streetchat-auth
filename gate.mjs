// gate.mjs — the StreetChat retrieval gate: does this message call for
// information or a resource, or is it just conversation?
//
// HYBRID, by Rose's call (2026-11-26): semantic similarity is the PRIMARY
// signal and the AUTHORITY. Keyword signals are a SECOND, weak signal:
// they only AID the semantic score, with a small boost when they agree
// with what the semantic side already reads.
//
// The combination rule, corrected by Rose (2026-11-26) — keywords are
// NOT absolute:
//   - Semantic decides. The embedding similarity to NEED vs CHAT examples
//     is the authority.
//   - Keywords only AID: a small boost (KEYWORD_BOOST) to the margin, and
//     ONLY when the semantic side already leans need (margin >= 0). A
//     keyword that disagrees with the semantic read gets NO boost at all.
//   - Keywords alone NEVER force a retrieval. "I need a good laugh"
//     contains "I need" but is semantically chat/companionship, and the
//     keyword must not override that.
//   - Keywords absent NEVER block a retrieval. "I haven't eaten since
//     yesterday" has no need-keywords and still retrieves.
//   - Keywords NEVER veto a retrieval the semantic side wants (the MaXaM
//     rule — unchanged).
// When in doubt, DON'T search: the database is only there when the
// person is asking for a resource. It is not the default, not the main
// point, and never the first grab. A missed search is fixed by the
// person asking again; an unwanted search pushes resources — and
// housing — nobody asked for.
//
// The one hard rule (the MaXaM lesson Rose told us): keywords are a
// POSITIVE signal only. They can aid a retrieval, but they can NEVER
// veto or block one the semantic side wants, and never force one it
// doesn't. A keyword must never act as a ban that blocks the capability
// — that is exactly how her triad-trained model got blocked from tool
// calls, because the word "tool" was flagged as banned.
//
// How the semantic side works (no second model, no LLM call, no new key):
// the message is embedded with the tiny embedding model already in the
// system (qwen3-embedding-0-6b via the Neon AI Gateway, the same one
// retrieval uses) and compared by cosine similarity to two small sets of
// example messages — NEED examples and CHAT examples — embedded once per
// process and cached. "I haven't eaten since yesterday" shares no keyword
// with "need food" but means the same thing; "I'm freezing" needs shelter
// without saying the word "shelter". The embedding sees the meaning.
//
// Thresholds (calibrated 2026-11-26 — see calibrate_gate.mjs output in
// the test report; the numbers below are the calibrated values):
//   NEED_THRESHOLD  — needSim at/above this retrieves on its own.
//   MARGIN_THRESHOLD — needSim minus chatSim at/above this retrieves.
//   CHAT_THRESHOLD  — chatSim at/above this, with margin clearly negative,
//   CLEAR_MARGIN    — is the only skip path, and only when no keyword fired.
//
// If the embedding call itself fails (gateway down), the gate falls back
// to keywords only — and if neither signal can run, it does NOT search:
// the doubt default is no search. A gate failure must never trigger a
// search on its own.
import { embedText, embedTexts } from './rag.mjs';

// --- Example sets -----------------------------------------------------------
// Keep these small and plain: ordinary ways a person on the street asks
// for something, and ordinary ways they just talk. Bilingual (EN + ES).
export const NEED_EXAMPLES = [
  'I need a place to sleep tonight',
  'where can I get food',
  'I need money fast',
  "I haven't eaten since yesterday",
  "I'm freezing and have nowhere to go",
  'I need Narcan',
  'where is the nearest shelter',
  "I'm cold and have nowhere to sleep",
  'I need a free phone',
  'how do I apply for General Relief',
  'I lost my ID and I need a new one',
  'is there a shower near me',
  'necesito comida',
  'necesito un lugar para dormir esta noche',
  '¿dónde puedo conseguir ayuda con la renta?',
  'I need a bus pass to get to my appointment',
];

export const CHAT_EXAMPLES = [
  'hi, how are you',
  'tell me a joke',
  "I'm lonely, just talk to me",
  'I had a rough day',
  'just want someone to talk to',
  "what's up",
  'do you like music',
  'can we just chat for a bit',
  'hello',
  "I'm bored",
  'hola, ¿cómo estás?',
  'thanks for talking with me',
  'what is your favorite song',
  'I feel sad today',
  'tell me something funny',
  'good morning',
  'I could use a laugh',
  'I need cheering up',
];

// Calibrated 2026-11-26 against 28 probe messages (see test_gate.mjs
// for the full table). What the numbers showed:
//   - The MARGIN (needSim minus chatSim) is the signal. Every NEED probe
//     scored margin >= +0.066; every CHAT probe scored margin <= -0.076.
//     The gap is wide and centered near zero.
//   - The ABSOLUTE needSim does NOT discriminate and is deliberately NOT
//     a decision input: short chat messages score high on it anyway
//     ("hi" 0.607, "just want someone to talk to" 0.595, "I need a good
//     laugh" 0.553 — all above 0.55 while clearly chat-leaning). An
//     absolute need threshold would have retrieved all of those.
//   - Thresholds sit inside the observed gap: retrieve at adjusted
//     margin >= +0.05, skip at adjusted margin <= -0.05 with chatSim
//     >= 0.55, and the band in between (-0.05, +0.05) is doubt, which
//     skips. "I'm tired" (margin -0.145, chatSim 0.740) skips: it is
//     venting with no request, per the gate's job; a follow-up need
//     retrieves then.
export const MARGIN_THRESHOLD = 0.05;
export const CHAT_THRESHOLD = 0.55;
export const CLEAR_MARGIN = 0.05;
// The keyword aid: small on purpose. It can only strengthen a semantic
// read that ALREADY leans need (margin >= 0) — it can never flip a
// chat-leaning message, and it is smaller than CLEAR_MARGIN, so even if
// it were misapplied it could not push a clearly-chat message out of
// the skip zone. Keywords aid; they do not decide.
export const KEYWORD_BOOST = 0.03;

// --- Keyword signal (POSITIVE ONLY — can trigger, never veto) ---------------
// Need words, question forms, resource nouns, problem statements — EN + ES.
// These patterns are deliberately narrow: "how are you" must NOT fire
// (the question forms require "how do/can I", "where can/do I", etc.).
const KEYWORD_PATTERNS = [
  // need / help / looking
  /\b(need|needs|needed|needing|help|please help|looking for|trying to (find|get)|tryin to|can you (help|find|tell)|could you|i want|i gotta|i have to find|i'm trying to|im trying to)\b/i,
  /\b(necesito|necesitas|ayuda|ayúdame|busco|quiero|puedes ayudarme)\b/i,
  // question forms that ask for something
  /\b(where (can|do|is|are|would)|how (do|can|would|should) (i|we|you)|how do i|is there (a|an|any)|are there (any|a)|do you know (where|how|if|of)|what (is|are|do|can) (the )?(nearest|closest)|which (shelter|place|clinic|bus))\b/i,
  /\b(dónde|donde|dónde (puedo|hay)|cómo (consigo|puedo|hago)|hay (un|una|algún))\b/i,
  // resource nouns
  /\b(shelter|food|meal|narcan|naloxone|bus|money|cash|phone|shower|laundry|clinic|doctor|housing|rent|job|work|benefits|calfresh|medi-cal|ebt|rehab|detox|hotel|motel|tent|blanket|appointment|case worker|211|overdose|emergency|crisis)\b/i,
  /\b(refugio|comida|dinero|efectivo|teléfono|ducha|clínica|vivienda|trabajo|empleo|beneficios|hotel|manta|carpa|cita)\b/i,
  // problem statements — a need stated as a fact, not a request
  /\b(i'?m (cold|hungry|freezing|homeless|scared|sick|hurt)|i have no|i don'?t have|i lost my|i ran out of|nowhere to (sleep|go|stay)|no place to|kicked out|haven'?t eaten|no money|no phone|no id|i'?m on the street)\b/i,
  /\b(tengo (hambre|frío|frio|miedo)|no tengo (dinero|comida|teléfono|nada)|no he comido|me quedé sin|no tengo dónde|estoy en la calle)\b/i,
];

/** Keyword check only (pure, no embedding). Returns { matched, signals }. */
export function keywordSignals(message) {
  const text = String(message ?? '');
  const signals = [];
  for (const re of KEYWORD_PATTERNS) {
    const m = text.match(re);
    if (m) signals.push(m[0].toLowerCase());
  }
  return { matched: signals.length > 0, signals };
}

/** Cosine similarity between two vectors. */
export function cosineSimilarity(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

// Mean of the top-k similarities — steadier than a single nearest
// example, which one odd prototype can dominate.
function meanTopK(sims, k = 3) {
  const sorted = [...sims].sort((a, b) => b - a);
  const top = sorted.slice(0, Math.min(k, sorted.length));
  return top.length ? top.reduce((s, v) => s + v, 0) / top.length : 0;
}

// Prototype embeddings, cached per process (embedded once, in one
// batched gateway call, on first use).
let prototypes = null;
export async function ensurePrototypes(env = null, embedFn = null) {
  if (prototypes) return prototypes;
  const all = [...NEED_EXAMPLES, ...CHAT_EXAMPLES];
  let vecs;
  if (embedFn) {
    // Single-text embedder (the test stub shape): one call per example.
    vecs = [];
    for (const t of all) vecs.push(await embedFn(t, env));
  } else {
    // Real path: one batched gateway call for all examples.
    vecs = await embedTexts(all, env);
  }
  prototypes = {
    need: vecs.slice(0, NEED_EXAMPLES.length),
    chat: vecs.slice(NEED_EXAMPLES.length),
  };
  return prototypes;
}

/** For tests: clear the cached prototypes (forces a re-embed). */
export function resetPrototypes() {
  prototypes = null;
}

/**
 * Semantic score only: embed the message and compare it to the NEED and
 * CHAT example sets. Returns { needSim, chatSim, margin }.
 * @param {string} message
 * @param {object} [opts] - { env, embedFn } — embedFn(text, env) -> vector
 */
export async function semanticScore(message, { env = null, embedFn = null } = {}) {
  const protos = await ensurePrototypes(env, embedFn ?? null);
  const embed = embedFn ?? embedText;
  const vec = await embed(String(message), env);
  const needSims = protos.need.map((p) => cosineSimilarity(vec, p));
  const chatSims = protos.chat.map((p) => cosineSimilarity(vec, p));
  const needSim = meanTopK(needSims, 3);
  const chatSim = meanTopK(chatSims, 3);
  return { needSim, chatSim, margin: needSim - chatSim, embedding: vec };
}

/**
 * The gate. Decide whether a message calls for retrieval (RAG + Tavily)
 * or is plain conversation (no retrieval at all).
 *
 * @param {string} message - the user's message
 * @param {object} [opts] - { env, embedFn } — embedFn(text, env) -> vector,
 *   injectable for tests (defaults to the real gateway embedding)
 * @returns {Promise<{retrieve: boolean, reason: string,
 *   semantic: {needSim, chatSim, margin, decision} | null,
 *   keyword: {matched: boolean, signals: string[]},
 *   queryEmbedding: number[] | null}>} — queryEmbedding is the message's
 *   embedding from the semantic side, so the caller can hand it to
 *   retrieveRag() instead of embedding the message a second time.
 *   reason is one of: 'blank' | 'semantic-need' | 'semantic-chat' |
 *   'doubt-skip' | 'gate-error-fallback'. The keyword contribution
 *   is reported in the returned `keyword.boost` (0 or KEYWORD_BOOST) and
 *   `semantic.adjustedMargin` — it aids the score, it never decides.
 */
export async function needsRetrieval(message, { env = null, embedFn = null } = {}) {
  const text = String(message ?? '').trim();
  if (!text) {
    return {
      retrieve: false,
      reason: 'blank',
      semantic: null,
      keyword: { matched: false, signals: [] },
      queryEmbedding: null,
    };
  }
  const keyword = keywordSignals(text);
  let semantic = null;
  try {
    semantic = await semanticScore(text, { env, embedFn });
  } catch (e) {
    // The embedding side failed (gateway down, no token). Fall back to
    // keywords only — and if nothing can decide, do NOT search: the
    // doubt default is no search. A gate failure must never trigger a
    // search on its own.
    return {
      retrieve: false,
      reason: 'gate-error-fallback',
      semantic: null,
      keyword,
      queryEmbedding: null,
      error: String(e?.message ?? e).slice(0, 200),
    };
  }

  // SEMANTIC DECIDES. The keyword contribution is an aid only: a small
  // boost to the margin, applied ONLY when the semantic side already
  // leans need (margin >= 0) — i.e. the keyword agrees with the semantic
  // read. When the semantic side leans chat, a need-word gets NO boost:
  // "I need a good laugh" stays chat, and the keyword cannot force it.
  // Keywords absent never block (no boost, semantic decides alone), and
  // keywords never veto a retrieval the semantic side wants.
  const keywordBoost = keyword.matched && semantic.margin >= 0 ? KEYWORD_BOOST : 0;
  const adjustedMargin = semantic.margin + keywordBoost;
  const decision = {
    ...semantic,
    keywordBoost,
    adjustedMargin,
    decision:
      adjustedMargin >= MARGIN_THRESHOLD
        ? 'need'
        : semantic.chatSim >= CHAT_THRESHOLD && adjustedMargin <= -CLEAR_MARGIN
          ? 'chat'
          : 'undecided',
  };

  if (decision.decision === 'need') {
    return { retrieve: true, reason: 'semantic-need', semantic: decision, keyword: { ...keyword, boost: keywordBoost }, queryEmbedding: semantic.embedding };
  }
  if (decision.decision === 'chat') {
    return { retrieve: false, reason: 'semantic-chat', semantic: decision, keyword: { ...keyword, boost: keywordBoost }, queryEmbedding: semantic.embedding };
  }
  return { retrieve: false, reason: 'doubt-skip', semantic: decision, keyword: { ...keyword, boost: keywordBoost }, queryEmbedding: semantic.embedding };
}
