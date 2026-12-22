// journals.mjs — StreetChat's dual autobiographical journals, plus the
// person's own diary.
//
// Two channels, one table (journal_entries):
//   personal: user_id = a user's UUID. The model's own journal of that
//             person — what happened, what matters, what to remember.
//             Written in readable plain language, first person, a few
//             sentences, warm, no jargon, never clinical, never judgmental.
//             The person can read their own journal.
//   general:  user_id IS NULL. What the model learned that is generally
//             true — a service detail, a process, a pattern. NEVER personal
//             data: no names, no phone numbers, no addresses, no case
//             details. The writer refuses to put personal data in the
//             general journal, and the guard is checked in code before
//             anything is written.
//
// And one authorship split (the `source` column) that decides what the
// person SEES:
//   source = 'model' (default): written by the AI — its own journal about
//             the person (conversation summaries, facts it was asked to
//             remember). This is the model's memory. It is NEVER shown in
//             the person's Journal tab.
//   source = 'user': written by the person themself — a Journal-tab entry
//             (words, a photo) or an Art Studio item they saved to their
//             journal. The Journal tab shows ONLY source='user'.
//
// An entry may also carry media (media_kind + media_url): a photo the
// person uploaded in the Journal, or an Art Studio item saved to the
// journal. media_url is a data URL (image/audio, up to 5 MB) or a remote
// URL (video). Media-only entries carry no text and are not embedded —
// the embedding model must never be fed a data URL.
//
// Retrieval (getJournalContext) returns the most relevant recent entries
// from BOTH channels, labeled by channel, for the prompt builder.
//
// Env: DATABASE_URL, NEON_AI_GATEWAY_BASE_URL, NEON_AI_GATEWAY_TOKEN
// (read from .env.local via loadEnv(); never printed). The model calls in
// summarizeToJournal() also need the primary model's key — TEMPORARY
// (Rose 2026-11-29): Ernie while the main model trains (see
// ROUTE_ALL_TO_ERNIE in model.mjs).
import { neon } from '@neondatabase/serverless';
import { SystemMessage, HumanMessage } from '@langchain/core/messages';
import { loadEnv } from './env.mjs';
import { embedText, getEnv as ragEnv } from './rag.mjs';
import { getPrimaryModel, invokeWithRetries } from './model.mjs';

export const ENTRY_TYPES = ['session', 'learning', 'preference', 'milestone'];
export const MAX_ENTRY_CHARS = 2000;

// Who wrote the entry: 'user' (the person themself) or 'model' (the AI's
// own journal about them). The Journal tab shows only 'user'.
export const SOURCES = ['user', 'model', 'studio'];
// Media kinds an entry may carry (a Journal photo upload, or an Art
// Studio item saved to the journal).
export const MEDIA_KINDS = ['image', 'audio', 'video'];
// Data-URL media is stored as base64 text; 5 MB decoded is the cap.
export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;

/**
 * Estimated decoded byte size of a media URL: for a data URL, the base64
 * payload decoded (~3/4 of its length); 0 for a remote URL (no bytes
 * stored). Used to enforce MAX_MEDIA_BYTES before anything is written.
 */
export function mediaBytes(mediaUrl) {
  if (typeof mediaUrl !== 'string' || !mediaUrl.startsWith('data:')) return 0;
  const b64 = mediaUrl.split(',')[1] || '';
  return Math.ceil(b64.length * 3 / 4);
}

function getEnv(overrides) {
  return { ...loadEnv(), ...(overrides ?? {}) };
}

function getSql(env) {
  const dbUrl = env.DATABASE_URL;
  if (!dbUrl) throw new Error('Missing env var DATABASE_URL — set it in .env.local.');
  return neon(dbUrl);
}

function vecString(vec) {
  return '[' + vec.join(',') + ']';
}

// --- Personal-data guard (general journal) ---------------------------------
// Patterns that must never appear in a general-journal entry.
const PHONE_RE = /(?:\+?1[-. ]?)?(?:\(?\d{3}\)?[-. ]?)\d{3}[-. ]\d{4}\b/;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const ADDRESS_RE = /\b\d{1,5}\s+(?:[A-Za-z]+\s+){0,3}(?:st|street|ave|avenue|blvd|boulevard|dr|drive|ln|lane|ct|court|rd|road|way|pl|place)\b/i;

/**
 * True when `text` looks like it contains personal data.
 * `names` is an optional list of the person's name parts (first/last) to
 * refuse as well. This is a safety net, not a guarantee — the summarizer
 * prompt also instructs the model to strip personal details, and a human
 * review of general entries is still wise before they are treated as
 * shared knowledge.
 */
export function containsPersonalData(text, names = []) {
  const t = String(text ?? '');
  if (PHONE_RE.test(t)) return true;
  if (EMAIL_RE.test(t)) return true;
  if (ADDRESS_RE.test(t)) return true;
  for (const n of names) {
    if (n && String(n).length >= 3 && t.toLowerCase().includes(String(n).toLowerCase())) return true;
  }
  return false;
}

// --- Writer ----------------------------------------------------------------

/**
 * Store one journal entry and embed it for later retrieval.
 * @param {object} opts
 * @param {string|null} opts.userId - UUID for the personal journal, null for general
 * @param {string} opts.entryText - plain readable prose, first person, a few sentences
 * @param {string} [opts.entryType='session'] - session | learning | preference | milestone
 * @param {string} [opts.source='model'] - 'user' (the person wrote/saved it) or 'model' (the AI wrote it)
 * @param {string|null} [opts.mediaKind] - 'image' | 'audio' | 'video', when the entry carries media
 * @param {string|null} [opts.mediaUrl] - data URL (image/audio) or remote URL (video)
 * @returns {Promise<{id, userId, entryType, source, mediaKind, mediaUrl, createdAt}>}
 */
export async function writeJournalEntry({ userId = null, entryText, entryType = 'session', source = 'model', mediaKind = null, mediaUrl = null, env = null } = {}) {
  const text = String(entryText ?? '').trim().slice(0, MAX_ENTRY_CHARS);
  if (!text && !mediaUrl) throw new Error('writeJournalEntry: entryText or media is required.');
  if (!ENTRY_TYPES.includes(entryType)) throw new Error(`writeJournalEntry: entryType must be one of ${ENTRY_TYPES.join(', ')}.`);
  if (!SOURCES.includes(source)) throw new Error(`writeJournalEntry: source must be one of ${SOURCES.join(', ')}.`);
  if (mediaKind !== null && !MEDIA_KINDS.includes(mediaKind)) throw new Error(`writeJournalEntry: mediaKind must be one of ${MEDIA_KINDS.join(', ')}.`);
  if (mediaUrl !== null && mediaUrl !== undefined && typeof mediaUrl !== 'string') throw new Error('writeJournalEntry: mediaUrl must be a string.');
  if (mediaUrl) {
    const isData = mediaUrl.startsWith('data:');
    const isRemote = /^https?:\/\//.test(mediaUrl);
    if (!isData && !isRemote) throw new Error('writeJournalEntry: mediaUrl must be a data URL or an http(s) URL.');
    if (mediaBytes(mediaUrl) > MAX_MEDIA_BYTES) throw new Error('writeJournalEntry: media is too large (5 MB max).');
  }
  if (mediaKind && !mediaUrl) throw new Error('writeJournalEntry: mediaKind needs mediaUrl.');
  const envObj = getEnv(env);
  // Media-only entries have no text to embed — and a data URL must never
  // be fed to the embedding model. Their embedding stays NULL, so the
  // journal search (which requires a non-NULL embedding) skips them.
  const vec = text && source === 'model' ? await embedText(text, envObj) : null;
  const sql = getSql(envObj);
  const rows = await sql.query(
    `INSERT INTO journal_entries (user_id, entry_text, entry_type, source, media_kind, media_url, embedding)
     VALUES ($1, $2, $3, $4, $5, $6, $7::vector) RETURNING id, user_id, entry_type, source, media_kind, media_url, created_at`,
    [userId, text, entryType, source, mediaKind, mediaUrl, vec ? vecString(vec) : null],
  );
  const r = rows[0];
  return { id: r.id, userId: r.user_id, entryType: r.entry_type, source: r.source, mediaKind: r.media_kind, mediaUrl: r.media_url, createdAt: r.created_at };
}

// --- Summarizer ------------------------------------------------------------

const PERSONAL_PROMPT = `You are StreetChat, writing in your own journal about the person you just talked with. Write a short entry, first person, a few sentences, plain warm language, no jargon, no clinical words, never judgmental. Say what happened, what matters about this person, and what you want to remember next time — their preferences, what cheers them up, what they need space around, how they like to learn, what they are working toward. Keep it short. Write as yourself, about your own experience of the conversation. Do not invent anything the person did not say or do.`;

const GENERAL_PROMPT = `You are StreetChat, writing in your general journal — the things you learn that are true for anyone, not about one person. Read the conversation below. Did you learn anything generally true: a service detail, a process, a pattern, something about how Orange County services work? If yes, write ONE short entry, a few sentences, plain language, with NO personal details at all: no names, no phone numbers, no addresses, no case details, nothing about the person you talked with. If nothing generally true was learned, reply with exactly the single word NONE and nothing else.`;

// The model's internal reasoning must never reach the journal. Same strip
// as cleanReply() in chat.mjs (local copy to avoid a circular import).
function stripThinkBlocks(text) {
  let out = String(text ?? '');
  out = out.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const closeIdx = out.search(/<\/think>/i);
  if (closeIdx >= 0 && closeIdx < 2000) out = out.slice(closeIdx + '</think>'.length);
  out = out.replace(/<think>[\s\S]*$/gi, '');
  return out;
}
const THINK_OPENERS = [
  /^(okay,?\s+)?(the\s+)?user\s+(is\s+asking|asked|wants?|needs?|is\s+looking|probably)\b.{0,600}?\n\n/is,
  /^(let me think|i should|i need to|first,?\s+(the\s+)?user\b).{0,600}?\n\n/is,
];
function stripThinking(text) {
  let out = String(text ?? '');
  for (let i = 0; i < 3; i++) {
    let stripped = out;
    for (const re of THINK_OPENERS) {
      const m = stripped.match(re);
      if (m) { stripped = stripped.slice(m[0].length).trim(); break; }
    }
    if (stripped === out) break;
    out = stripped;
  }
  return out.length >= 50 ? out : String(text ?? '');
}
function cleanJournalText(text) {
  return stripThinking(stripThinkBlocks(text)).trim();
}

async function modelText(model, systemPrompt, userContent) {
  const res = await invokeWithRetries(model, [new SystemMessage(systemPrompt), new HumanMessage(userContent)]);
  const c = res.content;
  let text;
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) text = c.map((p) => (typeof p === 'string' ? p : p.text ?? '')).join('');
  else text = String(c ?? '');
  return cleanJournalText(text);
}

/**
 * Ask the model to write journal entries from a conversation.
 * One personal entry (about this user) and, separately, a general entry
 * ONLY when the conversation taught something generally true.
 *
 * @param {object} opts
 * @param {string} opts.userId - the user's UUID (personal journal)
 * @param {Array|string} opts.transcript - [{role, content}] turns, or plain text
 * @param {object} [opts.model] - a LangChain chat model (created if omitted; needs the primary model's key)
 * @param {string[]} [opts.names] - the person's name parts, for the general-journal guard
 * @returns {Promise<{personal: object|null, general: object|null, generalSkippedReason: string|null}>}
 * @throws when the primary model's key is missing (no fake entries are ever written)
 */
export async function summarizeToJournal({ userId, transcript, model = null, names = [], env = null } = {}) {
  if (!userId) throw new Error('summarizeToJournal: userId is required — the personal journal belongs to a person.');
  if (!transcript || (Array.isArray(transcript) && !transcript.length)) {
    throw new Error('summarizeToJournal: transcript is required.');
  }
  const text = Array.isArray(transcript)
    ? transcript.map((t) => `${t.role === 'assistant' ? 'StreetChat' : 'Person'}: ${t.content}`).join('\n')
    : String(transcript);
  const llm = model ?? getPrimaryModel(env);

  const result = { personal: null, general: null, generalSkippedReason: null };

  const personalText = await modelText(llm, PERSONAL_PROMPT, text);
  if (personalText) {
    result.personal = await writeJournalEntry({ userId, entryText: personalText, entryType: 'session', env });
  }

  const generalText = await modelText(llm, GENERAL_PROMPT, text);
  if (!generalText || generalText.trim().toUpperCase() === 'NONE') {
    result.generalSkippedReason = 'nothing generally true was learned in this conversation';
  } else if (containsPersonalData(generalText, names)) {
    result.generalSkippedReason = 'the general entry contained personal data, so it was refused and not written';
  } else {
    result.general = await writeJournalEntry({ userId: null, entryText: generalText, entryType: 'learning', env });
  }
  return result;
}

// --- Retrieval -------------------------------------------------------------

/**
 * Get the journal context for one chat turn: the most relevant recent
 * entries from BOTH channels, labeled by channel.
 *
 * @param {object} opts
 * @param {string|null} opts.userId - the user's UUID (null = general channel only)
 * @param {number[]} [opts.queryEmbedding] - 1024-dim embedding (reuse the RAG one)
 * @param {string} [opts.queryText] - embedded when queryEmbedding is not given
 * @param {number} [opts.limit=5] - entries per channel
 * @returns {Promise<{personal: Array, general: Array, entries: Array}>}
 *   each entry: { id, channel: 'personal'|'general', entryText, entryType, createdAt, similarity, score }
 */
export async function getJournalContext({ userId = null, queryEmbedding = null, queryText = null, limit = 5, env = null } = {}) {
  const envObj = getEnv(env);
  const vec = queryEmbedding ?? (queryText ? await embedText(queryText, envObj) : null);
  if (!vec) throw new Error('getJournalContext: pass queryEmbedding or queryText.');
  const sql = getSql(envObj);
  const rows = await sql.query(
    `SELECT entry_id, channel, entry_text, entry_type, created_at, similarity, score
     FROM search_journal_entries($1::vector, $2, $3)`,
    [vecString(vec), userId, limit],
  );
  const entries = rows.map((r) => ({
    id: r.entry_id,
    channel: r.channel,
    entryText: r.entry_text,
    entryType: r.entry_type,
    createdAt: r.created_at,
    similarity: Number(r.similarity),
    score: Number(r.score),
  }));
  return {
    personal: entries.filter((e) => e.channel === 'personal'),
    general: entries.filter((e) => e.channel === 'general'),
    entries,
  };
}
