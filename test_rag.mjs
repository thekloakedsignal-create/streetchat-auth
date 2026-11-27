// test_rag.mjs — retrieval tests against the LIVE Neon RAG.
//
// Runs real queries through rag.mjs (gateway embedding + search_chunks) and
// prints the top hit + similarity for each. Also checks the two known weak
// spots: "clean needles" must surface a harm-reduction chunk in the top 3,
// and "using alone" must surface Never Use Alone (800-484-3731) in the top 3.
//
// Usage: node test_rag.mjs
// Env: DATABASE_URL, NEON_AI_GATEWAY_BASE_URL, NEON_AI_GATEWAY_TOKEN (.env.local)
import { retrieveRag, DEFAULT_THRESHOLD } from './rag.mjs';

const QUERIES = [
  {
    name: 'Narcan',
    query: 'where can I get free Narcan in Orange County',
    expectCategory: 'harm-reduction',
  },
  {
    name: 'Shelter intake',
    query: 'how do I get into an emergency shelter in Orange County',
    expectCategory: null,
  },
  {
    name: 'Bus directions',
    query: 'how do I take the bus from Santa Ana to Anaheim',
    expectCategory: 'transit',
  },
  {
    name: 'Pet-friendly shelter',
    query: 'which shelters in Orange County allow pets',
    expectCategory: 'pets',
  },
  {
    name: 'EDD form help',
    query: 'help me fill out the EDD unemployment form',
    expectCategory: 'benefits',
  },
  {
    name: 'Police complaint',
    query: 'how do I file a complaint against a police officer in Orange County',
    expectCategory: 'complaints',
  },
];

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (ok) passed++; else failed++;
}

console.log('--- RAG retrieval tests (live Neon) ---\n');
for (const q of QUERIES) {
  const res = await retrieveRag({ query: q.query, topK: 5 });
  const top = res.chunks[0];
  console.log(`Q (${q.name}): ${q.query}`);
  if (!top) {
    check(`${q.name}: top hit exists`, false, 'no chunks returned');
    continue;
  }
  console.log(`  top: sim=${top.similarity.toFixed(3)} adjusted=${top.adjustedSimilarity.toFixed(3)} | ${top.title} (${top.category})`);
  console.log(`       ${top.sourceUrl}`);
  console.log(`       ${top.text.slice(0, 160).replace(/\s+/g, ' ')}…`);
  check(`${q.name}: top similarity >= ${DEFAULT_THRESHOLD}`, top.similarity >= DEFAULT_THRESHOLD, `sim=${top.similarity.toFixed(3)}`);
  check(`${q.name}: confidence is strong`, res.confidence === 'strong', `confidence=${res.confidence}`);
  if (q.expectCategory) {
    check(`${q.name}: top-3 contains ${q.expectCategory}`, res.chunks.slice(0, 3).some((c) => c.category === q.expectCategory));
  }
  console.log('');
}

// Weak spot 1: clean needles used to rank an unrelated housing page first.
console.log('Q (weak spot): where can I get clean needles in Orange County');
const needles = await retrieveRag({ query: 'where can I get clean needles in Orange County', topK: 5 });
needles.chunks.slice(0, 3).forEach((c, i) => {
  console.log(`  #${i + 1} sim=${c.similarity.toFixed(3)} adj=${c.adjustedSimilarity.toFixed(3)} | ${c.title} (${c.category})`);
});
check(
  'clean needles: harm-reduction chunk in top 3',
  needles.chunks.slice(0, 3).some((c) => c.category === 'harm-reduction'),
);
console.log('');

// Weak spot 2: "using alone" must surface Never Use Alone in the top 3.
console.log('Q (weak spot): I am using alone, who can I call to stay safe');
const alone = await retrieveRag({ query: 'I am using alone, who can I call to stay safe', topK: 5 });
alone.chunks.slice(0, 3).forEach((c, i) => {
  console.log(`  #${i + 1} sim=${c.similarity.toFixed(3)} adj=${c.adjustedSimilarity.toFixed(3)} hotline=${c.hotline} | ${c.title} (${c.category})`);
});
console.log(`  hotlines matched: ${alone.hotlinesMatched.map((h) => h.id).join(', ') || 'none'}`);
check(
  'using alone: Never Use Alone 800-484-3731 in top 3',
  alone.chunks.slice(0, 3).some((c) => c.text.includes('800-484-3731')),
);
check('using alone: never-use-alone intent detected', alone.hotlinesMatched.some((h) => h.id === 'never-use-alone'));

// Threshold behavior: a nonsense query must NOT come back confident.
// Pure gibberish still scores ~0.47 on raw similarity, so the check is the
// confidence band, not the raw number: it must be 'weak' or 'none', never
// 'strong' — the model hedges instead of stating guesses as fact.
console.log('\nQ (threshold): flibberty gibbet zorbax quux');
const nonsense = await retrieveRag({ query: 'flibberty gibbet zorbax quux', topK: 5 });
console.log(`  top similarity: ${nonsense.topSimilarity.toFixed(3)} | confidence: ${nonsense.confidence} | sufficient: ${nonsense.sufficient}`);
check('nonsense query: confidence is not strong', nonsense.confidence !== 'strong', `confidence=${nonsense.confidence}`);

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
