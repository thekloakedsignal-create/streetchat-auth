// End-to-end tests for the StreetChat web server (Piece 1):
// POST /api/auth/login, POST /api/auth/logout, GET /api/me, POST /api/chat,
// plus the journaling hook after a chat turn and the menu-API mount —
// against the real server (started on a local port) and the real Neon DB.
// The model boundary is STUBBED (chatFn + summarizeFn): no live model
// calls, per Rose (build first, no live model tests yet). The live-turn
// version of the chat check is ready to add back when she says so.
// Outbound SMS are captured by a fake transport — NO real SMS is ever sent.
// The test account is deleted afterward; the run verifies 0 remain.
// Never prints a phrase, a token, or a secret.
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { createServer } from './webhook.mjs';
import { registerUser, GENERIC_FAILURE } from './auth.mjs';
import { revokeAllForUser } from './sessions.mjs';
import { writeJournalEntry, getJournalContext } from './journals.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}

const sent = []; // captured outbound SMS: { to, message }
// Stubbed model boundary — no live model calls in this test (Rose: build
// first, no live model tests yet). The stub chat records its args so the
// test can assert the endpoint wired the user/message through; the stub
// journaler writes a fixed personal entry so the journaling hook is
// verified end to end without a model call.
let lastChatArgs = null;
const stubChat = async (args) => {
  lastChatArgs = args;
  return {
    reply: 'Stubbed chat reply: free Narcan is available from NEXT Distro by mail.',
    sources: [{ title: 'stub source', category: 'harm-reduction', sourceUrl: 'https://example.test/narcan', similarity: 0.9, snippet: 'stub' }],
    journalUsed: { personal: 0, general: 0 },
    sufficient: true,
    confidence: 'strong',
    topSimilarity: 0.9,
    unverifiedNumbers: [],
  };
};
const stubSummarize = async ({ userId }) => {
  const entry = await writeJournalEntry({
    userId,
    entryText: 'Test journal entry: we talked about where to get free Narcan.',
    entryType: 'session',
  });
  return { personal: entry, general: null, generalSkippedReason: 'stubbed — no model call' };
};
// Stubbed speech boundary — no live OpenRouter call in this test. The stub
// returns fake PCM bytes so the route's raw-audio response is verified.
let lastSpeakArgs = null;
let speakShouldFail = false;
const stubSpeak = async (args) => {
  lastSpeakArgs = args;
  if (speakShouldFail) throw new Error('stubbed provider failure');
  return { audio: Buffer.from([0, 1, 2, 3, 4, 5]), contentType: 'audio/pcm', model: 'stub', voice: args.voice, language: args.language };
};
const server = createServer({
  sql,
  sendSms: async (to, message) => { sent.push({ to, message }); return { ok: true, batchId: 'test-batch' }; },
  webhookSecret: env.TEXTBEE_WEBHOOK_SECRET,
  chatFn: stubChat,
  summarizeFn: stubSummarize,
  speakFn: stubSpeak,
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

async function req(method, path, { body = undefined, cookie = null, rawBody = null } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  let payload = rawBody;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${base}${path}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, json, text, setCookie: res.headers.get('set-cookie'), contentType: res.headers.get('content-type') };
}

let userId = null;

try {
  // Clean slate for this test user (in case a previous run died mid-cleanup).
  const stale = await sql`SELECT id FROM users WHERE username = 'test webuser'`;
  for (const row of stale) {
    await revokeAllForUser(sql, row.id);
    await sql`DELETE FROM users WHERE id = ${row.id}`;
  }

  // --- Health still works ---
  const health = await req('GET', '/health');
  check('GET /health returns ok', health.status === 200 && health.json?.ok === true);

  // --- Register the test user ---
  const u = await registerUser(sql, { firstName: 'Test', lastName: 'Webuser', phrase: 'maple harbor lantern', termsAccepted: true });
  check('register test web user', u.ok && u.user.username === 'test webuser', JSON.stringify(u));
  userId = u.user?.id ?? null;
  if (!userId) throw new Error('test user registration failed; cannot continue');

  // --- Login: happy path ---
  const login = await req('POST', '/api/auth/login', {
    body: { username: 'Test Webuser', phrase: 'maple harbor lantern' },
  });
  check('login returns 200 + ok + user', login.status === 200 && login.json?.ok === true
    && login.json?.user?.id === userId && login.json?.user?.username === 'test webuser'
    && login.json?.user?.displayName === 'Test Webuser', `status=${login.status} body=${login.text.slice(0, 200)}`);
  check('login sets streetchat_session cookie', typeof login.setCookie === 'string'
    && login.setCookie.startsWith('streetchat_session=') && login.setCookie.length > 'streetchat_session='.length + 10,
    'no Set-Cookie header');
  const cookieAttrs = login.setCookie ?? '';
  check('session cookie is HttpOnly, Path=/, SameSite=Lax, Max-Age=2592000',
    /HttpOnly/.test(cookieAttrs) && /Path=\//.test(cookieAttrs) && /SameSite=Lax/.test(cookieAttrs)
    && /Max-Age=2592000/.test(cookieAttrs), cookieAttrs);
  check('session cookie has no Secure flag over plain HTTP', !/;\s*Secure/.test(cookieAttrs), cookieAttrs);
  check('login response never contains the phrase or a hash',
    !login.text.includes('maple harbor lantern') && !login.text.includes('password'),
    login.text.slice(0, 200));
  const cookie = (login.setCookie ?? '').split(';')[0];

  // --- /api/me with the cookie ---
  const me = await req('GET', '/api/me', { cookie });
  check('GET /api/me with cookie returns the user', me.status === 200 && me.json?.ok === true
    && me.json?.user?.id === userId && me.json?.user?.username === 'test webuser',
    `status=${me.status} body=${me.text.slice(0, 200)}`);

  // --- /api/me without a cookie ---
  const meAnon = await req('GET', '/api/me');
  check('GET /api/me without cookie -> 401 not logged in',
    meAnon.status === 401 && meAnon.json?.error === 'not logged in', `status=${meAnon.status}`);

  // --- /api/chat without a cookie ---
  const chatAnon = await req('POST', '/api/chat', { body: { message: 'hello' } });
  check('POST /api/chat without cookie -> 401', chatAnon.status === 401, `status=${chatAnon.status}`);

  // --- /api/chat: bad JSON and missing message ---
  const badJson = await req('POST', '/api/chat', { cookie, rawBody: '{not json' });
  check('POST /api/chat bad JSON -> 400 invalid json',
    badJson.status === 400 && badJson.json?.error === 'invalid json', `status=${badJson.status} body=${badJson.text.slice(0, 120)}`);
  const noMsg = await req('POST', '/api/chat', { cookie, body: {} });
  check('POST /api/chat missing message -> 400', noMsg.status === 400, `status=${noMsg.status}`);

  // --- /api/chat: stubbed chat turn (Narcan question, no live model call) ---
  const chatRes = await req('POST', '/api/chat', {
    cookie,
    body: { message: 'Where can I get Narcan in Orange County?' },
  });
  check('POST /api/chat returns 200', chatRes.status === 200, `status=${chatRes.status} body=${chatRes.text.slice(0, 200)}`);
  const reply = chatRes.json?.reply;
  check('stubbed chat reply is returned', reply === 'Stubbed chat reply: free Narcan is available from NEXT Distro by mail.',
    `reply=${String(reply ?? '').slice(0, 120)}`);
  check('stub chat received the right userId and message',
    lastChatArgs?.userId === userId && lastChatArgs?.message === 'Where can I get Narcan in Orange County?',
    JSON.stringify({ userId: lastChatArgs?.userId, message: lastChatArgs?.message }));
  check('stubbed chat returns sources', Array.isArray(chatRes.json?.sources) && chatRes.json.sources.length > 0,
    `sources=${JSON.stringify(chatRes.json?.sources ?? []).slice(0, 120)}`);
  check('stubbed chat returns journal/sufficient fields',
    chatRes.json && 'journalUsed' in chatRes.json && 'sufficient' in chatRes.json
    && 'topSimilarity' in chatRes.json && 'unverifiedNumbers' in chatRes.json,
    chatRes.text.slice(0, 200));

  // --- Journal check: a personal entry for this user appears within ~20 s ---
  let journalCount = 0;
  const journalStart = Date.now();
  while (Date.now() - journalStart < 20000) {
    const rows = await sql`SELECT count(*) FROM journal_entries WHERE user_id = ${userId}`;
    journalCount = Number(rows[0].count);
    if (journalCount >= 1) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  check('journal: at least 1 personal entry written after the stubbed chat', journalCount >= 1,
    `count=${journalCount} after ${Date.now() - journalStart}ms`);

  // --- /api/tts: session required, input validation, raw audio out ---
  const ttsAnon = await req('POST', '/api/tts', { body: { text: 'hello' } });
  check('POST /api/tts without cookie -> 401', ttsAnon.status === 401, `status=${ttsAnon.status}`);
  const ttsNoText = await req('POST', '/api/tts', { cookie, body: {} });
  check('POST /api/tts missing text -> 400', ttsNoText.status === 400, `status=${ttsNoText.status}`);
  const ttsRes = await req('POST', '/api/tts', { cookie, body: { text: 'Hello there', voice: 'voice2', language: 'es' } });
  check('POST /api/tts returns 200 raw audio (not JSON)',
    ttsRes.status === 200 && ttsRes.json === null && ttsRes.text.length === 6
    && String(ttsRes.contentType ?? '').startsWith('audio/pcm'),
    `status=${ttsRes.status} content-type=${ttsRes.contentType} body=${ttsRes.text.slice(0, 120)}`);
  check('stub speak received the right userId, text, voice, language',
    lastSpeakArgs?.userId === userId && lastSpeakArgs?.text === 'Hello there'
    && lastSpeakArgs?.voice === 'voice2' && lastSpeakArgs?.language === 'es',
    JSON.stringify(lastSpeakArgs));
  speakShouldFail = true;
  const ttsFail = await req('POST', '/api/tts', { cookie, body: { text: 'Hello there' } });
  check('POST /api/tts provider failure -> 502 JSON error (page falls back)',
    ttsFail.status === 502 && typeof ttsFail.json?.error === 'string',
    `status=${ttsFail.status} body=${ttsFail.text.slice(0, 120)}`);
  speakShouldFail = false;

  // --- SMS terms: new accounts have seen them at registration; the accept
  // endpoint records them for older accounts; anon users never see them ---
  const meTerms = await req('GET', '/api/me', { cookie });
  check('GET /api/me: new account shows smsTermsAccepted true (seen at registration)',
    meTerms.status === 200 && meTerms.json?.user?.smsTermsAccepted === true,
    `body=${meTerms.text.slice(0, 200)}`);
  await sql`UPDATE users SET sms_terms_accepted_at = NULL, sms_terms_version = NULL WHERE id = ${userId}`;
  const meTermsCleared = await req('GET', '/api/me', { cookie });
  check('GET /api/me: cleared account shows smsTermsAccepted false',
    meTermsCleared.status === 200 && meTermsCleared.json?.user?.smsTermsAccepted === false,
    `body=${meTermsCleared.text.slice(0, 200)}`);
  const acceptAnon = await req('POST', '/api/sms-terms/accept');
  check('POST /api/sms-terms/accept without cookie -> 401', acceptAnon.status === 401, `status=${acceptAnon.status}`);
  const accept = await req('POST', '/api/sms-terms/accept', { cookie, body: {} });
  check('POST /api/sms-terms/accept with cookie -> 200 ok',
    accept.status === 200 && accept.json?.ok === true, `status=${accept.status} body=${accept.text.slice(0, 120)}`);
  const meTermsAfter = await req('GET', '/api/me', { cookie });
  check('GET /api/me: after accept, smsTermsAccepted true again',
    meTermsAfter.status === 200 && meTermsAfter.json?.user?.smsTermsAccepted === true,
    `body=${meTermsAfter.text.slice(0, 200)}`);

  // --- Anonymous chat: no session, real model boundary stubbed, no journal ---
  const journalBeforeAnon = Number((await sql`SELECT count(*) FROM journal_entries WHERE user_id = ${userId}`)[0].count);
  const anonChat = await req('POST', '/api/chat-anon', { body: { message: 'Where can I get free Narcan?' } });
  check('POST /api/chat-anon without cookie -> 200 stubbed reply',
    anonChat.status === 200 && typeof anonChat.json?.reply === 'string' && anonChat.json.reply.length > 0,
    `status=${anonChat.status} body=${anonChat.text.slice(0, 120)}`);
  check('anonymous chat reaches the model with userId null (no personal journal)',
    lastChatArgs?.userId === null,
    JSON.stringify({ userId: lastChatArgs?.userId }));
  const anonNoMsg = await req('POST', '/api/chat-anon', { body: {} });
  check('POST /api/chat-anon missing message -> 400', anonNoMsg.status === 400, `status=${anonNoMsg.status}`);
  // Rate limit: 10 per IP per minute. Two anon calls above + 9 more = 11;
  // the first 8 of the 9 must pass and the 11th overall must be refused.
  let anonEarlyOk = true;
  let anonRateLimited = false;
  for (let i = 0; i < 9; i++) {
    const r = await req('POST', '/api/chat-anon', { body: { message: 'rate test ' + i } });
    if (i === 8) anonRateLimited = r.status === 429;
    else if (r.status !== 200) anonEarlyOk = false;
  }
  check('POST /api/chat-anon 11th message in a minute -> 429',
    anonEarlyOk && anonRateLimited, `earlyOk=${anonEarlyOk} limited=${anonRateLimited}`);
  await new Promise((r) => setTimeout(r, 1000));
  const journalAfterAnon = Number((await sql`SELECT count(*) FROM journal_entries WHERE user_id = ${userId}`)[0].count);
  check('anonymous chat writes no journal entries', journalAfterAnon === journalBeforeAnon,
    `before=${journalBeforeAnon} after=${journalAfterAnon}`);

  // --- Journal: a written entry is saved AND embedded, so the model memory
  // can retrieve it (before this, the page kept entries in the page only) ---
  const journalText = 'Test journal entry: the bus stop near the library is where I wait in the morning.';
  const journalAnon = await req('POST', '/api/journal', { body: { entryText: journalText } });
  check('POST /api/journal without cookie -> 401', journalAnon.status === 401, `status=${journalAnon.status}`);
  const journalEmpty = await req('POST', '/api/journal', { cookie, body: {} });
  check('POST /api/journal without text -> 400', journalEmpty.status === 400, `status=${journalEmpty.status}`);
  const journalPost = await req('POST', '/api/journal', { cookie, body: { entryText: journalText } });
  check('POST /api/journal with text -> 201',
    journalPost.status === 201 && journalPost.json?.ok === true, `status=${journalPost.status} body=${journalPost.text.slice(0, 120)}`);
  const journalRows = await sql`SELECT id, entry_text, embedding IS NOT NULL AS has_embedding FROM journal_entries WHERE user_id = ${userId} AND entry_text = ${journalText}`;
  check('written journal entry is stored with an embedding (model memory)',
    journalRows.length === 1 && journalRows[0].has_embedding === true,
    `rows=${journalRows.length} has_embedding=${journalRows[0]?.has_embedding}`);
  const journalGet = await req('GET', '/api/journal', { cookie });
  check('GET /api/journal returns the written entry',
    journalGet.status === 200 && Array.isArray(journalGet.json?.entries) && journalGet.json.entries.some((e) => e.entryText === journalText),
    `status=${journalGet.status} body=${journalGet.text.slice(0, 150)}`);
  const journalCtx = await getJournalContext({ userId, queryText: 'where do I wait for the bus in the morning', limit: 5 });
  check('model memory retrieves the written entry (personal journal)',
    journalCtx.personal.some((e) => e.entryText === journalText),
    `personal=${journalCtx.personal.length} general=${journalCtx.general.length}`);

  // --- Bad phrase -> 401 with the exact generic message ---
  const badLogin = await req('POST', '/api/auth/login', {
    body: { username: 'Test Webuser', phrase: 'wrong phrase here' },
  });
  check('bad phrase -> 401 with the exact generic message',
    badLogin.status === 401 && badLogin.json?.error === GENERIC_FAILURE,
    `status=${badLogin.status} body=${badLogin.text.slice(0, 200)}`);
  check('bad phrase login sets no session cookie', !badLogin.setCookie, `set-cookie=${badLogin.setCookie ?? ''}`);

  // --- Unknown username -> same generic message (no enumeration) ---
  const unknownLogin = await req('POST', '/api/auth/login', {
    body: { username: 'Nobody Here', phrase: 'wrong phrase here' },
  });
  check('unknown username -> same 401 generic message',
    unknownLogin.status === 401 && unknownLogin.json?.error === GENERIC_FAILURE,
    `status=${unknownLogin.status} body=${unknownLogin.text.slice(0, 200)}`);

  // --- Logout, then /api/me 401s ---
  const logout = await req('POST', '/api/auth/logout', { cookie });
  check('logout returns 200 ok', logout.status === 200 && logout.json?.ok === true,
    `status=${logout.status} body=${logout.text.slice(0, 120)}`);
  check('logout clears the cookie (Max-Age=0)', typeof logout.setCookie === 'string'
    && logout.setCookie.startsWith('streetchat_session=') && /Max-Age=0/.test(logout.setCookie),
    logout.setCookie ?? '');
  const meAfter = await req('GET', '/api/me', { cookie });
  check('GET /api/me after logout -> 401', meAfter.status === 401, `status=${meAfter.status}`);
  const chatAfter = await req('POST', '/api/chat', { cookie, body: { message: 'hello' } });
  check('POST /api/chat after logout -> 401', chatAfter.status === 401, `status=${chatAfter.status}`);

  // --- Logout without a cookie ---
  const logoutAnon = await req('POST', '/api/auth/logout');
  check('logout without cookie -> 401', logoutAnon.status === 401, `status=${logoutAnon.status}`);

  // --- Menu mount (menu_routes.mjs has landed): real routes over HTTP ---
  // (The earlier logout revoked the first cookie, so log in again first.)
  const relogin = await req('POST', '/api/auth/login', {
    body: { username: 'Test Webuser', phrase: 'maple harbor lantern' },
  });
  check('re-login before menu checks returns 200', relogin.status === 200, `status=${relogin.status}`);
  const cookie2 = (relogin.setCookie ?? '').split(';')[0];
  const goalsEmpty = await req('GET', '/api/goals', { cookie: cookie2 });
  check('menu mount: GET /api/goals with cookie returns 200 + goals array',
    goalsEmpty.status === 200 && Array.isArray(goalsEmpty.json?.goals),
    `status=${goalsEmpty.status} body=${goalsEmpty.text.slice(0, 200)}`);
  const goalsAnon = await req('GET', '/api/goals');
  check('menu mount: GET /api/goals without cookie -> 401',
    goalsAnon.status === 401, `status=${goalsAnon.status}`);
  const goalCreate = await req('POST', '/api/goals', {
    cookie: cookie2, body: { title: 'Test housing goal', kind: 'housing-plan' },
  });
  check('menu mount: POST /api/goals creates a goal',
    (goalCreate.status === 200 || goalCreate.status === 201) && goalCreate.json?.goal?.id,
    `status=${goalCreate.status} body=${goalCreate.text.slice(0, 200)}`);
  const goalsAfter = await req('GET', '/api/goals', { cookie: cookie2 });
  check('menu mount: created goal appears in GET /api/goals',
    goalsAfter.status === 200 && Array.isArray(goalsAfter.json?.goals)
    && goalsAfter.json.goals.some((g) => g.title === 'Test housing goal'),
    `body=${goalsAfter.text.slice(0, 200)}`);
  const unknownApi = await req('GET', '/api/menu/does-not-exist');
  check('unknown /api/* path -> 404',
    unknownApi.status === 404, `status=${unknownApi.status}`);

  // --- Static UI: the site itself is served from this repo (public/index.html) ---
  const rootPage = await req('GET', '/');
  check('GET / serves the UI (200 HTML, same origin as the API)',
    rootPage.status === 200 && String(rootPage.contentType ?? '').startsWith('text/html')
    && rootPage.text.includes('StreetChat'),
    `status=${rootPage.status} content-type=${rootPage.contentType} body=${rootPage.text.slice(0, 120)}`);
  check('served UI calls the API relatively (same origin, no hard-coded host)',
    !rootPage.text.includes("API_BASE='https://"),
    'API_BASE still points at an absolute host');
} finally {
  if (userId) {
    await revokeAllForUser(sql, userId);
    await sql`DELETE FROM users WHERE id = ${userId}`;
    const leftUsers = await sql`SELECT count(*) FROM users WHERE id = ${userId}`;
    const leftSess = await sql`SELECT count(*) FROM sessions WHERE user_id = ${userId}`;
    const leftJournal = await sql`SELECT count(*) FROM journal_entries WHERE user_id = ${userId}`;
    check('cleanup: 0 users remain for the test id', Number(leftUsers[0].count) === 0, `left=${leftUsers[0].count}`);
    check('cleanup: 0 sessions remain for the test id', Number(leftSess[0].count) === 0, `left=${leftSess[0].count}`);
    check('cleanup: 0 journal entries remain for the test id', Number(leftJournal[0].count) === 0, `left=${leftJournal[0].count}`);
    console.log('cleanup — test users:', leftUsers[0].count,
      '| test sessions:', leftSess[0].count,
      '| test journal entries:', leftJournal[0].count);
  }
  server.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
