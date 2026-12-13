// StreetChat TextBee webhook receiver.
// POST /webhooks/textbee accepts signed MESSAGE_RECEIVED deliveries from
// TextBee, verifies the timestamped HMAC signature exactly per the TextBee
// docs (https://textbee.dev/docs/webhooks), returns 200 fast, and processes
// the message in the background through sms.mjs. Bad signatures get 401
// and are ignored. GET /health is a liveness check.
// Other events (MESSAGE_SENT / DELIVERED / FAILED) are accepted and logged
// but need no action today.
// Run: node webhook.mjs  (PORT env, default 3000). Start script: npm start.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import {
  markWebhookSeen, pruneWebhookDeliveries,
  createSession, validateSession, revokeSession, WEB_TTL_SECONDS,
} from './sessions.mjs';
import { loginUser, registerUser, getHintQuestion, getUserById, acceptSmsTerms, needsSmsTerms, GENERIC_FAILURE } from './auth.mjs';
import { handleIncomingSms, createTextbeeClient } from './sms.mjs';
import { createThread, getThread, getThreads, getThreadTurns, recordWebChatTurn } from './web_history.mjs';
import { chat, normalizeAttachments } from './chat.mjs';
import { submitPeerAdvice, listPendingPeerAdvice, reviewPeerAdvice } from './peer_advice.mjs';
import { summarizeToJournal } from './journals.mjs';
import { synthesizeSpeech, transcribeAudioOpenRouter, generateImage, generateSong, generateVideo, getVideoJob, writeStudioPrompt } from './media.mjs';
import { listUserFiles, getUserFileDb, deleteUserFileDb, putUserFileDb } from './storage.mjs';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB; TextBee payloads are a few hundred bytes
const MAX_API_BODY_BYTES = 64 * 1024; // 64 KB for JSON API bodies
const MAX_CHAT_BODY_BYTES = 8 * 1024 * 1024; // 8 MB — chat carries compressed image uploads
const SIGNATURE_TOLERANCE_SECONDS = 300; // per TextBee docs
const SESSION_COOKIE = 'streetchat_session';

// Anonymous chat rate limit: the endpoint needs no account, so it is capped
// per IP to keep a stranger from burning the model budget. In-memory only;
// a restart clears it. 10 messages per IP per 60 seconds.
const ANON_CHAT_MAX_PER_MINUTE = 10;
const ANON_CHAT_WINDOW_MS = 60 * 1000;
const anonChatHits = new Map(); // ip -> [timestamps]
function anonChatAllowed(ip) {
  const now = Date.now();
  const hits = (anonChatHits.get(ip) ?? []).filter((t) => now - t < ANON_CHAT_WINDOW_MS);
  if (hits.length >= ANON_CHAT_MAX_PER_MINUTE) {
    anonChatHits.set(ip, hits);
    return false;
  }
  hits.push(now);
  anonChatHits.set(ip, hits);
  return true;
}
const PEER_ADVICE_MAX_PER_HOUR = 10;
const PEER_ADVICE_WINDOW_MS = 60 * 60 * 1000;
const peerAdviceHits = new Map();
function peerAdviceAllowed(ip) {
  const now = Date.now();
  const hits = (peerAdviceHits.get(ip) ?? []).filter((t) => now - t < PEER_ADVICE_WINDOW_MS);
  if (hits.length >= PEER_ADVICE_MAX_PER_HOUR) {
    peerAdviceHits.set(ip, hits);
    return false;
  }
  hits.push(now);
  peerAdviceHits.set(ip, hits);
  return true;
}
// Only Rose moderates peer advice. The server is the authority — the
// page never decides who is Rose.
function isRoseAdmin(user) {
  return Boolean(user && typeof user.username === 'string' && user.username.trim().toLowerCase() === 'rose loops');
}
// Render terminates TLS and forwards the client IP in X-Forwarded-For.
function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

/**
 * Verify a TextBee delivery signature, exactly per the docs:
 *   X-Textbee-Signature: t=<unix seconds>,v1=<hex>
 *   v1 = lowercase-hex HMAC-SHA256 of "<t>.<raw body bytes>", keyed with the
 *   subscription's signing secret. The legacy X-Signature header (HMAC of
 *   the raw body only, no timestamp) is NOT used.
 * Returns { ok: true } or { ok: false, reason }.
 */
export function verifyTextbeeSignature({ rawBody, signatureHeader, secret, nowSeconds = Math.floor(Date.now() / 1000) }) {
  if (!signatureHeader || !secret) return { ok: false, reason: 'missing signature or secret' };
  const parts = {};
  for (const piece of String(signatureHeader).split(',')) {
    const eq = piece.indexOf('=');
    if (eq > 0) parts[piece.slice(0, eq).trim()] = piece.slice(eq + 1).trim();
  }
  const t = parts.t;
  const v1 = parts.v1;
  if (!t || !v1) return { ok: false, reason: 'malformed signature header' };
  const tNum = Number(t);
  if (!Number.isFinite(tNum)) return { ok: false, reason: 'bad timestamp' };
  if (Math.abs(nowSeconds - tNum) > SIGNATURE_TOLERANCE_SECONDS) {
    return { ok: false, reason: 'stale timestamp' };
  }
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${t}.`)
    .update(rawBody)
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(v1.toLowerCase(), 'utf8');
  if (a.length !== b.length) return { ok: false, reason: 'signature mismatch' };
  if (!crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'signature mismatch' };
  return { ok: true };
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Read and parse a JSON request body (64 KB limit for the /api routes).
 * Returns { body } on success, or { error } where error is the HTTP status
 * to answer with ('invalid json' -> 400, 'body too large' -> 413).
 * An empty body parses as null (no JSON sent).
 */
async function readJsonBody(req, maxBytes = MAX_API_BODY_BYTES) {
  let raw;
  try {
    raw = await readRawBody(req, maxBytes);
  } catch {
    return { error: 'body too large' };
  }
  if (!raw.length) return { body: null };
  try {
    return { body: JSON.parse(raw.toString('utf8')) };
  } catch {
    return { error: 'invalid json' };
  }
}

// Chat responses stream newline-delimited JSON on the already-open
// request: a {type:'searching'} line the moment the agent's database
// search tool starts, then the final {type:'reply', ...} line with
// the same payload the single JSON response used to carry.
function startChatStream(res) {
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
  });
  let searchingSent = false;
  return {
    onSearch() {
      if (searchingSent) return;
      searchingSent = true;
      res.write(JSON.stringify({ type: 'searching' }) + '\n');
    },
    finish(payload) {
      res.end(JSON.stringify({ type: 'reply', ...payload }) + '\n');
    },
  };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(obj));
}

function parseSessionCookie(req) {
  const header = req.headers.cookie ?? '';
  for (const part of String(header).split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === SESSION_COOKIE) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

function isHttpsRequest(req) {
  if (req.socket?.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',').map((s) => s.trim().toLowerCase());
  return proto.includes('https');
}

function sessionCookieHeader(token, req, maxAgeSeconds) {
  // Cross-site from the landing page (different origin than the API), so the
  // cookie needs SameSite=None on HTTPS; plain HTTP keeps Lax (None without
  // Secure is rejected by browsers, and local dev is plain HTTP).
  const sameSite = isHttpsRequest(req) ? 'None' : 'Lax';
  let value = `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=${sameSite}; Max-Age=${maxAgeSeconds}`;
  if (isHttpsRequest(req)) value += '; Secure';
  return value;
}

function clearSessionCookieHeader(req) {
  const sameSite = isHttpsRequest(req) ? 'None' : 'Lax';
  let value = `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=${sameSite}; Max-Age=0`;
  if (isHttpsRequest(req)) value += '; Secure';
  return value;
}

// Validate the session cookie, if present. Returns the session object or null.
async function getWebSession(sql, req) {
  const token = parseSessionCookie(req);
  if (!token) return null;
  const result = await validateSession(sql, token);
  return result.ok ? result.session : null;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    // The page shows the SMS Terms & Privacy Policy once per signed-in
    // account, before chat opens; false means "show them".
    smsTermsAccepted: !needsSmsTerms(user),
  };
}

// Best-effort journaling after a chat turn: never throws, never blocks the
// reply. Failures are logged (without any conversation content).
// summarizeFn defaults to the real summarizeToJournal; tests inject a stub
// so no model call is made (Rose: build first, no live model tests yet).
function journalAfterChat({ userId, transcript, names, summarizeFn = summarizeToJournal }) {
  summarizeFn({ userId, transcript, names })
    .then((r) => {
      console.log(JSON.stringify({
        ts: new Date().toISOString(), event: 'journal_written',
        personal: Boolean(r.personal), general: Boolean(r.general),
        generalSkipped: r.generalSkippedReason ?? null,
      }));
    })
    .catch((err) => {
      console.error(JSON.stringify({
        ts: new Date().toISOString(), event: 'journal_failed',
        error: String(err?.message ?? err),
      }));
    });
}

/**
 * Build the HTTP server. Dependencies are injected so tests can pass a fake
 * sendSms that captures replies instead of sending real SMS.
 *   sql: Neon serverless client
 *   sendSms: async (to, message) => ({ ok, batchId } | { ok: false, ... })
 *   webhookSecret: the subscription signing secret (TEXTBEE_WEBHOOK_SECRET)
 *   chatFn: the chat turn function (defaults to the real `chat` from
 *     chat.mjs); injected so tests can stub the model, and passed through
 *     to handleIncomingSms for logged-in SMS chat.
 *   summarizeFn: the journal writer (defaults to the real
 *     `summarizeToJournal` from journals.mjs); injected so tests can stub
 *     the model call in the journaling hook.
 */
export function createServer({ sql, sendSms, webhookSecret, chatFn = chat, summarizeFn = summarizeToJournal, speakFn = synthesizeSpeech, transcribeFn = transcribeAudioOpenRouter, imageFn = generateImage, musicFn = generateSong, videoFn = generateVideo, videoJobFn = getVideoJob }) {
  const server = http.createServer(async (req, res) => {
    try {
      // CORS: the landing page runs on a different origin than this API, so
      // echo the request Origin (with credentials) on every response, and
      // answer preflights. Without this the browser blocks the page's calls.
      const origin = req.headers.origin;
      const corsHeaders = origin
        ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true', 'Vary': 'Origin' }
        : {};
      const rawWriteHead = res.writeHead.bind(res);
      res.writeHead = (status, headers = {}) => rawWriteHead(status, { ...corsHeaders, ...headers });
      if (req.method === 'OPTIONS') {
        rawWriteHead(204, {
          ...corsHeaders,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
        });
        res.end();
        return;
      }

      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/webhooks/textbee') {
        let rawBody;
        try {
          rawBody = await readRawBody(req);
        } catch {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'body too large' }));
          return;
        }

        const check = verifyTextbeeSignature({
          rawBody,
          signatureHeader: req.headers['x-textbee-signature'],
          secret: webhookSecret,
        });
        if (!check.ok) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid signature' }));
          return;
        }

        let payload;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid json' }));
          return;
        }

        const event = payload?.webhookEvent;
        const idempotencyKey = payload?.idempotencyKey;
        if (!event || !idempotencyKey) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'missing event or idempotencyKey' }));
          return;
        }

        // Idempotency first: a retry carries the same key. Duplicates get a
        // 200 and no re-processing.
        const fresh = await markWebhookSeen(sql, idempotencyKey, event);
        if (!fresh) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, duplicate: true }));
          return;
        }

        // Answer fast; do the slow work (DB + outbound SMS) in the background.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));

        if (event === 'MESSAGE_RECEIVED') {
          const sender = payload.sender;
          const text = payload.message;
          if (typeof sender === 'string' && typeof text === 'string') {
            handleIncomingSms(sql, { sender, text }, { chatFn })
              .then(async (result) => {
                const { phone, reply } = result;
                // Logged-in chat replies may arrive as segments (sent in
                // order); anything else is a single reply, or null = silent.
                const segments = Array.isArray(result.segments) && result.segments.length
                  ? result.segments
                  : (reply ? [reply] : []);
                let sentOk = true;
                for (const segment of segments) {
                  const sent = await sendSms(phone, segment);
                  console.log(JSON.stringify({
                    ts: new Date().toISOString(), event: 'sms_reply_sent',
                    phone, ok: sent.ok, batchId: sent.batchId ?? null,
                  }));
                  if (!sent.ok) sentOk = false;
                }
                // Journal a logged-in chat exchange once its reply was sent.
                if (result.chatted === true && sentOk && result.userId) {
                  journalAfterChat({
                    userId: result.userId,
                    transcript: [
                      { role: 'user', content: text },
                      { role: 'assistant', content: reply },
                    ],
                    names: [],
                    summarizeFn,
                  });
                }
              })
              .catch((err) => {
                // Delivery is already 200'd; the poller (poll_textbee.mjs)
                // covers the gap from the message history. Log and move on.
                console.error(JSON.stringify({
                  ts: new Date().toISOString(), event: 'sms_handle_error',
                  error: String(err?.message ?? err),
                }));
              });
          } else {
            console.error(JSON.stringify({
              ts: new Date().toISOString(), event: 'sms_bad_payload',
            }));
          }
        } else {
          console.log(JSON.stringify({
            ts: new Date().toISOString(), event: 'webhook_event_ignored', type: event,
          }));
        }
        return;
      }

      // --- Web API: register / login / logout / me / chat / hint ---
      if (req.method === 'POST' && url.pathname === '/api/auth/register') {
        const parsed = await readJsonBody(req);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        const result = await registerUser(sql, {
          firstName: body.firstName,
          lastName: body.lastName,
          middleInitial: body.middleInitial,
          phrase: body.phrase,
          hintQuestion: body.hintQuestion,
          termsAccepted: body.termsAccepted,
          phoneNumber: body.phoneNumber,
          smsConsent: body.smsConsent,
        });
        if (!result.ok) {
          // Plain-language validation errors (bad phrase length, missing
          // terms acceptance, missing phone with SMS consent). Never echo
          // the phrase back.
          sendJson(res, 400, { error: result.error });
          return;
        }
        const { token } = await createSession(sql, {
          userId: result.user.id, channel: 'web', ttlSeconds: WEB_TTL_SECONDS,
        });
        sendJson(res, 200, { ok: true, user: result.user }, {
          'Set-Cookie': sessionCookieHeader(token, req, WEB_TTL_SECONDS),
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/hint') {
        const parsed = await readJsonBody(req);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        const result = await getHintQuestion(sql, body.username);
        // Always 200 with the same shape: an unknown username gets
        // hintQuestion null, exactly like an account with no hint on file.
        sendJson(res, 200, { ok: true, hintQuestion: result.hintQuestion });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        const parsed = await readJsonBody(req);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        const result = await loginUser(sql, { username: body.username, phrase: body.phrase });
        if (!result.ok) {
          // loginUser already returns the exact generic message on every
          // failure (unknown user, wrong phrase). Never echo the
          // phrase or the hash back.
          sendJson(res, 401, { error: result.error });
          return;
        }
        const { token } = await createSession(sql, {
          userId: result.user.id, channel: 'web', ttlSeconds: WEB_TTL_SECONDS,
        });
        sendJson(res, 200, { ok: true, user: result.user }, {
          'Set-Cookie': sessionCookieHeader(token, req, WEB_TTL_SECONDS),
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
        const token = parseSessionCookie(req);
        if (!token) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        await revokeSession(sql, token);
        sendJson(res, 200, { ok: true }, {
          'Set-Cookie': clearSessionCookieHeader(req),
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/me') {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const user = await getUserById(sql, session.userId);
        if (!user) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        sendJson(res, 200, { ok: true, user: publicUser(user) });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/chat') {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const parsed = await readJsonBody(req, MAX_CHAT_BODY_BYTES);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        const message = typeof body.message === 'string' ? body.message : '';
        const attachments = await normalizeAttachments(body.attachments);
        if (!message.trim() && !attachments.length) {
          sendJson(res, 400, { error: 'missing message' });
          return;
        }
        const history = Array.isArray(body.history) ? body.history : [];
        const language = body.language === 'es' ? 'es' : 'en';
        const user = await getUserById(sql, session.userId);
        // Threads: the page sends the thread this turn belongs to, or
        // nothing for a fresh chat. A fresh chat starts a new thread,
        // named from this first message; an unknown thread id (another
        // account's, or stale) starts a new thread too — a turn never
        // lands in someone else's thread.
        const askedThreadId = typeof body.threadId === 'string' && body.threadId ? body.threadId : null;
        let thread = null;
        if (askedThreadId) thread = await getThread(sql, session.userId, askedThreadId);
        if (!thread) thread = await createThread(sql, session.userId, message);
        const threadId = thread.id;
        const stream = startChatStream(res);
        let out;
        try {
          out = await chatFn({ userId: session.userId, message, history, attachments, language, planning: body.planning === true, onSearch: stream.onSearch });
        } catch {
          stream.finish({ reply: null, threadId, questions: null, sources: [] });
          return;
        }
        const reply = out.reply;
        // Journal in the background: the reply is already in hand, and a
        // journaling failure must never fail the chat response. A questions
        // turn has no reply to journal — the answers turn is journaled.
        if (user && reply) {
          journalAfterChat({
            userId: session.userId,
            transcript: [
              { role: 'user', content: message.trim() || '[Attached file: ' + attachments.map((a) => a.name).join(', ') + ']' },
              { role: 'assistant', content: reply },
            ],
            names: String(user.display_name ?? '').split(/\s+/).filter(Boolean),
            summarizeFn,
          });
          // Web chat history: save this turn into its thread, in the
          // background like the journal — a history failure must never
          // fail the chat response. Only real answers are recorded; a
          // questions turn has no reply to save.
          recordWebChatTurn(sql, session.userId, threadId, message.trim() || '[Attached file: ' + attachments.map((a) => a.name).join(', ') + ']', reply).catch(() => {});
        }
        stream.finish({
          reply: out.reply,
          threadId,
          questions: out.questions ?? null,
          sources: out.sources,
          journalUsed: out.journalUsed,
          sufficient: out.sufficient,
          confidence: out.confidence,
          topSimilarity: out.topSimilarity,
        });
        return;
      }

      // --- Threads: GET /api/chat-threads + GET /api/chat-threads/:id ---
      // The account's past conversations, newest first, named from their
      // first queries with a date. Opening one loads its turns into chat;
      // the current chat window always starts empty.
      if (req.method === 'GET' && url.pathname === '/api/chat-threads') {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const threads = await getThreads(sql, session.userId);
        sendJson(res, 200, { ok: true, threads });
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/chat-threads/')) {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const id = decodeURIComponent(url.pathname.slice('/api/chat-threads/'.length));
        const thread = await getThread(sql, session.userId, id);
        if (!thread) {
          sendJson(res, 404, { error: 'not found' });
          return;
        }
        const turns = await getThreadTurns(sql, session.userId, id);
        sendJson(res, 200, { ok: true, thread: { id: thread.id, title: thread.title }, turns });
        return;
      }

      // --- SMS terms: POST /api/sms-terms/accept ---
      // Records that this signed-in account has seen the SMS Terms &
      // Privacy Policy (current version). The page shows them once per
      // account, before chat opens; after this, it never shows them again
      // for this account unless the version moves on.
      if (req.method === 'POST' && url.pathname === '/api/sms-terms/accept') {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const result = await acceptSmsTerms(sql, session.userId);
        if (!result.ok) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // --- Anonymous chat: POST /api/chat-anon {message, history, language} ---
      // No account, no login. The model still answers from the RAG (the
      // same chat() with userId null — no personal journal, no personal
      // data). Nothing is journaled and nothing is saved: there is no
      // account to save it to. Rate-limited per IP (see anonChatAllowed).
      if (req.method === 'POST' && url.pathname === '/api/chat-anon') {
        if (!anonChatAllowed(clientIp(req))) {
          sendJson(res, 429, { error: 'Too many messages — please wait a minute and try again.' });
          return;
        }
        const parsed = await readJsonBody(req, MAX_CHAT_BODY_BYTES);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        const message = typeof body.message === 'string' ? body.message : '';
        const attachments = await normalizeAttachments(body.attachments);
        if (!message.trim() && !attachments.length) {
          sendJson(res, 400, { error: 'missing message' });
          return;
        }
        const history = Array.isArray(body.history) ? body.history : [];
        const language = body.language === 'es' ? 'es' : 'en';
        const stream = startChatStream(res);
        let out;
        try {
          out = await chatFn({ userId: null, message, history, attachments, language, onSearch: stream.onSearch });
        } catch {
          stream.finish({ reply: null, questions: null, sources: [] });
          return;
        }
        stream.finish({
          reply: out.reply,
          questions: out.questions ?? null,
          sources: out.sources,
          journalUsed: out.journalUsed,
          sufficient: out.sufficient,
          confidence: out.confidence,
          topSimilarity: out.topSimilarity,
        });
        return;
      }

      // --- Peer advice: POST /api/peer-advice {kind, text} ---
      // Anonymous, no login required, no identity stored — the person's
      // name and account are never attached to the row. Rate-limited per
      // IP. Stored as 'pending' until Rose approves it.
      if (req.method === 'POST' && url.pathname === '/api/peer-advice') {
        if (!peerAdviceAllowed(clientIp(req))) {
          sendJson(res, 429, { error: 'Too many notes — please wait a while and try again.' });
          return;
        }
        const parsed = await readJsonBody(req);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        try {
          const out = await submitPeerAdvice(sql, { kind: body.kind, text: body.text });
          sendJson(res, 200, { ok: true, id: out.id });
        } catch (e) {
          const msg = String(e?.message ?? e);
          if (msg === 'invalid kind' || msg === 'empty text') sendJson(res, 400, { error: msg });
          else if (msg === 'text too long') sendJson(res, 413, { error: msg });
          else throw e;
        }
        return;
      }

      // --- Peer advice moderation: GET /api/peer-advice/pending ---
      // Rose only. Returns pending submissions (oldest first) for her to
      // approve or reject. Anyone else gets 403.
      if (req.method === 'GET' && url.pathname === '/api/peer-advice/pending') {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const user = await getUserById(sql, session.userId);
        if (!isRoseAdmin(user)) {
          sendJson(res, 403, { error: 'not allowed' });
          return;
        }
        const items = await listPendingPeerAdvice(sql);
        sendJson(res, 200, { ok: true, items });
        return;
      }

      // --- Peer advice moderation: POST /api/peer-advice/review ---
      // Rose only. {id, action: 'approve'|'reject'}. Reject deletes the
      // row entirely — reject = deleted, not stored.
      if (req.method === 'POST' && url.pathname === '/api/peer-advice/review') {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const user = await getUserById(sql, session.userId);
        if (!isRoseAdmin(user)) {
          sendJson(res, 403, { error: 'not allowed' });
          return;
        }
        const parsed = await readJsonBody(req);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        try {
          const out = await reviewPeerAdvice(sql, { id: body.id, action: body.action });
          sendJson(res, 200, { ok: true, action: out.action });
        } catch (e) {
          const msg = String(e?.message ?? e);
          if (msg === 'invalid action' || msg === 'missing id') sendJson(res, 400, { error: msg });
          else throw e;
        }
        return;
      }

      // --- Text-to-speech: POST /api/tts {text, voice, language} ---
      // Logged-in web users only. Speaks with the server's OpenRouter voices
      // (Voice 1 / Voice 2) — the page's Listen buttons call this first and
      // only fall back to the phone's built-in voice when it fails.
      // Success returns RAW AUDIO bytes (audio/pcm from HeyGen, audio/mpeg
      // from the fallback), never JSON, so the page can play it directly.
      // Any JSON error means "use the built-in voice instead".
      if (req.method === 'POST' && url.pathname === '/api/tts') {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const parsed = await readJsonBody(req);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        const text = typeof body.text === 'string' ? body.text : '';
        if (!text.trim()) {
          sendJson(res, 400, { error: 'missing text' });
          return;
        }
        const voice = body.voice === 'voice2' ? 'voice2' : 'voice1';
        const language = body.language === 'es' ? 'es' : 'en';
        let out;
        try {
          out = await speakFn({ sql, userId: session.userId, text, voice, language });
        } catch {
          sendJson(res, 502, { error: 'Could not make speech right now.' });
          return;
        }
        res.writeHead(200, { 'Content-Type': out.contentType, 'Content-Length': out.audio.length });
        res.end(out.audio);
        return;
      }

      // --- Speech-to-text: POST /api/stt {audio, language} ---
      // The mic records audio in the page and sends it here as a base64
      // audio data URL; the server transcribes it with OpenRouter
      // Whisper and returns {text}. This is the mic's only path: the
      // phone's built-in speech recognition aborts immediately in some
      // browsers, so the app no longer uses it. Signed-in or anonymous —
      // anonymous users get a transcript too, just without a usage row.
      if (req.method === 'POST' && url.pathname === '/api/stt') {
        const session = await getWebSession(sql, req);
        const parsed = await readJsonBody(req, MAX_CHAT_BODY_BYTES);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        const audio = typeof body.audio === 'string' ? body.audio : '';
        const comma = audio.indexOf(',');
        const header = comma === -1 ? '' : audio.slice(0, comma);
        const b64 = comma === -1 ? '' : audio.slice(comma + 1);
        const hm = header.match(/^data:audio\/([a-z0-9]+)/i);
        if (!hm || !/;base64$/i.test(header) || !b64) {
          sendJson(res, 400, { error: 'audio must be a base64 audio data URL' });
          return;
        }
        const buf = Buffer.from(b64, 'base64');
        if (!buf.length || buf.length > MAX_CHAT_BODY_BYTES) {
          sendJson(res, 400, { error: 'audio is empty or too large' });
          return;
        }
        const mimeType = 'audio/' + hm[1].toLowerCase();
        const language = body.language === 'es' ? 'es' : 'en';
        let out;
        try {
          out = await transcribeFn({ sql, userId: session?.userId ?? null, audioBuffer: buf, mimeType, language });
        } catch {
          sendJson(res, 502, { error: 'Could not transcribe right now.' });
          return;
        }
        sendJson(res, 200, { text: out.text });
        return;
      }

      // --- Studio prompt wand: POST /api/media/prompt {kind, prompt, language} ---
      // Logged-in web users only. StreetChat rewrites the person's rough
      // idea as a detailed generation prompt, in the app's chosen
      // language. Does not count against the daily making limits.
      if (req.method === 'POST' && url.pathname === '/api/media/prompt') {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const parsed = await readJsonBody(req);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        const language = body.language === 'es' ? 'es' : 'en';
        if (!['image', 'music', 'video'].includes(kind) || !prompt) {
          sendJson(res, 400, { error: 'missing kind or prompt' });
          return;
        }
        try {
          const out = await writeStudioPrompt({ kind, prompt, language });
          sendJson(res, 200, { prompt: out.prompt });
        } catch {
          sendJson(res, 502, { error: 'Could not write the prompt right now.' });
        }
        return;
      }

      // --- Image generation: POST /api/media/image {prompt, style} ---
      // Logged-in web users only. Makes an image with the server's OpenRouter
      // image model (Meta Muse image) and returns it as base64 JSON (or a
      // URL when the Pollinations fallback serves it). The Studio's image
      // form calls this; it used to only queue prompts locally.
      if (req.method === 'POST' && url.pathname === '/api/media/image') {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const parsed = await readJsonBody(req);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        const style = typeof body.style === 'string' ? body.style.trim() : '';
        if (!prompt) {
          sendJson(res, 400, { error: 'missing prompt' });
          return;
        }
        const fullPrompt = style ? style + ': ' + prompt : prompt;
        let out;
        try {
          out = await imageFn({ sql, userId: session.userId, prompt: fullPrompt });
        } catch {
          sendJson(res, 502, { error: 'Could not make the image right now.' });
          return;
        }
        if (out && out.imageBase64) {
          sendJson(res, 200, { imageBase64: out.imageBase64, contentType: 'image/' + (out.outputFormat || 'png'), model: out.model });
        } else if (out && out.url) {
          sendJson(res, 200, { url: out.url, model: out.model });
        } else {
          sendJson(res, 502, { error: 'Could not make the image right now.' });
        }
        return;
      }

      // --- Music generation: POST /api/media/music {prompt} ---
      // Logged-in web users only. Makes a song with Lyria 3 Pro on
      // OpenRouter and returns it as base64 WAV JSON. The Studio's music
      // form calls this; it used to only queue prompts locally.
      if (req.method === 'POST' && url.pathname === '/api/media/music') {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const parsed = await readJsonBody(req);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (!prompt) {
          sendJson(res, 400, { error: 'missing prompt' });
          return;
        }
        let out;
        try {
          out = await musicFn({ sql, userId: session.userId, prompt });
        } catch {
          sendJson(res, 502, { error: 'Could not make the song right now.' });
          return;
        }
        if (out && out.audio) {
          sendJson(res, 200, { audioBase64: out.audio.toString('base64'), contentType: out.contentType || 'audio/wav', lyrics: out.lyrics ?? null, model: out.model });
        } else {
          sendJson(res, 502, { error: 'Could not make the song right now.' });
        }
        return;
      }

      // --- Video generation: POST /api/media/video {prompt, duration} ---
      // Logged-in web users only. Submits a video job with the server's
      // OpenRouter video model (HeyGen video-1, the model Rose sent) and
      // returns the job id; the page polls GET /api/media/video/:jobId
      // until it is done. The Studio's video form calls this; it used to
      // only queue prompts locally with a wrong "needs fal.ai key" note.
      if (req.method === 'POST' && url.pathname === '/api/media/video') {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const parsed = await readJsonBody(req);
        if (parsed.error) {
          sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
          return;
        }
        const body = parsed.body ?? {};
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (!prompt) {
          sendJson(res, 400, { error: 'missing prompt' });
          return;
        }
        const durRaw = typeof body.duration === 'string' ? body.duration : '';
        const duration = durRaw === '10 seconds' ? 10 : 5;
        let out;
        try {
          out = await videoFn({ sql, userId: session.userId, prompt, duration });
        } catch {
          sendJson(res, 502, { error: 'Could not make the video right now.' });
          return;
        }
        sendJson(res, 200, { jobId: out.jobId, status: out.status, model: out.model });
        return;
      }

      // --- Video job status: GET /api/media/video/:jobId ---
      if (req.method === 'GET' && url.pathname.startsWith('/api/media/video/')) {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const jobId = decodeURIComponent(url.pathname.slice('/api/media/video/'.length));
        if (!jobId) {
          sendJson(res, 400, { error: 'missing job id' });
          return;
        }
        let job;
        try {
          job = await videoJobFn({ sql, userId: session.userId, jobId });
        } catch {
          sendJson(res, 404, { error: 'Video job not found.' });
          return;
        }
        sendJson(res, 200, { jobId: job.id, status: job.status, result_url: job.result_url || null, prompt: job.prompt });
        return;
      }

      // --- Important Documents: GET /api/documents, POST /api/documents,
      // GET /api/documents/:id (download), DELETE /api/documents/:id ---
      // One private folder per user (storage.mjs). Files live in Neon
      // (user_files.data) — no object storage, so uploads never fail for
      // storage that was never set up. Signed in only.
      if (url.pathname === '/api/documents' || url.pathname.startsWith('/api/documents/')) {
        const session = await getWebSession(sql, req);
        if (!session) {
          sendJson(res, 401, { error: 'not logged in' });
          return;
        }
        const docId = url.pathname === '/api/documents' ? null : decodeURIComponent(url.pathname.slice('/api/documents/'.length));
        if (req.method === 'GET' && !docId) {
          const files = await listUserFiles(sql, { userId: session.userId });
          sendJson(res, 200, {
            files: files.map((f) => ({
              id: f.id, filename: f.filename, kind: f.kind,
              mimeType: f.mime_type, sizeBytes: f.size_bytes, createdAt: f.created_at,
            })),
          });
          return;
        }
        if (req.method === 'POST' && !docId) {
          const parsed = await readJsonBody(req, MAX_CHAT_BODY_BYTES);
          if (parsed.error) {
            sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
            return;
          }
          const b = parsed.body ?? {};
          const dataUrl = typeof b.dataUrl === 'string' ? b.dataUrl : '';
          const comma = dataUrl.indexOf(',');
          if (!dataUrl.startsWith('data:') || comma < 0) {
            sendJson(res, 400, { error: 'a file is required' });
            return;
          }
          const mimeType = typeof b.mimeType === 'string' && b.mimeType ? b.mimeType : (dataUrl.slice(5, comma).split(';')[0] || 'application/octet-stream');
          const body = Buffer.from(dataUrl.slice(comma + 1), 'base64');
          if (!body.length || body.length > 5 * 1024 * 1024) {
            sendJson(res, 413, { error: 'documents up to 5 MB' });
            return;
          }
          const kind = mimeType.startsWith('image/') ? 'image' : 'document';
          const file = await putUserFileDb(sql, {
            userId: session.userId, kind,
            filename: typeof b.filename === 'string' && b.filename.trim() ? b.filename.trim() : 'document',
            mimeType, body,
          });
          sendJson(res, 201, { ok: true, file: { id: file.id, filename: file.filename, kind: file.kind, createdAt: file.created_at } });
          return;
        }
        if (req.method === 'GET' && docId) {
          const file = await getUserFileDb(sql, { userId: session.userId, fileId: docId });
          if (!file) {
            sendJson(res, 404, { error: 'not found' });
            return;
          }
          const safeName = String(file.filename ?? 'document').replace(/["\n\r]/g, '');
          res.writeHead(200, {
            'Content-Type': file.mime_type || 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${safeName}"`,
            'Content-Length': file.body.length,
          });
          res.end(file.body);
          return;
        }
        if (req.method === 'DELETE' && docId) {
          const removed = await deleteUserFileDb(sql, { userId: session.userId, fileId: docId });
          if (!removed) {
            sendJson(res, 404, { error: 'not found' });
            return;
          }
          sendJson(res, 200, { ok: true });
          return;
        }
        sendJson(res, 405, { error: 'method not allowed' });
        return;
      }

      // --- Menu API mount (menu_routes.mjs is built in parallel) ---
      // Any /api/* path not handled above is offered to the menu module.
      // The module may not exist yet: a missing module falls through to
      // the 404 below. Any other error from the module is a 500.
      if (url.pathname.startsWith('/api/')) {
        const menuPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'menu_routes.mjs');
        let menuExists = false;
        try {
          await fs.promises.access(menuPath);
          menuExists = true;
        } catch {
          menuExists = false;
        }
        if (menuExists) {
          try {
            const menu = await import('./menu_routes.mjs');
            let body = null;
            if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
              // A journal entry can carry a photo (up to 5 MB as a data
              // URL), so POST /api/journal gets the same 8 MB budget as
              // chat; every other menu route keeps the 64 KB default.
              const maxBody = url.pathname === '/api/journal' ? MAX_CHAT_BODY_BYTES : MAX_API_BODY_BYTES;
              const parsed = await readJsonBody(req, maxBody);
              if (parsed.error) {
                sendJson(res, parsed.error === 'body too large' ? 413 : 400, { error: parsed.error });
                return;
              }
              body = parsed.body;
            }
            const session = await getWebSession(sql, req);
            const handled = await menu.handleMenuApi({
              sql, session, method: req.method, pathname: url.pathname, body,
            });
            if (handled && handled.handled) {
              sendJson(res, handled.status ?? 200, handled.json ?? {});
              return;
            }
          } catch (err) {
            if (err?.code === 'ERR_MODULE_NOT_FOUND') {
              // Module vanished between the access check and the import.
              // Fall through to the 404 below.
            } else {
              throw err;
            }
          }
        }
      }

      // --- Static UI: the landing page lives in this repo (public/index.html)
      // and is served from the same origin as the API, so the page's calls
      // are same-origin (first-party cookie, no CORS needed). Render is the
      // site; there is no separate Muse-space deployment of the UI.
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'public', 'index.html');
        try {
          const html = await fs.promises.readFile(file, 'utf8');
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) });
          res.end(html);
          return;
        } catch {
          // Missing UI file: fall through to the 404 below.
        }
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    } catch (err) {
      // A 5xx tells TextBee to retry later; do not 4xx a temporary problem.
      console.error(JSON.stringify({
        ts: new Date().toISOString(), event: 'webhook_server_error',
        error: String(err?.message ?? err),
      }));
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal error' }));
      }
    }
  });
  return server;
}

// Standalone run: node webhook.mjs
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const env = loadEnv();
  const port = Number(env.PORT ?? 3000);
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required in .env.local');
  if (!env.TEXTBEE_WEBHOOK_SECRET) throw new Error('TEXTBEE_WEBHOOK_SECRET is required in .env.local');
  if (!env.TEXTBEE_API_KEY) throw new Error('TEXTBEE_API_KEY is required in .env.local');
  const sql = neon(env.DATABASE_URL);
  const client = createTextbeeClient({ apiKey: env.TEXTBEE_API_KEY, deviceId: env.TEXTBEE_DEVICE_ID ?? null });
  const server = createServer({
    sql,
    sendSms: (to, message) => client.sendSms(to, message),
    webhookSecret: env.TEXTBEE_WEBHOOK_SECRET,
  });
  // Prune idempotency records older than the 30-day retry window.
  pruneWebhookDeliveries(sql).then((n) => {
    if (n > 0) console.log(`pruned ${n} old webhook delivery records`);
  }).catch((e) => console.error('prune failed:', String(e?.message ?? e)));
  server.listen(port, '0.0.0.0', () => {
    console.log(`StreetChat TextBee webhook listening on :${port} (POST /webhooks/textbee, GET /health)`);
  });
}
