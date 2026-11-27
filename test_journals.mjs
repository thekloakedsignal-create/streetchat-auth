// test_journals.mjs — dual-journal tests against the LIVE Neon DB.
//
// Creates two test users, writes a personal entry (user A), a general
// entry, and a personal entry (user B), then retrieves both channels by
// embedding and checks:
//   1. A's personal entry comes back in the personal channel for A.
//   2. The general entry comes back in the general channel.
//   3. B's personal entry is NEVER returned for A (per-user isolation).
//   4. The general entry contains no personal data from the test transcript
//      (guard check), and the guard flags a candidate that does.
//   5. summarizeToJournal() with the live model — only when
//      FEATHERLESS_API_KEY + FEATHERLESS_MODEL are set; otherwise SKIPPED
//      (live model call is blocked until Rose provides the key + model ID).
//
// Cleanup: all test journal rows and both test users are deleted, and the
// test verifies 0 remain. Nothing is written to the public RAG chunks.
//
// Usage: node test_journals.mjs
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { registerUser } from './auth.mjs';
import {
  writeJournalEntry,
  getJournalContext,
  summarizeToJournal,
  containsPersonalData,
} from './journals.mjs';
import { modelAvailable } from './model.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);

let passed = 0;
let failed = 0;
let skipped = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (ok) passed++; else failed++;
}
function skip(name, reason) {
  console.log(`  SKIP  ${name} — ${reason}`);
  skipped++;
}

console.log('--- Journal tests (live Neon) ---\n');

// --- setup: two test users -------------------------------------------------
const userA = await registerUser(sql, { firstName: 'Journal', lastName: 'Testalpha', phrase: 'test-phrase-1234', termsAccepted: true });
const userB = await registerUser(sql, { firstName: 'Journal', lastName: 'Testbeta', phrase: 'test-phrase-1234', termsAccepted: true });
if (!userA.ok || !userB.ok) {
  console.error('SETUP FAILED: could not create test users', userA, userB);
  process.exit(1);
}
const idA = userA.user.id;
const idB = userB.user.id;
console.log(`test users created: A=${userA.user.username} B=${userB.user.username}`);
const entryIds = [];

try {
  // --- write entries -------------------------------------------------------
  const personalA = await writeJournalEntry({
    userId: idA,
    entryText:
      'I talked with Journal today. He likes taking the bus in the morning because it gives him time to think, and he wants me to remember he prefers the 43 bus. He is working on getting his ID replaced.',
    entryType: 'session',
  });
  entryIds.push(personalA.id);
  console.log('personal entry A written:', personalA.id);

  // General entries carry facts, not numbers — phone numbers live in the
  // RAG, not in the journal. This entry deliberately has no phone number.
  const general = await writeJournalEntry({
    userId: null,
    entryText:
      'I learned that the OC Bus Wave pass caps at $4.50 a day, and youth 6 to 18 ride free with a pass. That is worth telling anyone who rides every day.',
    entryType: 'learning',
  });
  entryIds.push(general.id);
  console.log('general entry written:', general.id);

  const personalB = await writeJournalEntry({
    userId: idB,
    entryText:
      'I talked with Journal Testbeta today. She likes to draw in the evening and wants a quiet place to sketch. She asked me to remember she needs space when she is tired.',
    entryType: 'session',
  });
  entryIds.push(personalB.id);
  console.log('personal entry B written:', personalB.id);

  // --- retrieve for A ------------------------------------------------------
  const ctx = await getJournalContext({ userId: idA, queryText: 'bus morning ride', limit: 5 });
  console.log(`\nretrieved for A: personal=${ctx.personal.length} general=${ctx.general.length}`);
  for (const e of ctx.entries) {
    console.log(`  [${e.channel}] sim=${e.similarity.toFixed(3)} score=${e.score.toFixed(3)} | ${e.entryText.slice(0, 100)}…`);
  }
  check(
    "A's personal entry in personal channel",
    ctx.personal.some((e) => e.entryText.includes('43 bus')),
  );
  check(
    'general entry in general channel',
    ctx.general.some((e) => e.entryText.includes('Wave pass')),
  );
  check(
    "B's personal entry NEVER returned for A (isolation)",
    !ctx.entries.some((e) => e.entryText.includes('sketch')),
  );
  check('personal and general channels both labeled', ctx.personal.length >= 1 && ctx.general.length >= 1);

  // --- general-journal guard ----------------------------------------------
  const fakeTranscriptPhone = '714-555-0142';
  const candidateWithPersonal =
    `I learned the person likes the bus. Call them at ${fakeTranscriptPhone} to check in.`;
  check(
    'guard flags a general entry containing a personal phone number',
    containsPersonalData(candidateWithPersonal, ['Journal', 'Testalpha']),
  );
  check(
    'guard flags a general entry containing the person’s name',
    containsPersonalData('I learned Journal Testalpha rides the bus every day.', ['Journal', 'Testalpha']),
  );
  const storedGeneral = ctx.general.find((e) => e.entryText.includes('Wave pass'));
  check(
    'stored general entry contains no personal data',
    storedGeneral && !containsPersonalData(storedGeneral.entryText, ['Journal', 'Testalpha']) && !storedGeneral.entryText.includes(fakeTranscriptPhone),
  );

  // --- summarizeToJournal (live model only when the key exists) ------------
  if (!modelAvailable()) {
    skip('summarizeToJournal live model test', 'FEATHERLESS_API_KEY not set — live model call blocked until Rose provides it (model ID RoseG/StreetChat is set)');
  } else {
    console.log('\nFeatherless key + model present — running live summarize test…');
    const transcript = [
      { role: 'user', content: 'I need help with my EDD claim. The form is confusing and I keep putting it off.' },
      { role: 'assistant', content: 'We can go through it field by field. What part are you stuck on?' },
      { role: 'user', content: 'The part about my last job. I worked at a warehouse in Anaheim.' },
    ];
    const sum = await summarizeToJournal({ userId: idA, transcript, names: ['Journal', 'Testalpha'] });
    if (sum.personal) entryIds.push(sum.personal.id);
    if (sum.general) entryIds.push(sum.general.id);
    check('summarizeToJournal wrote a personal entry', Boolean(sum.personal?.id));
    console.log(`  personal: ${sum.personal ? sum.personal.id : 'none'}`);
    console.log(`  general: ${sum.general ? sum.general.id : `skipped (${sum.generalSkippedReason})`}`);
    if (sum.general) {
      const g = await sql.query('SELECT entry_text FROM journal_entries WHERE id = $1', [sum.general.id]);
      check('model-written general entry contains no personal data', !containsPersonalData(g[0].entry_text, ['Journal', 'Testalpha']));
    }
  }
} finally {
  // --- cleanup: every test row and both test users -------------------------
  if (entryIds.length) {
    await sql.query('DELETE FROM journal_entries WHERE id = ANY($1::uuid[])', [entryIds]);
  }
  await sql.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[idA, idB]]);
  const left = await sql.query(
    'SELECT (SELECT count(*) FROM journal_entries WHERE id = ANY($1::uuid[])) AS entries, (SELECT count(*) FROM users WHERE id = ANY($2::uuid[])) AS users',
    [entryIds, [idA, idB]],
  );
  console.log(`\ncleanup: ${left[0].entries} journal rows remain, ${left[0].users} test users remain`);
  check('cleanup: 0 test journal rows remain', Number(left[0].entries) === 0);
  check('cleanup: 0 test users remain', Number(left[0].users) === 0);
}

console.log(`\nRESULT: ${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
