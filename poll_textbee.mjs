// TextBee polling fallback for testing before a public URL exists.
// Polls GET /api/v1/gateway/messages?direction=received with cursor
// pagination (per the TextBee docs: order=asc with a `from` timestamp, then
// follow nextCursor until hasMore is false, then resume from the last
// nextCursor on the next poll) and feeds each new received SMS through the
// same handleIncomingSms() the webhook server uses.
// State (cursor + from) persists in data/textbee_poll_state.json (data/ is
// gitignored). Run this OR the webhook server, not both at once: both would
// process the same incoming message.
// Usage:
//   node poll_textbee.mjs --once [--from 2026-11-27T00:00:00Z]
//   node poll_textbee.mjs [--interval 15] [--state data/textbee_poll_state.json]
// Never logs message text or a personal phrase: phone number + event only.
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { loadEnv } from './env.mjs';
import { neon } from '@neondatabase/serverless';
import { handleIncomingSms, createTextbeeClient } from './sms.mjs';

const env = loadEnv();
if (!env.TEXTBEE_API_KEY) throw new Error('TEXTBEE_API_KEY is required in .env.local');
if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required in .env.local');

const args = process.argv.slice(2);
function flagValue(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? (args[i + 1] ?? null) : null;
}
const once = args.includes('--once');
const intervalSec = Number(flagValue('--interval') ?? 15) || 15;
const fromOverride = flagValue('--from');
const statePath = flagValue('--state') ?? 'data/textbee_poll_state.json';

const sql = neon(env.DATABASE_URL);
const client = createTextbeeClient({ apiKey: env.TEXTBEE_API_KEY, deviceId: env.TEXTBEE_DEVICE_ID ?? null });

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return { cursor: null, from: fromOverride ?? new Date().toISOString() };
  }
}

function saveState(state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
}

function apiGet(pathname) {
  return new Promise((resolve, reject) => {
    const req = https.get(`https://api.textbee.dev${pathname}`, {
      headers: { 'x-api-key': env.TEXTBEE_API_KEY },
    }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
  });
}

function log(event, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...extra }));
}

// One full sweep: walk cursor pages until hasMore is false.
// Returns the state to persist.
async function sweep(state) {
  const seenInRun = new Set();
  let cursor = state.cursor ?? null;
  let from = state.from;
  let pages = 0;
  let processed = 0;

  for (;;) {
    const q = new URLSearchParams({
      direction: 'received', order: 'asc', limit: '100',
    });
    if (cursor) q.set('cursor', cursor);
    else if (from) q.set('from', from);
    const res = await apiGet(`/api/v1/gateway/messages?${q.toString()}`);
    if (res.status === 400 && cursor) {
      // Stale/invalid cursor: restart from now rather than failing forever.
      log('poll_cursor_invalid', {});
      cursor = null;
      from = new Date().toISOString();
      continue;
    }
    if (res.status !== 200) {
      throw new Error(`messages API returned ${res.status}: ${res.body.slice(0, 200)}`);
    }
    const page = JSON.parse(res.body);
    const messages = page.data ?? [];
    pages++;
    for (const m of messages) {
      if (!m?._id || seenInRun.has(m._id)) continue;
      seenInRun.add(m._id);
      const sender = m.sender;
      const text = m.message ?? '';
      if (typeof sender !== 'string' || !text) continue;
      const { phone, reply } = await handleIncomingSms(sql, { sender, text });
      processed++;
      log('poll_message_handled', { phone, smsId: m._id });
      if (reply) {
        const sent = await client.sendSms(phone, reply);
        log('poll_reply_sent', { phone, ok: sent.ok, batchId: sent.batchId ?? null });
      }
    }
    const meta = page.meta ?? {};
    cursor = meta.nextCursor ?? null;
    if (!meta.hasMore) break;
    if (pages > 50) throw new Error('too many pages in one sweep, aborting');
  }
  return { cursor, from };
}

async function main() {
  const state = loadState();
  if (fromOverride && !state.cursor) state.from = fromOverride;
  for (;;) {
    try {
      const next = await sweep(state);
      state.cursor = next.cursor;
      state.from = next.from;
      saveState(state);
      log('poll_sweep_done', { cursor: state.cursor ? 'set' : 'none' });
    } catch (err) {
      log('poll_sweep_error', { error: String(err?.message ?? err) });
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, intervalSec * 1000));
  }
}

main();
