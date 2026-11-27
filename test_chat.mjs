// test_chat.mjs — chat() error path + (when the key lands) a live turn.
//
// Without FEATHERLESS_API_KEY / FEATHERLESS_MODEL, chat() must fail with a
// clear error naming the missing env var — and must NEVER return a fake
// reply. That is what this test checks today.
//
// When the Featherless key + model ID are set in .env.local, this same
// script does a real live turn and prints the reply + sources:
//   node test_chat.mjs "where can I get Narcan in Orange County?"
//
// Usage: node test_chat.mjs ["message"]
import { chat } from './chat.mjs';
import { modelAvailable } from './model.mjs';

const message = process.argv[2] || 'where can I get Narcan in Orange County?';

if (!modelAvailable()) {
  console.log('Featherless key/model NOT set — testing the error path (no fake reply allowed).\n');
  let threw = null;
  try {
    await chat({ message });
  } catch (e) {
    threw = e;
  }
  if (!threw) {
    console.log('FAIL: chat() returned a reply with no model configured. That must never happen.');
    process.exit(1);
  }
  console.log(`chat() threw: ${threw.message}`);
  const namesVar = /FEATHERLESS_API_KEY|FEATHERLESS_MODEL/.test(threw.message);
  console.log(`${namesVar ? 'PASS' : 'FAIL'}: error names the missing env var`);
  process.exit(namesVar ? 0 : 1);
}

console.log('Featherless key + model present — live turn.\n');
const out = await chat({ message });
console.log(`REPLY:\n${out.reply}\n`);
console.log('SOURCES:');
for (const s of out.sources) console.log(`  [${s.similarity.toFixed(3)}] ${s.title} (${s.category}) — ${s.sourceUrl}`);
console.log(`\njournal used: personal=${out.journalUsed.personal} general=${out.journalUsed.general} | sufficient=${out.sufficient} | top similarity=${out.topSimilarity.toFixed(3)} | retries=${out.retries ?? 0} | thinkingOnly=${out.thinkingOnly ?? false} | unverifiedNumbers=${(out.unverifiedNumbers ?? []).map((n) => n.shown).join(', ') || 'none'}`);
