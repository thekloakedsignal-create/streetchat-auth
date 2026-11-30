// chat.mjs — StreetChat's brain: one function that turns a message into a reply.
//
//   chat({ userId, message, history }) ->
//     { reply, sources, journalUsed, sufficient, topSimilarity }
//
// The flow:
//   0. Orchestrator (orchestrator.mjs, Ernie 5.5 free): reads the message
//      and decides — database search, and exactly what the embedding
//      model should pull; web search, only when the database is probably
//      not enough; memory to write; what belongs in a tab. It replaces
//      the old gate (gate.mjs is kept only as a fallback when Ernie
//      cannot be reached). Plain conversation skips retrieval entirely.
//   1. Resolve the user (display name) from auth.mjs when a userId is given.
//   2. RAG retrieval (rag.mjs) + live web (live.mjs, Tavily, only when
//      the orchestrator said the database is probably not enough):
//      the tiny EMBEDDING model (qwen3-embedding-0-6b, 0.6B, via the Neon
//      AI Gateway) turns the orchestrator's search query into numbers;
//      vector search over the database applies the metadata tag filters
//      (cost_tier, no_id_needed, walk_in) with the street-context defaults
//      (free first, paid excluded). The chat model never searches tags
//      and never reads embeddings — retrieval is the system's job,
//      generation is the model's job.
//   3. Journal context (journals.mjs): the personal journal for this user
//      and the general journal, both by embedding similarity + recency.
//      The gate's message embedding is reused, so the gateway is called
//      once for the whole turn (twice when the gate skips retrieval and
//      journals embed the message themselves).
//   4. Prompt (prompt.mjs): persona + journals + RAG chunks + live results
//      + history. When retrieval was skipped, no RAG block at all.
//   5. Model (model.mjs): TEMPORARY (Rose 2026-11-29) — Ernie on
//      OpenRouter answers all chat turns while the main model trains;
//      Featherless is bypassed, not removed (see ROUTE_ALL_TO_ERNIE
//      in model.mjs). It answers ONLY from the retrieved chunks.
//
// If the primary model's key is missing, chat() fails immediately with a
// clear error naming the missing env var — never a fake reply, never a
// hardcoded fallback answer. The live model call is blocked until Rose
// provides the key.
//
// A streaming variant (chatStream) yields reply chunks as they arrive.
import { loadEnv } from './env.mjs';
import { retrieveRagWithLive, tavilySearch } from './live.mjs';
import { needsRetrieval } from './gate.mjs';
import { decide, runSaves, tabInstruction } from './orchestrator.mjs';
import { buildChatPrompt } from './prompt.mjs';
import { getJournalContext } from './journals.mjs';
import { getFallbackModel, getPrimaryModel, getImageModel, fallbackAvailable, invokeWithRetries } from './model.mjs';
import { getUserById } from './auth.mjs';
import { neon } from '@neondatabase/serverless';
import { PDFParse } from 'pdf-parse';

function getEnv(overrides) {
  return { ...loadEnv(), ...(overrides ?? {}) };
}

// --- Attachments (upload button) ----------------------------------------
// Raw client attachments -> the normalized form buildChatPrompt expects:
//   { kind: 'image', dataUrl, name } — sent to the model as vision
//   { kind: 'text', text, name }   — rides in the prompt context
// The model is vision-capable, so images go straight to it; PDFs are
// extracted to text here (pdf-parse) so the model reads the document.
// Anything else (bad kind, oversize, unreadable PDF) is dropped, never
// an error — the turn still answers from the message alone.
const MAX_ATTACHMENTS = 3;
const MAX_ATTACH_IMAGE_DATA_URL = 2 * 1024 * 1024; // ~2 MB data URL
const MAX_ATTACH_PDF_BYTES = 5 * 1024 * 1024; // 5 MB PDF
const MAX_ATTACH_TEXT_CHARS = 20000;
export async function normalizeAttachments(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const a of list.slice(0, MAX_ATTACHMENTS)) {
    if (!a || typeof a !== 'object') continue;
    const name = typeof a.name === 'string' ? a.name.slice(0, 120) : 'file';
    if (a.kind === 'image' && typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:image/') && a.dataUrl.length <= MAX_ATTACH_IMAGE_DATA_URL) {
      out.push({ kind: 'image', dataUrl: a.dataUrl, name });
    } else if (a.kind === 'text' && typeof a.text === 'string' && a.text.trim()) {
      out.push({ kind: 'text', text: a.text.slice(0, MAX_ATTACH_TEXT_CHARS), name });
    } else if (a.kind === 'pdf' && typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:application/pdf')) {
      try {
        const b64 = a.dataUrl.split(',')[1] || '';
        const buf = Buffer.from(b64, 'base64');
        if (buf.length > MAX_ATTACH_PDF_BYTES) continue;
        const parser = new PDFParse({ data: buf });
        const parsed = await parser.getText();
        await parser.destroy();
        const text = String(parsed.text || '').trim();
        if (text) out.push({ kind: 'text', text: text.slice(0, MAX_ATTACH_TEXT_CHARS), name });
      } catch {
        // Unreadable PDF — drop it; the turn still answers from the message.
      }
    }
  }
  return out;
}

// Gate + retrieval + journals for one turn, shared by chat() and
// chatStream(). The orchestrator (Ernie, orchestrator.mjs) decides:
// does this need the database, and exactly what should the embedding
// model pull? Does it need the web? What belongs in a tab?
// If the orchestrator cannot be reached, the old gate answers instead,
// so a bad orchestrator call never drops a resource request.
// Returns { gate, rag, journals, decision } where rag is null when the
// orchestrator said no retrieval (plain conversation — no RAG, no web).
// The journal feeds the prompt build — it is an input, not a gate. If
// there is nothing in it (a brand-new account) or the lookup fails, the
// prompt builds without it and the model answers anyway. A journal
// failure never stops the response.
const EMPTY_JOURNALS = { personal: [], general: [], entries: [] };
async function safeJournalContext({ userId, queryText = null, queryEmbedding = null, envObj }) {
  try {
    return await getJournalContext({ userId, queryText, queryEmbedding, limit: 3, env: envObj });
  } catch (e) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'journal_context_failed', error: String(e?.message ?? e).slice(0, 200) }));
    return EMPTY_JOURNALS;
  }
}

// Nothing before the model may stop the response. If the database search
// fails, the turn falls back to a live web search, and if that fails too,
// the model still answers with no retrieved context.
async function safeRetrieve({ query, topK, category, queryEmbedding, envObj, live }) {
  try {
    return await retrieveRagWithLive({ query, topK, category, queryEmbedding, env: envObj, live });
  } catch (e) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'rag_failed_web_fallback', error: String(e?.message ?? e).slice(0, 200) }));
  }
  let results = [];
  try {
    results = await tavilySearch(query, { env: envObj });
  } catch (e) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'web_fallback_failed', error: String(e?.message ?? e).slice(0, 200) }));
  }
  return {
    query,
    queryEmbedding: queryEmbedding ?? null,
    chunks: [],
    topSimilarity: 0,
    sufficient: false,
    confidence: 'none',
    hotlinesMatched: [],
    paidFallbackNote: null,
    live: {
      source: 'tavily',
      searched: results.length > 0,
      results,
      sourceChecks: [],
      note: results.length
        ? `The services database could not be searched, so this turn used a live web search (Tavily) instead — ${results.length} result(s).`
        : 'The services database could not be searched and the live web search returned nothing. Answer from what you know, and say plainly when you do not know something.',
    },
  };
}

async function gatherContext({ message, topK, category, userId, envObj, history = [], forceSkipRetrieval = false }) {
  if (forceSkipRetrieval) {
    const journals = await safeJournalContext({ userId, queryText: message, envObj });
    return { gate: { retrieve: false, reason: 'attachment-only' }, rag: null, journals, decision: null };
  }
  // Known facts first: what the app already remembers about this person
  // (private journal), so the decider asks only for what is actually
  // missing. Safe: a journal failure just means no known facts, never a
  // failed turn.
  const knownJournals = await safeJournalContext({ userId, queryText: message, envObj });
  // Orchestrator first. On any failure, fall back to the gate.
  let decision = null;
  try {
    decision = await decide({ message, history, facts: knownJournals.personal, env: envObj });
  } catch (e) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'orchestrator_failed', error: String(e?.message ?? e).slice(0, 200) }));
    decision = null;
  }
  if (!decision) {
    // The gate decides when the orchestrator could not be reached. If
    // the gate itself fails, the turn still goes on — search the
    // database with the raw message and let the web fallback catch it.
    let gate;
    try {
      gate = await needsRetrieval(message, { env: envObj });
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'gate_failed', error: String(e?.message ?? e).slice(0, 200) }));
      gate = { retrieve: false, reason: 'gate-failed', semantic: null, keyword: { matched: false, signals: [] }, queryEmbedding: null };
    }
    if (!gate.retrieve) {
      // No search needed means no search at all — not the resource
      // database, and not the journal either.
      return { gate, rag: null, journals: EMPTY_JOURNALS, decision: null };
    }
    const rag = await safeRetrieve({
      query: message,
      topK,
      category,
      queryEmbedding: gate.queryEmbedding ?? undefined,
      envObj,
    });
    const journals = await safeJournalContext({ userId, queryEmbedding: rag.queryEmbedding, envObj });
    return { gate, rag, journals, decision: null };
  }
  if (decision?.needs_info && Array.isArray(decision.questions) && decision.questions.length) {
    // A fact needed to find the right resource is missing: the questions
    // go out as a block in the chat, with no search and no main-model
    // call this turn. The person's answers inform the next search.
    return {
      gate: { retrieve: false, reason: 'needs-info', semantic: null, keyword: { matched: false, signals: [] }, queryEmbedding: null },
      rag: null,
      journals: knownJournals,
      decision,
    };
  }
  const gate = {
    retrieve: decision.needs_search,
    reason: decision.needs_search ? 'orchestrator-search' : 'orchestrator-chat',
    semantic: null,
    keyword: { matched: false, signals: [] },
    queryEmbedding: null,
  };
  if (!decision.needs_search) {
    // No search needed means no search at all — not the resource
    // database, and not the journal either. Straight to the model.
    return { gate, rag: null, journals: EMPTY_JOURNALS, decision };
  }
  // The orchestrator's search_query is exactly what the embedding
  // model pulls — not the whole message. The web leg runs only when
  // the orchestrator said the database is probably not enough.
  const rag = await safeRetrieve({
    query: decision.search_query || message,
    topK,
    category,
    envObj,
    live: decision.needs_web,
  });
  const journals = await safeJournalContext({
    userId,
    queryEmbedding: rag.queryEmbedding,
    envObj,
  });
  return { gate, rag, journals, decision };
}

function promptFor({ journals, rag, history, message, gate, attachments = [], systemPrompt = undefined, orchestratorNote = null }) {
  return buildChatPrompt({
    journalUser: journals.personal,
    journalGeneral: journals.general,
    ragChunks: rag ? rag.chunks : [],
    history,
    message,
    live: rag ? rag.live : null,
    retrievalSkipped: !gate.retrieve,
    attachments,
    orchestratorNote,
    ...(systemPrompt ? { systemPrompt } : {}),
  });
}

// The model sometimes wraps its reasoning in <think>...</think> blocks.
// Those are reasoning, not the answer: strip them before the reply
// reaches the person. Two shapes occur (verified live 2026-11-26):
//   - a proper <think>...</think> block, and
//   - the thinking text with only a closing </think> — the opening tag
//     never arrives in `content` (the server drops it), so the block is
//     recognized by its closing tag. Everything up to the first </think>
//     is dropped, but only when it appears near the start (within the
//     first 2000 chars) so a stray tag can never eat a real answer.
export function stripThinkBlocks(text) {
  let out = String(text ?? '');
  out = out.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const closeIdx = out.search(/<\/think>/i);
  if (closeIdx >= 0 && closeIdx < 2000) out = out.slice(closeIdx + '</think>'.length);
  out = out.replace(/<think>[\s\S]*$/gi, '');
  return out;
}

// The fine-tuned model sometimes thinks out loud in-band ("Okay, the user
// is asking...", "I should...") before answering. The prompt tells it not
// to; when it does anyway and an answer follows, strip the leading thinking
// paragraphs so the person only sees the answer. The strip only applies
// when at least 50 characters of non-thinking text remain — if the model
// only thought and never answered, nothing is hidden, and the reply is
// what it is (that case needs a prompt/decoding fix, not a stripper).
const THINK_OPENERS = [
  /^(okay,?\s+)?(the\s+)?user\s+(is\s+asking|asked|wants?|needs?|is\s+looking|probably)\b.{0,600}?\n\n/is,
  /^(let me think|i should|i need to|first,?\s+(the\s+)?user\b).{0,600}?\n\n/is,
];

function stripThinkingRaw(text) {
  let out = String(text ?? '');
  for (let i = 0; i < 3; i++) {
    let stripped = out;
    for (const re of THINK_OPENERS) {
      const m = stripped.match(re);
      if (m) {
        stripped = stripped.slice(m[0].length).trim();
        break;
      }
    }
    if (stripped === out) break;
    out = stripped;
  }
  return out;
}

export function stripThinking(text) {
  const stripped = stripThinkingRaw(text);
  return stripped.length >= 50 ? stripped : String(text ?? '');
}

// True when the reply is only thinking out loud, with no answer after it
// (e.g. "Hmm, the user is asking where to get Narcan... I should give
// them the practical options!" and then nothing). The model sometimes
// treats the thinking preamble as a complete turn and stops.
export function isThinkingOnly(text) {
  const withoutThink = stripThinkBlocks(text);
  return stripThinkingRaw(withoutThink).length < 50;
}

// Collapse degenerate repetition: runs of 4+ identical punctuation marks
// ("!!!!...") or the same word 4+ times in a row. The fine-tuned model
// occasionally degenerates into such a loop instead of stopping; this is
// a display guard, not an edit of what the model said — it only removes
// the runaway repetition.
export function cleanReply(text) {
  let out = String(text ?? '');
  out = stripThinkBlocks(out);
  out = stripThinking(out);
  out = out.replace(/([^\w\s])\1{3,}/g, '$1');
  out = out.replace(/\b(\w+)(\s+\1){3,}\b/gi, '$1');
  return out.trim();
}

function replyText(res) {
  // Reasoning (if the server returns it) lives in additional_kwargs or in
  // content blocks of type 'reasoning' — never in what the user sees.
  // Only plain text blocks reach the reply.
  const c = res.content;
  let text;
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    text = c
      .map((p) => {
        if (typeof p === 'string') return p;
        if (p && p.type === 'text') return p.text ?? '';
        return ''; // skip 'reasoning' and any other non-text block
      })
      .join('');
  } else text = String(c ?? '');
  return cleanReply(text);
}

function publicSources(chunks) {
  return (chunks ?? []).map((c) => ({
    title: c.title,
    category: c.category,
    sourceUrl: c.sourceUrl,
    similarity: c.similarity,
    snippet: String(c.text ?? '').slice(0, 300),
    // IDs so the page can star a source into the user's starred list
    // (POST /api/menu/stars). Without them the Starred view has nothing
    // to save — it must not fall back to a hardcoded list.
    chunkId: c.chunkId ?? c.chunk_id ?? null,
    documentId: c.documentId ?? c.document_id ?? null,
  }));
}

// --- Phone-number verification -------------------------------------------
// The model sometimes invents a plausible-looking phone number (wrong
// digits, right shape) even though the prompt says to use only numbers
// from the sources. A wrong number is the worst failure for this app —
// someone calls it in a crisis. So every phone-like string in the reply
// is checked against the retrieved chunks (digit-normalized, so format
// differences don't matter) plus the safety numbers from the persona.
// Any number that isn't in either gets flagged, not silently served:
// the reply gains a plain "couldn't verify this number — double-check
// before you call" note, and the caller gets the list in
// `unverifiedNumbers`. This is a guard, not a cure — the durable fix is
// grounding-focused examples in the SFT corpus.
const TRUSTED_NUMBERS = new Set([
  '911', '988',
  '8004843731', // Never Use Alone
  '8009720590', // SafeSpot
  '8556254657', // OC Links
  '7149539373', // Phoenix House Santa Ana (business hours)
  '7147520854', // Phoenix House Santa Ana (after hours)
]);

function normalizeDigits(s) {
  const d = String(s ?? '').replace(/\D/g, '');
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
}

function extractPhoneNumbers(text) {
  const found = new Map();
  for (const m of String(text ?? '').matchAll(/(?:\+?1[-. ]?)?\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}/g)) {
    const digits = normalizeDigits(m[0]);
    if (digits.length === 10) found.set(digits, m[0]);
  }
  return found;
}

export function verifyPhoneNumbers(reply, chunks) {
  const inSources = new Set();
  for (const c of chunks ?? []) {
    for (const m of String(c.text ?? '').matchAll(/(?:\+?1[-. ]?)?\(?\d{3}\)?[-. ]?\d{3}[-. ]?\d{4}/g)) {
      const digits = normalizeDigits(m[0]);
      if (digits.length === 10) inSources.add(digits);
    }
  }
  const inReply = extractPhoneNumbers(reply);
  const unverified = [];
  for (const [digits, shown] of inReply) {
    if (!inSources.has(digits) && !TRUSTED_NUMBERS.has(digits)) {
      unverified.push({ digits, shown });
    }
  }
  return unverified;
}

/**
 * One chat turn.
 *
 * @param {object} opts
 * @param {string|null} [opts.userId] - the user's UUID (null = anonymous; no personal journal)
 * @param {string} opts.message - the user's message
 * @param {Array} [opts.history] - prior turns [{ role: 'user'|'assistant', content }]
 * @param {number} [opts.topK=8] - RAG chunks to retrieve
 * @param {string} [opts.category] - per-category RAG filter
 * @param {object} [opts.env] - env overrides (defaults to loadEnv())
 * @returns {Promise<{reply, sources, journalUsed, sufficient, topSimilarity, user,
 *   retrieved, gate, live}>} — retrieved=false when the gate skipped
 *   retrieval (plain conversation); gate carries the reason + scores;
 *   live carries the Tavily/re-fetch summary when retrieval ran.
 */
export async function chat({ userId = null, message, history = [], topK = 8, category = null, env = null, attachments = [] } = {}) {
  // attachments: already-normalized by normalizeAttachments() (the
  // webhook does that); anything not in that shape is dropped here.
  const atts = (Array.isArray(attachments) ? attachments : []).filter(
    (a) => a && ((a.kind === 'image' && typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:image/')) || (a.kind === 'text' && typeof a.text === 'string' && a.text.trim())),
  );
  let effectiveMessage = message;
  let forceSkipRetrieval = false;
  if ((!message || !String(message).trim()) && atts.length) {
    effectiveMessage = 'I attached a file. Tell me what it shows and what I should know about it.';
    forceSkipRetrieval = true;
  }
  if (!effectiveMessage || !String(effectiveMessage).trim()) throw new Error('chat: message is required.');
  const envObj = getEnv(env);

  // Fail fast on the model before spending a gateway call on retrieval.
  // TEMPORARY (Rose 2026-11-29): Ernie while the main model trains —
  // see ROUTE_ALL_TO_ERNIE in model.mjs. Featherless is bypassed,
  // not removed.
  // Photos: Ernie rejects image input (404 "No endpoints found that
  // support image input"), so a turn carrying a photo goes to the
  // vision-capable image model instead. Text-only turns use the
  // primary as before.
  const hasImage = atts.some((a) => a.kind === 'image');
  const model = hasImage ? getImageModel(envObj) : getPrimaryModel(envObj);

  let user = null;
  if (userId) {
    const sql = neon(envObj.DATABASE_URL);
    user = await getUserById(sql, userId);
  }

  const { gate, rag, journals, decision } = await gatherContext({ message: effectiveMessage, topK, category, userId, envObj, history, forceSkipRetrieval });

  // Orchestrator saves (backend only): memory, and anything the person
  // explicitly asked to save — a contact, an appointment, a goal.
  // Runs before the prompt, so the main model can confirm the save.
  let saved = [];
  if (decision && userId) {
    try {
      const sql = neon(envObj.DATABASE_URL);
      ({ saved } = await runSaves({ sql, userId, decision, env: envObj }));
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'orchestrator_saves_failed', error: String(e?.message ?? e).slice(0, 200) }));
    }
  }
  // Missing facts: the questions go out as a block instead of an answer —
  // no search ran, no model call happens this turn. The person's answers
  // inform the next search.
  if (decision?.needs_info && Array.isArray(decision.questions) && decision.questions.length) {
    return {
      reply: null,
      questions: decision.questions,
      sources: [],
      journalUsed: { personal: journals.personal.length, general: journals.general.length },
      sufficient: false,
      confidence: 'none',
      topSimilarity: 0,
      hotlinesMatched: [],
      retrieved: false,
      usedFallback: false,
      orchestrator: decision ? {
        needsSearch: decision.needs_search,
        searchQuery: decision.search_query,
        needsWeb: decision.needs_web,
        needsInfo: true,
        tab: decision.tab,
        saved,
      } : null,
      gate: {
        reason: gate.reason,
        needSim: gate.semantic?.needSim ?? null,
        chatSim: gate.semantic?.chatSim ?? null,
        margin: gate.semantic?.margin ?? null,
        keywordBoost: gate.semantic?.keywordBoost ?? 0,
      },
      live: null,
      retries: 0,
      thinkingOnly: false,
      unverifiedNumbers: [],
      user: user ? { id: user.id, username: user.username, displayName: user.display_name } : null,
    };
  }
  // Rose's own prompts for this turn (see prompt.mjs): a save
  // confirmation, the Art Studio pointer — and only when the person
  // asks to make an image, a song, or a video — or an instruction from
  // the decider about something the person must be told. Nothing else
  // rides here.
  const notes = [];
  const tabNote = decision ? tabInstruction(decision) : null;
  if (tabNote) notes.push(tabNote);
  if (decision?.creative_type) {
    notes.push(`The person wants to make a ${decision.creative_type}${decision.creative_prompt ? `: ${decision.creative_prompt}` : ''}. Tell them they can make it in Art Studio from the menu.`);
  }
  if (decision?.inform) notes.push(decision.inform);
  const orchestratorNote = notes.length ? notes.join(' ') : null;

  const messages = promptFor({ journals, rag, history, message: effectiveMessage, gate, attachments: atts, orchestratorNote });

  // TEMPORARY (Rose 2026-11-29): the primary model is Ernie while the
  // main model trains (see ROUTE_ALL_TO_ERNIE in model.mjs). Only after
  // three failed primary responses does the live OpenRouter fallback
  // model answer — a real model call, never a pre-written script. The
  // fallback uses the same system prompt (PERSONA) — the golden exemplar
  // is out. If no fallback key is set, the primary error propagates as
  // before.
  let res;
  let usedFallback = false;
  let activeMessages = messages;
  let imageDropped = false;
  try {
    res = await invokeWithRetries(model, messages, { maxAttempts: 3 });
  } catch (err) {
    if (hasImage) {
      // The fallback (Ernie) cannot read images either — sending it the
      // same messages would fail the same way. Answer from the words
      // instead, and say plainly the photo could not be read (below).
      const textMessages = promptFor({ journals, rag, history, message: effectiveMessage, gate, attachments: atts.filter((a) => a.kind !== 'image'), orchestratorNote });
      res = await invokeWithRetries(getFallbackModel(envObj), textMessages, { maxAttempts: 2 });
      activeMessages = textMessages;
      usedFallback = true;
      imageDropped = true;
    } else {
      if (!fallbackAvailable(envObj)) throw err;
      const fallbackModel = getFallbackModel(envObj);
      res = await invokeWithRetries(fallbackModel, activeMessages, { maxAttempts: 2 });
      usedFallback = true;
    }
  }
  let reply = replyText(res);
  let retries = 0;
  let thinkingOnly = isThinkingOnly(reply);
  // The model sometimes answers with only a thinking preamble and stops.
  // One retry with a warmer temperature usually gets the direct answer.
  // If the retry also only thinks, do NOT serve the thinking to the
  // person — return a short honest message instead. The retry uses
  // whichever model answered.
  if (thinkingOnly) {
    const retryModel = usedFallback
      ? getFallbackModel(envObj, { temperature: 0.7 })
      : hasImage
        ? getImageModel(envObj, { temperature: 0.7 })
        : getPrimaryModel(envObj, { temperature: 0.7 });
    const retryRes = await invokeWithRetries(retryModel, activeMessages);
    const retryReply = replyText(retryRes);
    retries = 1;
    if (!isThinkingOnly(retryReply)) {
      reply = retryReply;
      thinkingOnly = false;
    } else {
      reply = "Sorry, I couldn't get an answer right now. Try again in a bit.";
    }
  }

  // Phone-number guard: flag any number in the reply that isn't in the
  // retrieved sources (or the persona's safety numbers). On a skipped
  // turn there are no sources, so any number the model gives is flagged.
  const unverifiedNumbers = verifyPhoneNumbers(reply, rag ? rag.chunks : []);
  if (unverifiedNumbers.length) {
    const shown = unverifiedNumbers.map((n) => n.shown).join(', ');
    reply = `${reply}\n\nHeads up: I couldn't verify this number in my sources — please double-check it before you call: ${shown}.`;
  }
  // The photo could not be read (the image model failed and the answer
  // came from the words alone). Say so plainly instead of pretending
  // the photo was seen.
  if (imageDropped) {
    reply = `${reply}\n\nHeads up: I couldn't read the photo you sent, so this answer is from your message only. Try sending the photo again in a bit.`;
  }

  return {
    reply,
    sources: publicSources(rag ? rag.chunks : []),
    journalUsed: { personal: journals.personal.length, general: journals.general.length },
    sufficient: rag ? rag.sufficient : false,
    confidence: rag ? rag.confidence : 'none',
    topSimilarity: rag ? rag.topSimilarity : 0,
    hotlinesMatched: rag ? rag.hotlinesMatched : [],
    retrieved: gate.retrieve,
    usedFallback,
    orchestrator: decision ? {
      needsSearch: decision.needs_search,
      searchQuery: decision.search_query,
      needsWeb: decision.needs_web,
      tab: decision.tab,
      saved,
    } : null,
    gate: {
      reason: gate.reason,
      needSim: gate.semantic?.needSim ?? null,
      chatSim: gate.semantic?.chatSim ?? null,
      margin: gate.semantic?.margin ?? null,
      keywordBoost: gate.semantic?.keywordBoost ?? 0,
    },
    live: rag
      ? { source: rag.live.source, searched: rag.live.searched, results: rag.live.results.length, note: rag.live.note }
      : null,
    retries,
    thinkingOnly,
    unverifiedNumbers,
    user: user ? { id: user.id, username: user.username, displayName: user.display_name } : null,
  };
}

/**
 * Streaming variant. Yields reply text chunks as they arrive from the model.
 * Same retrieval + prompt as chat(); the returned value is an async generator.
 * Usage: for await (const piece of chatStream({...})) process.stdout.write(piece);
 */
export async function* chatStream({ userId = null, message, history = [], topK = 8, category = null, env = null } = {}) {
  if (!message || !String(message).trim()) throw new Error('chatStream: message is required.');
  const envObj = getEnv(env);
  // TEMPORARY (Rose 2026-11-29): Ernie while the main model trains —
  // see ROUTE_ALL_TO_ERNIE in model.mjs.
  const model = getPrimaryModel(envObj);

  const { gate, rag, journals, decision } = await gatherContext({ message, topK, category, userId, envObj, history });

  const streamNote = [decision ? tabInstruction(decision) : null, decision?.inform].filter(Boolean).join(' ') || null;
  const messages = promptFor({ journals, rag, history, message, gate, orchestratorNote: streamNote });

  const stream = await model.stream(messages);
  for await (const chunk of stream) {
    yield replyText(chunk);
  }
}

// CLI smoke check: verifies the missing-key error path without a live call.
//   node chat.mjs "where can I get Narcan?"
// With FEATHERLESS_API_KEY + FEATHERLESS_MODEL set, this does a real turn.
if (import.meta.url === `file://${process.argv[1]}`) {
  const message = process.argv[2];
  if (!message) {
    console.error('Usage: node chat.mjs "your message"');
    process.exit(1);
  }
  try {
    const out = await chat({ message });
    console.log(out.reply);
    console.log('\n--- sources ---');
    for (const s of out.sources) console.log(`[${s.similarity.toFixed(3)}] ${s.title} (${s.category}) — ${s.sourceUrl}`);
    console.log(`journal used: personal=${out.journalUsed.personal} general=${out.journalUsed.general} | sufficient=${out.sufficient}`);
  } catch (e) {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  }
}
