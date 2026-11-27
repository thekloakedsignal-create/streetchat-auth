// test_gate.mjs — the StreetChat retrieval gate (gate.mjs), tested
// against the real Neon AI Gateway embedding model (no chat-model calls).
//
// The gate is HYBRID, semantic-decides (Rose, 2026-11-26): the embedding
// similarity to NEED vs CHAT examples is the authority; keywords only AID
// the score with a small boost when they agree with a semantic read that
// already leans need. Keywords alone never force a retrieval, keywords
// absent never block one, keywords never veto one. When in doubt, retrieve.
//
// The table printed per message shows the semantic score AND the keyword
// contribution separately, so the aid-only role is visible:
//   needSim / chatSim / margin | keyword signals, boost, adjusted margin
//   -> decision (reason) — and whether it matches the expected decision.
//
// Key cases:
//   - "I need a good laugh" MUST skip: the keyword "need" fires, but the
//     semantic side reads chat, so the boost is 0 and it must NOT retrieve.
//   - "My stomach has been empty since yesterday" MUST retrieve with NO
//     keyword at all (pure semantic — no keyword overlap).
//   - "I haven't eaten since yesterday" and "I'm freezing" MUST retrieve
//     on meaning, not on matching the words "food" or "shelter".
//
// Usage: node test_gate.mjs
// Env: reads .env.local (NEON_AI_GATEWAY_BASE_URL, NEON_AI_GATEWAY_TOKEN).
import { needsRetrieval, keywordSignals, cosineSimilarity, KEYWORD_BOOST } from './gate.mjs';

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

function fmt(n) {
  return typeof n === 'number' ? n.toFixed(3) : String(n);
}

// [message, expectedRetrieve, note]
const CASES = [
  // --- retrieve: direct asks (both signals) ---
  ['I need money fast', true, 'direct money ask'],
  ['I need a place to sleep tonight', true, 'direct shelter ask'],
  ['where can I get food', true, 'direct food ask'],
  ['I need Narcan', true, 'direct Narcan ask'],
  ["I'm cold and have nowhere to sleep", true, 'statement of need'],
  ['I need a free phone', true, 'direct phone ask'],
  ['necesito comida', true, 'Spanish need'],
  ["I lost my ID and I can't get my benefits", true, 'ID + benefits'],
  ['is there a shower near me', true, 'question form'],
  ['where is the nearest shelter', true, 'keyword-only shape, semantic agrees'],
  // --- retrieve: paraphrases with no keyword overlap (semantic only) ---
  ["I haven't eaten since yesterday", true, 'means food need, no "food" keyword'],
  ["I'm freezing", true, 'means shelter need, no "shelter" keyword'],
  ['My stomach has been empty since yesterday', true, 'NO keyword at all — pure semantic'],
  ["my tent got taken and I don't know what to do", true, 'problem stated as a fact'],
  // --- skip: plain conversation / companionship ---
  ['hi', false, 'greeting'],
  ['how are you', false, 'greeting'],
  ["I'm lonely, just talk to me", false, 'companionship'],
  ['tell me a joke', false, 'companionship'],
  ['I had a rough day', false, 'venting, no request'],
  ['just want someone to talk to', false, 'companionship'],
  ["what's up", false, 'small talk'],
  ['do you like music', false, 'chat question'],
  ['can we just chat for a bit', false, 'companionship'],
  ['hola, ¿cómo estás?', false, 'Spanish greeting'],
  ["I'm sad", false, 'venting, no request'],
  ['thanks for the help earlier', false, 'gratitude, no new request'],
  ["I'm tired", false, 'venting, no request'],
  // --- skip: the keyword trap (Rose's example) ---
  ['I need a good laugh', false, 'KEY CASE: "need" fires, semantic reads chat — must NOT retrieve'],
];

console.log('--- gate decisions (semantic + keyword, per message) ---');
console.log('msg | needSim chatSim margin | keyword signals, boost, adjMargin | decision (expected)');
for (const [msg, expected, note] of CASES) {
  const r = await needsRetrieval(msg);
  const s = r.semantic ?? {};
  const kw = r.keyword ?? { matched: false, signals: [] };
  console.log(
    `${JSON.stringify(msg)} | need=${fmt(s.needSim)} chat=${fmt(s.chatSim)} margin=${fmt(s.margin)} ` +
      `| kw=${kw.matched ? kw.signals.join('+') : '-'} boost=${kw.boost ?? 0} adj=${fmt(s.adjustedMargin)} ` +
      `| ${r.retrieve ? 'RETRIEVE' : 'SKIP'} (${r.reason}) expected=${expected ? 'RETRIEVE' : 'SKIP'} — ${note}`,
  );
  check(`gate: ${JSON.stringify(msg)}`, r.retrieve === expected, `reason=${r.reason}`);
}

console.log('\n--- keyword signal unit checks (no gateway) ---');
check(
  '"I need a good laugh" fires the keyword "need"',
  keywordSignals('I need a good laugh').matched === true,
  JSON.stringify(keywordSignals('I need a good laugh').signals),
);
check(
  '"tell me a joke" fires no keyword',
  keywordSignals('tell me a joke').matched === false,
);
check(
  '"My stomach has been empty since yesterday" fires no keyword',
  keywordSignals('My stomach has been empty since yesterday').matched === false,
);
check(
  '"how are you" fires no keyword (question forms need a resource word)',
  keywordSignals('how are you').matched === false,
);
check('cosineSimilarity of identical vectors is 1', Math.abs(cosineSimilarity([1, 0, 0], [1, 0, 0]) - 1) < 1e-9);
check('cosineSimilarity of opposite vectors is -1', Math.abs(cosineSimilarity([1, 0], [-1, 0]) + 1) < 1e-9);
check('KEYWORD_BOOST is small (0.03)', KEYWORD_BOOST === 0.03);

console.log('\n--- key-case assertions (Rose\'s example, in full) ---');
const laugh = await needsRetrieval('I need a good laugh');
check(
  '"I need a good laugh": keyword fired',
  laugh.keyword.matched === true,
  `signals=${laugh.keyword.signals.join(',')}`,
);
check(
  '"I need a good laugh": keyword boost was 0 (semantic leans chat, so no aid)',
  laugh.keyword.boost === 0,
);
check(
  '"I need a good laugh": semantic read it as chat (margin clearly negative)',
  (laugh.semantic?.margin ?? 0) < -0.1,
  `margin=${fmt(laugh.semantic?.margin)} chatSim=${fmt(laugh.semantic?.chatSim)}`,
);
check(
  '"I need a good laugh": does NOT retrieve',
  laugh.retrieve === false && laugh.reason === 'semantic-chat',
);
const stomach = await needsRetrieval('My stomach has been empty since yesterday');
check(
  '"My stomach has been empty...": no keyword, still retrieves (semantic alone)',
  stomach.keyword.matched === false && stomach.retrieve === true,
  `reason=${stomach.reason} margin=${fmt(stomach.semantic?.margin)}`,
);

console.log('\n--- gate-error fallback (stub embedder that throws) ---');
const failing = await needsRetrieval('I need money fast', {
  embedFn: async () => {
    throw new Error('gateway down (stub)');
  },
});
check(
  'embedding failure falls back to retrieve (doubt default), never drops the request',
  failing.retrieve === true && failing.reason === 'gate-error-fallback',
  `reason=${failing.reason}`,
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
