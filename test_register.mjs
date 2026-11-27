// End-to-end tests for account creation (onboarding) against the real
// server (started on a local port) and the real Neon DB:
// POST /api/auth/register and POST /api/auth/hint.
// Covers: valid registration creates the user + web session; phrase too
// short (<8) and too long (>20) rejected; missing terms acceptance
// rejected; hint question stored and returned; unknown username gets the
// same generic hint response (no enumeration); SMS opt-in fields stored
// when provided and null when skipped; a phone number without SMS consent
// is not stored; SMS consent without a phone number is rejected.
// No live model calls, no real SMS sends. Test accounts are deleted after.
// Never prints a phrase, a token, or a secret.
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { createServer } from './webhook.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}

const server = createServer({
  sql,
  sendSms: async () => ({ ok: true, batchId: 'test-batch' }),
  webhookSecret: env.TEXTBEE_WEBHOOK_SECRET,
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

async function req(method, path, { body = undefined, cookie = null } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${base}${path}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, json, text, setCookie: res.headers.get('set-cookie') };
}

async function userRow(username) {
  const rows = await sql`
    SELECT username, hint_question, terms_accepted_at, terms_version,
      phone_number, sms_consent_at
    FROM users WHERE username = ${username}`;
  return rows[0] ?? null;
}

try {
  await sql`DELETE FROM users WHERE username LIKE 'test%'`;

  // 1. Valid registration: user + session, hint and terms stored, SMS skipped.
  const r1 = await req('POST', '/api/auth/register', { body: {
    firstName: 'Test', lastName: 'Register', phrase: 'river stone morning',
    hintQuestion: 'What did we see by the river?',
    termsAccepted: true,
  } });
  check('valid registration returns 200 + user', r1.status === 200 && r1.json?.ok && r1.json?.user?.username === 'test register', JSON.stringify(r1.json));
  check('registration sets a session cookie', typeof r1.setCookie === 'string' && r1.setCookie.includes('streetchat_session='), String(r1.setCookie));
  const me1 = await req('GET', '/api/me', { cookie: r1.setCookie });
  check('session from registration works for /api/me', me1.status === 200 && me1.json?.user?.username === 'test register', JSON.stringify(me1.json));
  const row1 = await userRow('test register');
  check('hint question stored', row1?.hint_question === 'What did we see by the river?', JSON.stringify(row1));
  check('terms acceptance stored with version 2026-11-27', !!row1?.terms_accepted_at && row1?.terms_version === '2026-11-27', JSON.stringify(row1));
  check('SMS fields null when skipped', row1?.phone_number === null && row1?.sms_consent_at === null, JSON.stringify(row1));

  // 2. Hint endpoint returns the stored question.
  const h1 = await req('POST', '/api/auth/hint', { body: { username: 'TEST REGISTER' } });
  check('hint endpoint returns stored question (case-insensitive)', h1.status === 200 && h1.json?.hintQuestion === 'What did we see by the river?', JSON.stringify(h1.json));

  // 3. Phrase too short (<8) rejected.
  const r2 = await req('POST', '/api/auth/register', { body: {
    firstName: 'Test', lastName: 'Short', phrase: 'abc', termsAccepted: true,
  } });
  check('phrase too short rejected with plain error', r2.status === 400 && /8 to 20/.test(r2.json?.error ?? ''), JSON.stringify(r2.json));

  // 4. Phrase too long (>20) rejected.
  const r3 = await req('POST', '/api/auth/register', { body: {
    firstName: 'Test', lastName: 'Long', phrase: 'this phrase is definitely way too long', termsAccepted: true,
  } });
  check('phrase too long rejected with plain error', r3.status === 400 && /8 to 20/.test(r3.json?.error ?? ''), JSON.stringify(r3.json));

  // 5. Missing terms acceptance rejected.
  const r4 = await req('POST', '/api/auth/register', { body: {
    firstName: 'Test', lastName: 'Noterms', phrase: 'river stone morning',
  } });
  check('missing terms acceptance rejected', r4.status === 400 && /Terms of Service/.test(r4.json?.error ?? ''), JSON.stringify(r4.json));
  const r5 = await req('POST', '/api/auth/register', { body: {
    firstName: 'Test', lastName: 'Noterms', phrase: 'river stone morning', termsAccepted: false,
  } });
  check('termsAccepted false rejected', r5.status === 400, JSON.stringify(r5.json));
  const rowNoTerms = await userRow('test noterms');
  check('no account created without terms', rowNoTerms === null, JSON.stringify(rowNoTerms));

  // 6. Unknown username gets the generic hint response (no enumeration).
  const h2 = await req('POST', '/api/auth/hint', { body: { username: 'nobody here at all' } });
  check('unknown username -> 200, hintQuestion null', h2.status === 200 && h2.json?.ok === true && h2.json?.hintQuestion === null, JSON.stringify(h2.json));

  // 7. Account with no hint set also returns null.
  const r6 = await req('POST', '/api/auth/register', { body: {
    firstName: 'Test', lastName: 'Nohint', phrase: 'desert rain window', termsAccepted: true,
  } });
  check('registration without hint succeeds', r6.status === 200 && r6.json?.user?.username === 'test nohint', JSON.stringify(r6.json));
  const h3 = await req('POST', '/api/auth/hint', { body: { username: 'test nohint' } });
  check('account with no hint -> hintQuestion null (same shape as unknown)', h3.status === 200 && h3.json?.hintQuestion === null, JSON.stringify(h3.json));

  // 8. SMS opt-in: phone + consent stored together.
  const r7 = await req('POST', '/api/auth/register', { body: {
    firstName: 'Test', lastName: 'Smsok', phrase: 'mountain coffee',
    termsAccepted: true, phoneNumber: '+1 424-555-0100', smsConsent: true,
  } });
  check('registration with SMS opt-in succeeds', r7.status === 200 && r7.json?.user?.username === 'test smsok', JSON.stringify(r7.json));
  const row7 = await userRow('test smsok');
  check('phone and SMS consent time stored', row7?.phone_number === '+1 424-555-0100' && !!row7?.sms_consent_at, JSON.stringify(row7));

  // 9. Phone without SMS consent is not stored.
  const r8 = await req('POST', '/api/auth/register', { body: {
    firstName: 'Test', lastName: 'Phonenoconsent', phrase: 'ocean pine evening',
    termsAccepted: true, phoneNumber: '+1 424-555-0199',
  } });
  check('phone without consent still registers', r8.status === 200, JSON.stringify(r8.json));
  const row8 = await userRow('test phonenoconsent');
  check('phone not stored without SMS consent', row8?.phone_number === null && row8?.sms_consent_at === null, JSON.stringify(row8));

  // 10. SMS consent without a phone number is rejected.
  const r9 = await req('POST', '/api/auth/register', { body: {
    firstName: 'Test', lastName: 'Consentnophone', phrase: 'ocean pine evening',
    termsAccepted: true, smsConsent: true,
  } });
  check('SMS consent without phone rejected', r9.status === 400, JSON.stringify(r9.json));
  const row9 = await userRow('test consentnophone');
  check('no account created for SMS consent without phone', row9 === null, JSON.stringify(row9));
} finally {
  server.close();
  await sql`DELETE FROM users WHERE username LIKE 'test%'`;
  const left = await sql`SELECT count(*) FROM users WHERE username LIKE 'test%'`;
  console.log('test accounts remaining:', left[0].count);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
