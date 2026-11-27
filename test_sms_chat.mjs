// Tests for Piece 3: chat() wired into the SMS reply path (sms.mjs),
// against the real Neon DB. Direct handleIncomingSms calls only —
// NO real SMS is ever sent (no transport at all in this file).
// NO live model calls: everything uses stub chat functions. The live
// turn (real chat(), Narcan question) is ready to run when Rose says so,
// but is NOT in this file. Test phone is in the fictional 555 range.
// Never prints a phrase, a token, or a secret.
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import {
  handleIncomingSms, splitSms,
  SMS_GREETING, SMS_PHRASE_PROMPT, SMS_HELP, SMS_LOGGED_OUT, loggedInReply,
} from './sms.mjs';
import { registerUser } from './auth.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);

const PHONE = '+15550004444';
const FIRST = 'Test';
const LAST = 'Smschat';
const PHRASE = 'maple quiet harbor';

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}

// Stub chat: records calls, returns a configurable reply, can throw.
let stubReply = 'stubbed chat reply';
let stubShouldThrow = false;
const stubCalls = [];
async function stubChat({ userId, message }) {
  stubCalls.push({ userId, message });
  if (stubShouldThrow) throw new Error('stub boom');
  return { reply: stubReply, sources: [] };
}

const LONG_REPLY = ('You can get free Narcan at many Orange County pharmacies and community sites. ').repeat(5).trim();
const VERY_LONG_REPLY = ('You can get free Narcan at many Orange County pharmacies and community sites. ').repeat(12).trim();

let userId = null;
try {
  // Clean slate.
  await sql`DELETE FROM users WHERE username LIKE 'test smschat%'`;
  await sql`DELETE FROM sessions WHERE channel_key = ${PHONE}`;
  await sql`DELETE FROM sms_conversations WHERE phone_number = ${PHONE}`;

  const reg = await registerUser(sql, { firstName: FIRST, lastName: LAST, phrase: PHRASE, termsAccepted: true });
  check('register test sms-chat user', reg.ok && reg.user.username === 'test smschat', JSON.stringify(reg));
  userId = reg.user?.id;

  const sms = (text, opts = {}) => handleIncomingSms(sql, { sender: PHONE, text }, opts);

  // --- Login flow (unchanged behavior) ---
  const g = await sms('hello', { chatFn: stubChat });
  check('first message -> greeting', g.reply === SMS_GREETING, JSON.stringify(g));
  const p = await sms('Test Smschat', { chatFn: stubChat });
  check('username -> phrase prompt', p.reply === SMS_PHRASE_PROMPT, JSON.stringify(p));
  const l = await sms(PHRASE, { chatFn: stubChat });
  check('correct phrase -> logged-in reply', l.reply === loggedInReply('Test Smschat'), JSON.stringify(l));
  check('login flow never called chatFn', stubCalls.length === 0, `calls=${stubCalls.length}`);

  // --- Logged-in chat via stub ---
  const q = 'where can I get Narcan?';
  const ans = await sms(q, { chatFn: stubChat });
  check('logged-in message -> stub reply', ans.reply === 'stubbed chat reply', JSON.stringify(ans));
  check('chat reply carries segments, userId, chatted: true',
    Array.isArray(ans.segments) && ans.userId === userId && ans.chatted === true,
    JSON.stringify({ segments: ans.segments, userId: ans.userId, chatted: ans.chatted }));
  check('chatFn received the right userId and message',
    stubCalls.length === 1 && stubCalls[0].userId === userId && stubCalls[0].message === q,
    JSON.stringify(stubCalls));

  // --- Long reply: segment splitting ---
  stubReply = LONG_REPLY;
  const long = await sms('tell me more about Narcan', { chatFn: stubChat });
  check('long reply text returned intact', long.reply === LONG_REPLY, `len=${long.reply?.length}`);
  check('long reply split into >1 segment', long.segments.length > 1, `segments=${long.segments.length}`);
  check('every segment is at most 150 chars',
    long.segments.every((s) => s.length <= 150),
    JSON.stringify(long.segments.map((s) => s.length)));
  check('rejoining segments reproduces the reply text',
    long.segments.join('') === LONG_REPLY);

  // --- Very long reply: capped at 5 segments with the suffix ---
  stubReply = VERY_LONG_REPLY;
  const veryLong = await sms('tell me everything about Narcan', { chatFn: stubChat });
  check('very long reply capped at 5 segments', veryLong.segments.length === 5, `segments=${veryLong.segments.length}`);
  check('every capped segment is at most 150 chars',
    veryLong.segments.every((s) => s.length <= 150),
    JSON.stringify(veryLong.segments.map((s) => s.length)));
  check('last capped segment ends with the web suffix',
    veryLong.segments[4].endsWith('… (more on the web)'), JSON.stringify(veryLong.segments[4]));

  // --- splitSms unit checks (no DB) ---
  check('splitSms short text -> one segment', JSON.stringify(splitSms('hello')) === JSON.stringify(['hello']));
  check('splitSms empty text -> no segments', splitSms('').length === 0 && splitSms(null).length === 0);

  // --- Chat error -> generic sorry, chatted: false ---
  stubShouldThrow = true;
  const errAns = await sms('will this break?', { chatFn: stubChat });
  check('chat error -> sorry fallback reply',
    errAns.reply === 'Sorry — I hit a problem answering that. Try again in a bit.', JSON.stringify(errAns));
  check('chat error -> chatted: false', errAns.chatted === false, JSON.stringify(errAns));
  stubShouldThrow = false;

  // --- Live turn: NOT run here. Rose: build first, no live model test
  // turns until she says so. The live turn (real chat(), Narcan question,
  // assert the reply mentions Narcan) is ready to add back when told. ---

  // --- HELP / STATUS / LOGOUT still work after the change ---
  const hp = await sms('HELP', { chatFn: stubChat });
  check('HELP while logged in', hp.reply === SMS_HELP, JSON.stringify(hp));
  const st = await sms('STATUS', { chatFn: stubChat });
  check('STATUS while logged in', st.reply === "You're logged in as Test Smschat.", JSON.stringify(st));
  const callsBeforeLogout = stubCalls.length;
  const lo = await sms('LOGOUT', { chatFn: stubChat });
  check('LOGOUT -> logged-out reply', lo.reply === SMS_LOGGED_OUT, JSON.stringify(lo));
  check('HELP/STATUS/LOGOUT did not call chatFn', stubCalls.length === callsBeforeLogout,
    `calls before=${callsBeforeLogout} after=${stubCalls.length}`);
  const afterLogout = await sql`SELECT count(*) FROM sessions WHERE channel_key = ${PHONE}`;
  check('session row gone after LOGOUT', Number(afterLogout[0].count) === 0);
  const again = await sms('hello', { chatFn: stubChat });
  check('message after logout starts login over (greeting)', again.reply === SMS_GREETING, JSON.stringify(again));
} finally {
  await sql`DELETE FROM users WHERE username LIKE 'test smschat%'`;
  await sql`DELETE FROM sessions WHERE channel_key = ${PHONE}`;
  await sql`DELETE FROM sms_conversations WHERE phone_number = ${PHONE}`;
  const leftUsers = await sql`SELECT count(*) FROM users WHERE username LIKE 'test smschat%'`;
  const leftSess = await sql`SELECT count(*) FROM sessions WHERE channel_key = ${PHONE}`;
  const leftConvo = await sql`SELECT count(*) FROM sms_conversations WHERE phone_number = ${PHONE}`;
  console.log('cleanup — test users:', leftUsers[0].count,
    '| test sessions:', leftSess[0].count,
    '| test conversations:', leftConvo[0].count);
  check('cleanup: 0 test users remain', Number(leftUsers[0].count) === 0);
  check('cleanup: 0 test sessions remain', Number(leftSess[0].count) === 0);
  check('cleanup: 0 test conversations remain', Number(leftConvo[0].count) === 0);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
