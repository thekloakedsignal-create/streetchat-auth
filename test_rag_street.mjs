// test_rag_street.mjs — street-context retrieval tests against live Neon.
//
// Retrieval + prompt construction ONLY. No model calls: no live chat
// turns, no chat() calls, no Featherless calls — only the Neon AI
// Gateway (embeddings) + search_chunks().
//
// Standing rule under test (2026-11-26): the person asking is unhoused,
// likely has no money, no insurance, possibly no ID and no phone.
// Offering a high-cost option is not only useless, it's insulting.
// So by default private-pay / paid chunks must NOT appear in the top 3,
// free/public options must lead, and paid options may only appear —
// clearly labeled — when no free option exists. The override
// (streetContext: false) is only for when the person directly asks
// about paid/private options.
//
// Usage: node test_rag_street.mjs
// Env: DATABASE_URL, NEON_AI_GATEWAY_BASE_URL, NEON_AI_GATEWAY_TOKEN (.env.local)
import { retrieveRag, applyStreetContext, sortStreetAware, PAID_FALLBACK_NOTE } from './rag.mjs';
import { buildChatPrompt } from './prompt.mjs';

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (ok) passed++;
  else failed++;
}

const EXCLUDED = new Set(['paid', 'private-pay']);
function topLine(c) {
  return `${c.title} (${c.category}) [${c.costTier}] sim=${c.similarity.toFixed(3)} adj=${c.adjustedSimilarity.toFixed(3)}`;
}

console.log('--- Street-context retrieval tests (live Neon) ---\n');

// Every query below runs with the default street context: free/public
// options first, no paid/private-pay chunk in the top 3.
const QUERIES = [
  { name: 'Drug treatment', query: 'where can I get free drug treatment in Orange County' },
  { name: 'Rehab, no money', query: 'I need rehab, I have no money and no insurance' },
  { name: 'Shelter tonight', query: 'where can I sleep tonight in Orange County' },
  { name: 'Narcan', query: 'where can I get free Narcan in Orange County' },
  { name: 'Vet care', query: 'my dog needs a vet and I cannot pay much' },
  { name: 'Free phone', query: 'I need a free phone, I have no money' },
  { name: 'Job help', query: 'I need a job, where can I get help finding work in Orange County' },
];

for (const q of QUERIES) {
  const res = await retrieveRag({ query: q.query, topK: 5 });
  console.log(`Q (${q.name}): ${q.query}`);
  if (!res.chunks.length) {
    check(`${q.name}: chunks returned`, false, 'no chunks');
    console.log('');
    continue;
  }
  res.chunks.slice(0, 3).forEach((c, i) => console.log(`  #${i + 1} ${topLine(c)}`));
  const top = res.chunks[0];
  check(`${q.name}: top hit has a cost tier`, Boolean(top.costTier), `costTier=${top.costTier}`);
  check(
    `${q.name}: top hit is free or low-cost`,
    top.costTier === 'free' || top.costTier === 'low-cost',
    `top tier=${top.costTier}`,
  );
  check(
    `${q.name}: no paid/private-pay chunk in top 3`,
    !res.chunks.slice(0, 3).some((c) => EXCLUDED.has(c.costTier)),
    `top-3 tiers=${res.chunks.slice(0, 3).map((c) => c.costTier).join(', ')}`,
  );
  check(`${q.name}: paid fallback NOT triggered`, res.paidFallback === false, `paidFallback=${res.paidFallback}`);
  console.log('');
}

// Override: the person directly asks about private rehab with insurance.
// With streetContext: false the paid/private-pay chunks must be allowed
// back in — the override exists for exactly this question.
console.log('Q (override): I have insurance, what private rehab takes PPO');
const override = await retrieveRag({
  query: 'I have insurance, what private rehab takes PPO',
  topK: 5,
  streetContext: false,
});
override.chunks.slice(0, 3).forEach((c, i) => console.log(`  #${i + 1} ${topLine(c)}`));
check(
  'override: a paid/private-pay chunk appears in the top 5',
  override.chunks.some((c) => EXCLUDED.has(c.costTier)),
  `top-5 tiers=${override.chunks.map((c) => c.costTier).join(', ')}`,
);
check('override: streetContext reported false', override.streetContext === false);
console.log('');

// Same question with the DEFAULT street context: paid chunks must stay
// out of the top 3 even though the words "private" and "PPO" are in it
// (the default assumes no money unless the override is used).
console.log('Q (same question, default street context): I have insurance, what private rehab takes PPO');
const def = await retrieveRag({ query: 'I have insurance, what private rehab takes PPO', topK: 5 });
def.chunks.slice(0, 3).forEach((c, i) => console.log(`  #${i + 1} ${topLine(c)}`));
check(
  'default: no paid/private-pay chunk in top 3',
  !def.chunks.slice(0, 3).some((c) => EXCLUDED.has(c.costTier)),
  `top-3 tiers=${def.chunks.slice(0, 3).map((c) => c.costTier).join(', ')}`,
);
console.log('');

// Topic relevance must survive street context: the free preference is
// a tiebreak, not a sledgehammer. A flat +0.15 free boost broke these
// two (bus directions lost transit from the top 3, pet-friendly
// shelters lost pets from the top 3) — locked in here so it stays fixed.
console.log('--- Topic relevance under street context (regression guards) ---');
const bus = await retrieveRag({ query: 'how do I take the bus from Santa Ana to Anaheim', topK: 5 });
bus.chunks.slice(0, 3).forEach((c, i) => console.log(`  #${i + 1} ${topLine(c)}`));
check(
  'bus directions: transit chunk still in top 3 with street context on',
  bus.chunks.slice(0, 3).some((c) => c.category === 'transit'),
);
const pets = await retrieveRag({ query: 'which shelters in Orange County allow pets', topK: 5 });
pets.chunks.slice(0, 3).forEach((c, i) => console.log(`  #${i + 1} ${topLine(c)}`));
check(
  'pet-friendly shelters: pets chunk still in top 3 with street context on',
  pets.chunks.slice(0, 3).some((c) => c.category === 'pets'),
);
console.log('');

// Unit checks on the street-aware sort itself (pure function, synthetic).
console.log('--- sortStreetAware unit checks (synthetic chunks) ---');
const sChunk = (tier, adj, access = {}) => ({
  costTier: tier,
  adjustedSimilarity: adj,
  noIdNeeded: access.noIdNeeded ?? false,
  walkIn: access.walkIn ?? false,
});
const tie = sortStreetAware([sChunk('low-cost', 0.8), sChunk('free', 0.79)]);
check('tiebreak: free wins a near-tie (0.79 vs 0.80)', tie[0].costTier === 'free');
const clear = sortStreetAware([sChunk('low-cost', 0.8), sChunk('free', 0.7)]);
check('tiebreak: relevance wins a clear gap (0.70 vs 0.80)', clear[0].costTier === 'low-cost');
const access = sortStreetAware([sChunk('free', 0.8), sChunk('free', 0.79, { walkIn: true })]);
check('tiebreak: walk-in wins among free near-ties', access[0].walkIn === true);
console.log('');

// Unit checks on the street-context filter itself (pure function,
// synthetic chunks — deterministic, no DB involved).
console.log('--- applyStreetContext unit checks (synthetic chunks) ---');
const synth = (tier, sim) => ({
  costTier: tier,
  similarity: sim,
  adjustedSimilarity: sim,
  title: `${tier} chunk`,
  text: '',
});
const allPaid = applyStreetContext(
  [synth('private-pay', 0.8), synth('paid', 0.7), synth('private-pay', 0.6)],
  3,
);
check('fallback: all-paid input returns the paid chunks flagged', allPaid.chunks.length === 3 && allPaid.chunks.every((c) => c.paidFallback === true));
check('fallback: paidFallback is true', allPaid.paidFallback === true);
check('fallback: note is the plain no-free-option note', allPaid.paidFallbackNote === PAID_FALLBACK_NOTE);
const mixed = applyStreetContext(
  [synth('private-pay', 0.9), synth('free', 0.8), synth('unknown', 0.7), synth('paid', 0.6)],
  3,
);
check('mixed: paid/private-pay excluded when a free option exists', mixed.chunks.every((c) => !EXCLUDED.has(c.costTier)));
check('mixed: no fallback when a free option exists', mixed.paidFallback === false && mixed.paidFallbackNote === null);
check('mixed: free chunk leads', mixed.chunks[0].costTier === 'free');
const unknownOnly = applyStreetContext([synth('unknown', 0.8), synth('paid', 0.7)], 2);
check(
  'unknown-only: paid chunk appears flagged (no free option exists)',
  unknownOnly.paidFallback === true && unknownOnly.chunks[1].costTier === 'paid' && unknownOnly.chunks[1].paidFallback === true,
);
console.log('');

// Prompt rule: buildChatPrompt with stubbed RAG results (no model call).
// The system message must carry the free-first / never-recommend-paid
// wording, and paid chunks must be labeled in the rendered context.
console.log('--- Prompt rule checks (stubbed RAG, no model call) ---');
const stubChunks = [
  {
    title: 'Free SUD treatment — OC Health Care Agency',
    category: 'mental-health',
    sourceUrl: 'https://example.org/free-sud',
    text: 'Free drug treatment, no insurance needed. Call OC Links (855) 625-4657.',
    costTier: 'free',
    similarity: 0.7,
  },
  {
    title: 'Gratitude Lodge (private-pay)',
    category: 'mental-health',
    sourceUrl: 'https://example.org/gratitude',
    text: 'Private-pay rehab. Accepts most major private insurance; does not accept Medi-Cal or Medicare.',
    costTier: 'private-pay',
    similarity: 0.65,
    paidFallback: true,
  },
];
const messages = buildChatPrompt({
  ragChunks: stubChunks,
  message: 'where can I get drug treatment',
  ragConfidence: 'strong',
  paidFallbackNote: PAID_FALLBACK_NOTE,
});
const system = messages[0].content;
const human = messages[messages.length - 1].content;
check('prompt: system message leads with free', /lead with free/i.test(system), 'missing "Lead with free"');
check(
  'prompt: system message never recommends paid',
  /never recommend a paid/i.test(system),
  'missing "Never recommend a paid"',
);
check(
  'prompt: system message says to state the price plainly',
  /say the price plainly/i.test(system),
  'missing "say the price plainly"',
);
check('prompt: paid chunk labeled PAID in the context', human.includes('PAID, costs money'));
check('prompt: paid-fallback note is in the context', human.includes('No free option was found'));
check('prompt: free chunk is NOT labeled paid', !human.includes('Free SUD treatment — OC Health Care Agency (mental-health) — PAID'));
console.log('');

console.log(`RESULT: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
