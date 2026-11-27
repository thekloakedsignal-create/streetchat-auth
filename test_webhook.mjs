// End-to-end tests for the TextBee webhook receiver + SMS login flow,
// against the real server (started on a local port) and the real Neon DB.
// Incoming SMS are simulated TextBee webhook payloads signed with the real
// signing scheme. Outbound SMS are captured by a fake transport — NO real
// SMS is ever sent. Test phone numbers are in the fictional 555 range.
// Test accounts are deleted afterward; the run verifies 0 remain.
// Never prints a phrase, a token, or a secret.
import crypto from 'node:crypto';
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { createServer } from './webhook.mjs';
import { registerUser, GENERIC_FAILURE } from './auth.mjs';
import {
  createSession, validateSession, revokeSession,
} from './sessions.mjs';
import {
  SMS_GREETING, SMS_PHRASE_PROMPT, SMS_HELP, SMS_LOGGED_OUT, loggedInReply,
} from './sms.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);
const SECRET = env.TEXTBEE_WEBHOOK_SECRET;
if (!SECRET) throw new Error('TEXTBEE_WEBHOOK_SECRET is required in .env.local');

const DEVICE_ID = '6b08d28696bbd64a70f31d14';
const PHONE_A = '+15550001111'; // full login flow
const PHONE_B = '+15550002222'; // unknown username
const PHONE_C = '+15550003333'; // wrong phrase
const PHONE_BAD = '+15550009999'; // bad-signature probe (must stay untouched)

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}

const sent = []; // captured outbound SMS: { to, message }
const server = createServer({
  sql,
  sendSms: async (to, message) => { sent.push({ to, message }); return { ok: true, batchId: 'test-batch' }; },
  webhookSecret: SECRET,
  // Stub chat so webhook tests stay fast and deterministic (no live model call).
  chatFn: async () => ({ reply: 'stubbed chat reply', sources: [] }),
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

function sign(t, rawBody, secret = SECRET) {
  return crypto.createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
}

async function postWebhook(payload, { t = Math.floor(Date.now() / 1000), secret = SECRET, header = null } = {}) {
  const raw = JSON.stringify(payload);
  const sig = header ?? `t=${t},v1=${sign(t, raw, secret)}`;
  const res = await fetch(`${base}/webhooks/textbee`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Textbee-Signature': sig },
    body: raw,
  });
  return { status: res.status, body: await res.text() };
}

let keySeq = 0;
function receivedPayload({ from, text, key = null }) {
  return {
    smsId: `test-sms-${++keySeq}`,
    message: text,
    deviceId: DEVICE_ID,
    webhookSubscriptionId: 'test-sub',
    webhookEvent: 'MESSAGE_RECEIVED',
    idempotencyKey: key ?? `test-key-${keySeq}`,
    sender: from,
    receivedAt: new Date().toISOString(),
  };
}

async function waitForSentCount(n, timeoutMs = 8000) {
  const start = Date.now();
  while (sent.length < n && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return sent.length;
}

// Send one simulated incoming SMS and wait for its reply to be captured.
// Returns the reply text (or null if none arrived in time).
async function sms(from, text, key = null) {
  const before = sent.length;
  const res = await postWebhook(receivedPayload({ from, text, key }));
  if (res.status !== 200) return { http: res.status, reply: null };
  await waitForSentCount(before + 1);
  const reply = sent[before] ?? null;
  return { http: res.status, reply: reply ? reply.message : null, to: reply ? reply.to : null };
}

async function loginFlow(phone, username, phrase) {
  const g = await sms(phone, 'hello');
  const p = await sms(phone, username);
  const l = await sms(phone, phrase);
  return { g, p, l };
}

try {
  // Clean slate.
  await sql`DELETE FROM users WHERE username LIKE 'test sms%'`;
  await sql`DELETE FROM sessions WHERE channel_key LIKE '+1555000%'`;
  await sql`DELETE FROM sms_conversations WHERE phone_number LIKE '+1555000%'`;
  await sql`DELETE FROM webhook_deliveries WHERE idempotency_key LIKE 'test-%'`;

  // --- HTTP layer ---
  const health = await fetch(`${base}/health`);
  check('GET /health returns ok', health.status === 200 && (await health.json()).ok === true);

  // --- Bad signatures are rejected and change nothing ---
  const badSig = await postWebhook(receivedPayload({ from: PHONE_BAD, text: 'hello' }), { secret: 'wrong-secret-value' });
  check('wrong signing secret -> 401', badSig.status === 401, `got ${badSig.status}`);
  const stale = await postWebhook(receivedPayload({ from: PHONE_BAD, text: 'hello' }), { t: Math.floor(Date.now() / 1000) - 400 });
  check('stale timestamp (>300s) -> 401', stale.status === 401, `got ${stale.status}`);
  const malformed = await postWebhook(receivedPayload({ from: PHONE_BAD, text: 'hello' }), { header: 'garbage' });
  check('malformed signature header -> 401', malformed.status === 401, `got ${malformed.status}`);
  const badRows = await sql`SELECT count(*) FROM sms_conversations WHERE phone_number = ${PHONE_BAD}`;
  check('rejected deliveries left no conversation state', Number(badRows[0].count) === 0);
  check('rejected deliveries sent no SMS', sent.length === 0);

  // --- Test users ---
  const u1 = await registerUser(sql, { firstName: 'Test', lastName: 'Smsuser', phrase: 'river stone morning', termsAccepted: true });
  check('register test sms user', u1.ok && u1.user.username === 'test smsuser', JSON.stringify(u1));
  const u2 = await registerUser(sql, { firstName: 'Test', lastName: 'Smssecond', phrase: 'desert rain window', termsAccepted: true });
  check('register second test sms user', u2.ok && u2.user.username === 'test smssecond', JSON.stringify(u2));

  // --- Full login flow (PHONE_A) ---
  const flow = await loginFlow(PHONE_A, 'Test Smsuser', 'river stone morning');
  check('first message -> greeting', flow.g.http === 200 && flow.g.reply === SMS_GREETING, JSON.stringify(flow.g));
  check('username -> phrase prompt', flow.p.reply === SMS_PHRASE_PROMPT, JSON.stringify(flow.p));
  check('correct phrase -> logged-in reply with display name',
    flow.l.reply === loggedInReply('Test Smsuser'), JSON.stringify(flow.l));
  check('reply went to the right number', flow.l.to === PHONE_A);
  const sessRows = await sql`
    SELECT user_id, channel, channel_key, token_hash FROM sessions
    WHERE channel_key = ${PHONE_A}`;
  check('SMS session row created in Neon', sessRows.length === 1 && sessRows[0].channel === 'sms', `rows=${sessRows.length}`);
  check('stored session hash is SHA-256 hex, not a token',
    /^[0-9a-f]{64}$/.test(sessRows[0]?.token_hash ?? ''));
  check('session belongs to the test user', sessRows[0]?.user_id === u1.user.id);
  const convoRows = await sql`SELECT count(*) FROM sms_conversations WHERE phone_number = ${PHONE_A}`;
  check('conversation state cleared after login', Number(convoRows[0].count) === 0);

  // --- Logged-in commands ---
  const st = await sms(PHONE_A, 'STATUS');
  check('STATUS while logged in', st.reply === "You're logged in as Test Smsuser.", JSON.stringify(st));
  const hp = await sms(PHONE_A, 'help');
  check('HELP (lowercase) works', hp.reply === SMS_HELP, JSON.stringify(hp));
  const other = await sms(PHONE_A, 'what is my housing plan?');
  check('other text while logged in -> stubbed chat reply', other.reply === 'stubbed chat reply', JSON.stringify(other));

  // --- LOGOUT revokes the session ---
  const lo = await sms(PHONE_A, 'LOGOUT');
  check('LOGOUT -> logged-out reply', lo.reply === SMS_LOGGED_OUT, JSON.stringify(lo));
  const afterLogout = await sql`SELECT count(*) FROM sessions WHERE channel_key = ${PHONE_A}`;
  check('session row gone after LOGOUT', Number(afterLogout[0].count) === 0);
  const again = await sms(PHONE_A, 'hello');
  check('message after logout starts login over (greeting)', again.reply === SMS_GREETING, JSON.stringify(again));

  // --- Anti-enumeration: unknown username vs wrong phrase ---
  const b1 = await sms(PHONE_B, 'hi');
  const b2 = await sms(PHONE_B, 'Nobody Here');
  const b3 = await sms(PHONE_B, 'some made up phrase');
  check('unknown username flow reaches phrase prompt', b1.reply === SMS_GREETING && b2.reply === SMS_PHRASE_PROMPT, JSON.stringify({ b1, b2 }));
  check('unknown username -> generic failure', b3.reply === GENERIC_FAILURE, JSON.stringify(b3));
  await sms(PHONE_C, 'hi');
  await sms(PHONE_C, 'Test Smssecond');
  const c3 = await sms(PHONE_C, 'wrong phrase here');
  check('wrong phrase -> generic failure', c3.reply === GENERIC_FAILURE, JSON.stringify(c3));
  check('unknown-username and wrong-phrase replies are identical', b3.reply === c3.reply);
  const bSess = await sql`SELECT count(*) FROM sessions WHERE channel_key IN (${PHONE_B}, ${PHONE_C})`;
  check('failed logins created no sessions', Number(bSess[0].count) === 0);

  // --- Expired session is rejected ---
  // (Clear the half-finished login row left by the earlier "hello" so the
  // re-login below starts clean — otherwise 'hello' would be read as a
  // username, which is correct behavior but not what this check tests.)
  await sql`DELETE FROM sms_conversations WHERE phone_number = ${PHONE_A}`;
  await loginFlow(PHONE_A, 'Test Smsuser', 'river stone morning');
  await sql`UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE channel_key = ${PHONE_A}`;
  const exp = await sms(PHONE_A, 'STATUS');
  check('expired session -> treated as logged out (greeting)', exp.reply === SMS_GREETING, JSON.stringify(exp));
  const expRows = await sql`SELECT count(*) FROM sessions WHERE channel_key = ${PHONE_A}`;
  check('expired session row deleted', Number(expRows[0].count) === 0);

  // --- SMS inactivity expiry (30 min) ---
  await sql`DELETE FROM sms_conversations WHERE phone_number = ${PHONE_A}`;
  await loginFlow(PHONE_A, 'Test Smsuser', 'river stone morning');
  await sql`UPDATE sessions SET last_seen_at = now() - interval '31 minutes' WHERE channel_key = ${PHONE_A}`;
  const idle = await sms(PHONE_A, 'STATUS');
  check('session idle 31 min -> treated as logged out (greeting)', idle.reply === SMS_GREETING, JSON.stringify(idle));
  const idleRows = await sql`SELECT count(*) FROM sessions WHERE channel_key = ${PHONE_A}`;
  check('inactive session row deleted', Number(idleRows[0].count) === 0);

  // --- Idempotency: same delivery twice is processed once ---
  // (Clear the pending-login row left by the inactivity check's greeting,
  // so this 'hello' is a fresh first message.)
  await sql`DELETE FROM sms_conversations WHERE phone_number = ${PHONE_A}`;
  const dupKey = 'test-key-duplicate-1';
  const beforeDup = sent.length;
  const d1 = await sms(PHONE_A, 'hello', dupKey);
  const d2 = await postWebhook(receivedPayload({ from: PHONE_A, text: 'hello', key: dupKey }));
  check('first duplicate delivery -> 200 + greeting', d1.http === 200 && d1.reply === SMS_GREETING, JSON.stringify(d1));
  check('second delivery with same idempotencyKey -> 200', d2.status === 200, `got ${d2.status}`);
  await new Promise((r) => setTimeout(r, 500));
  check('duplicate delivery produced no second reply', sent.length === beforeDup + 1, `sent=${sent.length} expected=${beforeDup + 1}`);

  // --- Non-MESSAGE_RECEIVED events are accepted and ignored ---
  const otherPayload = {
    smsId: 'test-sms-other', message: '', deviceId: DEVICE_ID,
    webhookSubscriptionId: 'test-sub', webhookEvent: 'MESSAGE_DELIVERED',
    idempotencyKey: 'test-key-other-1', smsBatchId: 'test-batch',
    status: 'delivered', recipient: PHONE_A, sentAt: new Date().toISOString(),
    deliveredAt: new Date().toISOString(),
  };
  const beforeOther = sent.length;
  const o = await postWebhook(otherPayload);
  await new Promise((r) => setTimeout(r, 300));
  check('MESSAGE_DELIVERED -> 200, no reply', o.status === 200 && sent.length === beforeOther, `status=${o.status} sent=${sent.length}`);

  // --- Direct session module checks ---
  const web = await createSession(sql, { userId: u1.user.id, channel: 'web', ttlSeconds: 3600 });
  const v1 = await validateSession(sql, web.token);
  check('web session validates', v1.ok && v1.session.userId === u1.user.id);
  check('validated session exposes no token material', v1.session && !('token' in v1.session) && !('tokenHash' in v1.session));
  const revoked = await revokeSession(sql, web.token);
  const v2 = await validateSession(sql, web.token);
  check('revoked web session no longer validates', revoked && !v2.ok);
  const short = await createSession(sql, { userId: u1.user.id, channel: 'sms', channelKey: PHONE_A, ttlSeconds: 1 });
  await new Promise((r) => setTimeout(r, 1500));
  const v3 = await validateSession(sql, short.token);
  check('1-second SMS session expired after wait', !v3.ok);
} finally {
  await sql`DELETE FROM users WHERE username LIKE 'test sms%'`;
  await sql`DELETE FROM sessions WHERE channel_key LIKE '+1555000%'`;
  await sql`DELETE FROM sms_conversations WHERE phone_number LIKE '+1555000%'`;
  await sql`DELETE FROM webhook_deliveries WHERE idempotency_key LIKE 'test-%'`;
  const leftUsers = await sql`SELECT count(*) FROM users WHERE username LIKE 'test sms%'`;
  const leftSess = await sql`SELECT count(*) FROM sessions WHERE channel_key LIKE '+1555000%'`;
  const leftConvo = await sql`SELECT count(*) FROM sms_conversations WHERE phone_number LIKE '+1555000%'`;
  const leftHooks = await sql`SELECT count(*) FROM webhook_deliveries WHERE idempotency_key LIKE 'test-%'`;
  console.log('cleanup — test users:', leftUsers[0].count,
    '| test sessions:', leftSess[0].count,
    '| test conversations:', leftConvo[0].count,
    '| test webhook keys:', leftHooks[0].count);
  server.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
