// End-to-end test of piece 1 (unified identity) against the real Neon DB.
// Creates clearly-marked test accounts, verifies behavior, deletes them after.
// Never prints a phrase or a hash.
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
import { registerUser, loginUser, changePhrase, GENERIC_FAILURE } from './auth.mjs';

const env = {};
for (const line of fs.readFileSync('.env.local', 'utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0, i)] = line.slice(i + 1).replace(/^"|"$/g, '');
}
const sql = neon(env.DATABASE_URL);

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}

try {
  // Clean slate for test accounts.
  await sql`DELETE FROM users WHERE username LIKE 'test%'`;

  // 1. Register first "Test Person".
  const r1 = await registerUser(sql, { firstName: 'Test', lastName: 'Person', phrase: 'river stone morning', termsAccepted: true });
  check('register first Test Person', r1.ok && r1.user.username === 'test person', JSON.stringify(r1));

  // 2. Same name + middle initial A -> disambiguator with initial.
  const r2 = await registerUser(sql, { firstName: 'Test', lastName: 'Person', middleInitial: 'A', phrase: 'desert rain window', termsAccepted: true });
  check('duplicate name + middle initial -> test a person', r2.ok && r2.user.username === 'test a person', JSON.stringify(r2));

  // 3. Same name + same initial -> numeric disambiguator.
  const r3 = await registerUser(sql, { firstName: 'Test', lastName: 'Person', middleInitial: 'A', phrase: 'mountain coffee', termsAccepted: true });
  check('second duplicate -> test a person 2', r3.ok && r3.user.username === 'test a person 2', JSON.stringify(r3));

  // 4. Case-insensitive login.
  const l1 = await loginUser(sql, { username: 'TEST PERSON', phrase: 'river stone morning' });
  check('login with UPPERCASE username works', l1.ok && l1.user.username === 'test person', JSON.stringify(l1));

  // 4b. Space-insensitive login (Rose 2026-11-27): one word, any case.
  const l1b = await loginUser(sql, { username: 'testperson', phrase: 'river stone morning' });
  check('login with no space works', l1b.ok && l1b.user.username === 'test person', JSON.stringify(l1b));
  const l1c = await loginUser(sql, { username: 'TestPerson', phrase: 'river stone morning' });
  check('login with no space + mixed case works', l1c.ok && l1c.user.username === 'test person', JSON.stringify(l1c));

  // 5. Wrong phrase -> same generic message, no user info leaked.
  const l2 = await loginUser(sql, { username: 'test person', phrase: 'wrong phrase here' });
  check('wrong phrase -> generic failure', !l2.ok && l2.error === GENERIC_FAILURE, JSON.stringify(l2));

  // 6. Nonexistent username -> identical generic message (no enumeration).
  const l3 = await loginUser(sql, { username: 'nobody here', phrase: 'whatever phrase' });
  check('unknown username -> identical generic failure', !l3.ok && l3.error === GENERIC_FAILURE, JSON.stringify(l3));

  // 7. Phrase is hashed, never plaintext; Argon2id format.
  const rows = await sql`SELECT password_hash FROM users WHERE username = 'test person'`;
  const hash = rows[0]?.password_hash ?? '';
  check('stored hash is Argon2id, not the phrase', hash.startsWith('$argon2id$') && !hash.includes('river'), hash.slice(0, 20));

  // 8. Change phrase: old stops working, new works.
  const c1 = await changePhrase(sql, { userId: r1.user.id, currentPhrase: 'river stone morning', newPhrase: 'ocean pine evening' });
  check('change phrase succeeds', c1.ok, JSON.stringify(c1));
  const l4 = await loginUser(sql, { username: 'test person', phrase: 'river stone morning' });
  const l5 = await loginUser(sql, { username: 'test person', phrase: 'ocean pine evening' });
  check('old phrase fails after change', !l4.ok, JSON.stringify(l4));
  check('new phrase works after change', l5.ok, JSON.stringify(l5));

  // 9. Rate limiting: 5 consecutive wrong phrases lock the account.
  // (Account already has failures from steps 5/8; reset counter first.)
  await sql`UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE username = 'test a person'`;
  for (let i = 0; i < 5; i++) await loginUser(sql, { username: 'test a person', phrase: 'nope wrong' });
  const locked = await loginUser(sql, { username: 'test a person', phrase: 'desert rain window' });
  check('correct phrase still fails while locked (generic message)', !locked.ok && locked.error === GENERIC_FAILURE, JSON.stringify(locked));
  const lockRow = await sql`SELECT failed_attempts, locked_until FROM users WHERE username = 'test a person'`;
  check('lock recorded in DB', lockRow[0].failed_attempts >= 5 && !!lockRow[0].locked_until, JSON.stringify(lockRow[0]));
  // Unlock for cleanup verification.
  await sql`UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE username = 'test a person'`;
  const l6 = await loginUser(sql, { username: 'test a person', phrase: 'desert rain window' });
  check('login works again after lock cleared', l6.ok, JSON.stringify(l6));

  // 10. Too-short phrase rejected at registration.
  const r4 = await registerUser(sql, { firstName: 'Test', lastName: 'Short', phrase: 'abc', termsAccepted: true });
  check('short phrase rejected', !r4.ok, JSON.stringify(r4));
} finally {
  await sql`DELETE FROM users WHERE username LIKE 'test%'`;
  const left = await sql`SELECT count(*) FROM users WHERE username LIKE 'test%'`;
  console.log('test accounts remaining:', left[0].count);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
