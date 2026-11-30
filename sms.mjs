// StreetChat SMS channel: TextBee client + the incoming-message flow.
// Guest chat by default; sign in with LOGIN to reach an account.
// One account per person, shared by web and SMS. The phone number is a
// communication channel, never identity: it is only the lookup key for the
// server-managed session. No personal data is disclosed before login, and a
// personal phrase is never logged or stored anywhere except as an Argon2id
// hash in the users table (see auth.mjs).
import https from 'node:https';
import { loginUser, getUserById, GENERIC_FAILURE } from './auth.mjs';
import { chat } from './chat.mjs';
import {
  createSession,
  findSessionByChannelKey,
  revokeSessionById,
} from './sessions.mjs';

// Reply texts (kept short: these travel as SMS).
export const SMS_GREETING =
  'Hi, this is StreetChat. Reply with your username (first and last name) to log in.';
export const SMS_PHRASE_PROMPT = 'Thanks. Now reply with your personal phrase.';
export const SMS_HELP =
  'StreetChat: Text STATUS to check your login, or LOGOUT to log out. Your account and saved things are the same on the web and by text.';
export const SMS_LOGGED_OUT =
  'You have been logged out of StreetChat on this phone. Text LOGIN to log in again, or text your question to chat as a guest.';
// First text from a number that is not signed in: the person is told they
// are chatting as a guest and how to reach their account. Rides at the
// start of the reply to that first text, before the answer.
export const SMS_GUEST_INTRO =
  'You are chatting as a guest. If you want your account and saved things, text LOGIN to sign in.';
export const SMS_GUEST_HELP =
  'StreetChat: text your question and I will answer. To use your account, text LOGIN to sign in.';
export const SMS_NOT_LOGGED_IN =
  'You are not logged in. Text LOGIN to sign in, or just text your question to chat as a guest.';

export function loggedInReply(displayName) {
  return `You're logged in as ${displayName}. Text HELP for options, LOGOUT to log out.`;
}

/** Normalize a sender number to E.164-ish form for use as a session key. */
export function normalizePhone(raw) {
  const digits = String(raw ?? '').replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) return digits;
  if (/^1\d{10}$/.test(digits)) return `+${digits}`;
  if (/^\d{10}$/.test(digits)) return `+1${digits}`;
  return digits;
}

// --- TextBee send client (Node built-in https; proxy env vars stay intact) ---

export function createTextbeeClient({ apiKey, deviceId = null }) {
  if (!apiKey) throw new Error('TEXTBEE_API_KEY is required');
  function request(method, path, body) {
    return new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = https.request(`https://api.textbee.dev${path}`, {
        method,
        headers: {
          'x-api-key': apiKey,
          'Content-Type': 'application/json',
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        },
      }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => resolve({ status: res.statusCode, body: b }));
      });
      req.on('error', reject);
      req.setTimeout(20000, () => req.destroy(new Error('timeout')));
      if (data) req.write(data);
      req.end();
    });
  }

  return {
    /** Send one SMS. Returns { ok, batchId } or { ok: false, status, error }. */
    async sendSms(to, message) {
      const payload = { message, recipients: [to] };
      if (deviceId) payload.deviceId = deviceId;
      const res = await request('POST', '/api/v1/gateway/send-sms', payload);
      if (res.status !== 200) {
        return { ok: false, status: res.status, error: res.body.slice(0, 200) };
      }
      let parsed = {};
      try { parsed = JSON.parse(res.body); } catch { /* keep {} */ }
      return { ok: true, batchId: parsed.data?.smsBatchId ?? null };
    },
  };
}

// --- Incoming-message state machine ---
// handleIncomingSms returns { phone, reply } (reply may be null = stay silent)
// and never sends anything itself: the caller (webhook server or poller)
// delivers the reply through the TextBee client. That keeps this function
// testable without sending a real SMS.
// Chat turns additionally return { segments, userId, chatted: true },
// where segments is the reply split for SMS by splitSms().
// A text thread keeps its own history (sms_history, newest 6 turns), so the
// decider and the model see what was already said — the same history the
// web client passes. Without it, every text is judged alone and the system
// re-asks questions the person already answered. A thread belongs to an
// account: logged-in history is keyed by user_id, guest history by phone
// with user_id NULL, so one account's thread never shows in another's.

function normName(s) {
  return String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function logEvent(event, phone, extra = {}) {
  // Log sender number + event type only. Never message text, never a phrase.
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, phone, ...extra }));
}

async function getConversation(sql, phone) {
  const rows = await sql`
    SELECT phone_number, state, pending_username, updated_at FROM sms_conversations
    WHERE phone_number = ${phone}`;
  return rows[0] ?? null;
}

async function setConversation(sql, phone, state, pendingUsername) {
  await sql`
    INSERT INTO sms_conversations (phone_number, state, pending_username, updated_at)
    VALUES (${phone}, ${state}, ${pendingUsername}, now())
    ON CONFLICT (phone_number) DO UPDATE
      SET state = EXCLUDED.state, pending_username = EXCLUDED.pending_username,
          updated_at = now()`;
}

async function clearConversation(sql, phone) {
  await sql`DELETE FROM sms_conversations WHERE phone_number = ${phone}`;
}

const SMS_MAX_SEGMENTS = 5;
const SMS_SEGMENT_CHARS = 150;
const SMS_MORE_SUFFIX = '… (more on the web)';

/**
 * Split a reply into SMS segments of at most 150 chars each, breaking on
 * word boundaries (whitespace is kept at the end of the segment it follows,
 * so joining the segments with '' reproduces the input exactly). A single
 * word longer than 150 chars is hard-split. If the reply needs more than
 * 5 segments, only the first 5 are kept and '… (more on the web)' is
 * appended to the last one (trimming it first so it still fits in 150).
 */
export function splitSms(text) {
  const s = String(text ?? '').trim();
  if (!s) return [];
  const segments = [];
  let start = 0;
  while (start < s.length) {
    if (s.length - start <= SMS_SEGMENT_CHARS) {
      segments.push(s.slice(start));
      break;
    }
    // Last whitespace strictly inside the 150-char window (so the segment
    // including that whitespace still fits in 150 chars).
    let breakAt = -1;
    for (let i = start + SMS_SEGMENT_CHARS - 1; i > start; i--) {
      if (/\s/.test(s[i])) { breakAt = i; break; }
    }
    if (breakAt === -1) {
      // No word boundary in the window: hard-split at 150 chars.
      segments.push(s.slice(start, start + SMS_SEGMENT_CHARS));
      start += SMS_SEGMENT_CHARS;
    } else {
      segments.push(s.slice(start, breakAt + 1));
      start = breakAt + 1;
    }
  }
  if (segments.length > SMS_MAX_SEGMENTS) {
    const kept = segments.slice(0, SMS_MAX_SEGMENTS);
    let last = kept[SMS_MAX_SEGMENTS - 1];
    if (last.length + SMS_MORE_SUFFIX.length > SMS_SEGMENT_CHARS) {
      last = last.slice(0, SMS_SEGMENT_CHARS - SMS_MORE_SUFFIX.length).trimEnd();
    }
    kept[SMS_MAX_SEGMENTS - 1] = last + SMS_MORE_SUFFIX;
    return kept;
  }
  return segments;
}

// A guest's first text gets the sign-in explanation. The window is 30
// minutes of no texts: after that, the next text is a first text again.
const GUEST_TIMEOUT_MS = 30 * 60 * 1000;
function isFirstGuestText(convo) {
  if (!convo || convo.state !== 'guest') return true;
  const last = convo.updated_at ? new Date(convo.updated_at).getTime() : 0;
  return Number.isNaN(last) || Date.now() - last > GUEST_TIMEOUT_MS;
}

// --- SMS conversation history (sms_history) ---
// The newest 6 turns (user + assistant) for one thread, oldest first, in
// the [{ role, content }] shape chat() takes. Only real chat turns are
// recorded: commands and login-flow messages are not part of the
// conversation the model needs to see.
// A thread belongs to an account: logged-in turns are keyed by user_id,
// so one account's thread never shows in another account's thread, on
// any phone. Guest turns have user_id NULL and are keyed by phone number,
// so a guest thread never mixes with any account's thread. The scope is
// the isolation — LOGOUT deletes nothing, because the next account (or
// guest) on the same phone simply queries a different scope.
const SMS_HISTORY_TURNS = 6;

async function getSmsHistory(sql, phone, userId) {
  const rows = userId
    ? await sql`
        SELECT role, content FROM sms_history
        WHERE user_id = ${userId}
        ORDER BY created_at DESC, id DESC
        LIMIT ${SMS_HISTORY_TURNS * 2}`
    : await sql`
        SELECT role, content FROM sms_history
        WHERE user_id IS NULL AND phone_number = ${phone}
        ORDER BY created_at DESC, id DESC
        LIMIT ${SMS_HISTORY_TURNS * 2}`;
  return rows.reverse().map((r) => ({ role: r.role, content: r.content }));
}

async function recordSmsTurn(sql, phone, userId, userText, assistantText) {
  await sql`
    INSERT INTO sms_history (phone_number, user_id, role, content)
    VALUES (${phone}, ${userId}, 'user', ${userText})`;
  await sql`
    INSERT INTO sms_history (phone_number, user_id, role, content)
    VALUES (${phone}, ${userId}, 'assistant', ${assistantText})`;
  // Keep only the newest 6 turns for this thread.
  if (userId) {
    await sql`
      DELETE FROM sms_history WHERE user_id = ${userId}
        AND id NOT IN (
          SELECT id FROM sms_history WHERE user_id = ${userId}
          ORDER BY created_at DESC, id DESC LIMIT ${SMS_HISTORY_TURNS * 2})`;
  } else {
    await sql`
      DELETE FROM sms_history WHERE user_id IS NULL AND phone_number = ${phone}
        AND id NOT IN (
          SELECT id FROM sms_history WHERE user_id IS NULL AND phone_number = ${phone}
          ORDER BY created_at DESC, id DESC LIMIT ${SMS_HISTORY_TURNS * 2})`;
  }
}

/**
 * Handle one incoming SMS. `sql` is the Neon client.
 * Returns { phone, reply } where reply is the text to send back, or null
 * for no reply (empty message).
 * `opts.chatFn` is the chat turn function (defaults to the real `chat`
 * from chat.mjs); tests pass a stub. A message that is not a command goes
 * through chatFn with the thread's history and returns
 * { phone, reply, segments, userId, chatted: true }; if the chat call
 * fails, a generic sorry reply is returned with chatted: false.
 * A number with no live session chats as a guest (userId null, nothing
 * saved) unless it texts LOGIN, which starts the sign-in flow; the first
 * guest text also carries the sign-in explanation.
 */
export async function handleIncomingSms(sql, { sender, text }, opts = {}) {
  const chatFn = opts.chatFn ?? chat;
  const phone = normalizePhone(sender);
  const body = String(text ?? '').trim();
  if (!phone || !body) return { phone, reply: null };

  // 1. Live SMS session for this number? Then the person is logged in.
  const session = await findSessionByChannelKey(sql, 'sms', phone);
  if (session.ok) {
    const user = await getUserById(sql, session.session.userId);
    const displayName = user?.display_name ?? 'StreetChat';
    const command = body.toUpperCase();
    if (command === 'LOGIN') {
      logEvent('sms_login_already', phone, {});
      return { phone, reply: `You're already logged in as ${displayName}.` };
    }
    if (command === 'LOGOUT') {
      await revokeSessionById(sql, session.session.id);
      await clearConversation(sql, phone);
      logEvent('sms_logout', phone, { ok: true });
      return { phone, reply: SMS_LOGGED_OUT };
    }
    if (command === 'HELP') {
      logEvent('sms_help', phone, {});
      return { phone, reply: SMS_HELP };
    }
    if (command === 'STATUS') {
      logEvent('sms_status', phone, {});
      return { phone, reply: `You're logged in as ${displayName}.` };
    }
    logEvent('sms_message_while_logged_in', phone, {});
    try {
      const history = await getSmsHistory(sql, phone, session.session.userId);
      const out = await chatFn({ userId: session.session.userId, message: body, history });
      // A questions turn: the block goes out as plain text, no model
      // reply. The person's answers inform the next search.
      const questions = Array.isArray(out?.questions) ? out.questions.filter(Boolean) : [];
      const reply = questions.length
        ? questions.map((q, i) => `${i + 1}. ${q}`).join('\n')
        : (out?.reply ?? '');
      if (reply) await recordSmsTurn(sql, phone, session.session.userId, body, reply);
      return {
        phone,
        reply,
        segments: splitSms(reply),
        userId: session.session.userId,
        chatted: true,
      };
    } catch (err) {
      // Log the error message only — never the message text.
      console.error(JSON.stringify({
        ts: new Date().toISOString(), event: 'sms_chat_error', phone,
        error: String(err?.message ?? err),
      }));
      return {
        phone,
        reply: 'Sorry — I hit a problem answering that. Try again in a bit.',
        chatted: false,
      };
    }
  }

  // 2. No live session: a guest chats, or the person signs in with LOGIN.
  // A half-finished login is picked up where it left off.
  const convo = await getConversation(sql, phone);
  if (convo?.state === 'awaiting_username') {
    const username = normName(body);
    if (!username) {
      return { phone, reply: 'Please reply with your username (first and last name).' };
    }
    await setConversation(sql, phone, 'awaiting_phrase', username);
    logEvent('sms_username_received', phone, {});
    return { phone, reply: SMS_PHRASE_PROMPT };
  }

  if (convo?.state === 'awaiting_phrase') {
    // `body` is the personal phrase. It is passed straight to loginUser
    // and never logged, never stored, never echoed back.
    const result = await loginUser(sql, { username: convo.pending_username, phrase: body });
    if (!result.ok) {
      // Identical generic message whether the username or the phrase was wrong:
      // no enumeration, and the DB lockout in loginUser still applies.
      await clearConversation(sql, phone);
      logEvent('sms_login_failed', phone, {});
      return { phone, reply: GENERIC_FAILURE };
    }
    await clearConversation(sql, phone);
    await createSession(sql, { userId: result.user.id, channel: 'sms', channelKey: phone });
    logEvent('sms_login_ok', phone, {});
    return { phone, reply: loggedInReply(result.user.displayName) };
  }

  const command = body.toUpperCase();
  if (command === 'LOGIN') {
    await setConversation(sql, phone, 'awaiting_username', null);
    logEvent('sms_login_start', phone, {});
    return { phone, reply: SMS_GREETING };
  }
  if (command === 'HELP') {
    logEvent('sms_guest_help', phone, {});
    return { phone, reply: SMS_GUEST_HELP };
  }
  if (command === 'STATUS' || command === 'LOGOUT') {
    logEvent('sms_guest_not_logged_in', phone, {});
    return { phone, reply: SMS_NOT_LOGGED_IN };
  }

  // Guest chat: the question is answered with no account, nothing saved.
  // The first text from a number that is not signed in also explains how
  // to reach their account. After 30 minutes with no texts, the next text
  // is a first text again.
  const firstText = isFirstGuestText(convo);
  logEvent(firstText ? 'sms_guest_first' : 'sms_guest_message', phone, {});
  try {
    const history = await getSmsHistory(sql, phone, null);
    const out = await chatFn({ userId: null, message: body, history });
    // A questions turn: the block goes out as plain text, no model reply.
    // The person's answers inform the next search.
    const questions = Array.isArray(out?.questions) ? out.questions.filter(Boolean) : [];
    let reply = questions.length
      ? questions.map((q, i) => `${i + 1}. ${q}`).join('\n')
      : (out?.reply ?? '');
    const bareReply = reply;
    if (firstText && reply) reply = `${SMS_GUEST_INTRO}\n\n${reply}`;
    await setConversation(sql, phone, 'guest', null);
    if (bareReply) await recordSmsTurn(sql, phone, null, body, bareReply);
    return {
      phone,
      reply,
      segments: splitSms(reply),
      userId: null,
      chatted: true,
    };
  } catch (err) {
    // Log the error message only — never the message text.
    console.error(JSON.stringify({
      ts: new Date().toISOString(), event: 'sms_guest_chat_error', phone,
      error: String(err?.message ?? err),
    }));
    return {
      phone,
      reply: 'Sorry — I hit a problem answering that. Try again in a bit.',
      chatted: false,
    };
  }
}
