// chat.mjs — one chat turn. Every turn, signed in, anonymous, photo,
// document, and SMS, goes through the same workflow in agent.mjs:
// Gemini decides and uses tools, GLM writes the reply.
import { loadEnv } from './env.mjs';
import { runAgentTurn } from './agent.mjs';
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
export async function chat({ userId = null, user: passedUser = null, message, history = [], topK = 8, category = null, env = null, attachments = [], language = 'en', planning = false } = {}) {
  const atts = (Array.isArray(attachments) ? attachments : []).filter(
    (a) => a && (
      (a.kind === 'image' && typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:image/')) ||
      (a.kind === 'text' && typeof a.text === 'string' && a.text.trim())
    ),
  );
  let effectiveMessage = message;
  if ((!message || !String(message).trim()) && atts.length) {
    effectiveMessage = 'I attached a file. Tell me what it shows and what I should know about it.';
  }
  if (!effectiveMessage || !String(effectiveMessage).trim()) throw new Error('chat: message is required.');

  const envObj = getEnv(env);
  const lang = language === 'es' ? 'es' : 'en';
  let user = passedUser;
  if (userId && !user) {
    const sql = neon(envObj.DATABASE_URL);
    const rows = await sql`SELECT id, username, display_name, nickname, age, pets, city, profile_facts FROM users WHERE id = ${userId}`;
    user = rows[0] ?? null;
  }

  // Every turn uses the same workflow. Images and extracted documents
  // are inputs to the generation model, not a separate chat architecture.
  const agent = await runAgentTurn({
    userId,
    user,
    message: effectiveMessage,
    history,
    attachments: atts,
    env: envObj,
    language: lang,
    planning,
    topK,
  });
  const reply = cleanReply(agent.reply);
  return {
    reply,
    sources: publicSources(agent.sources ?? []),
    journalUsed: agent.journalUsed,
    sufficient: agent.sufficient,
    confidence: agent.sufficient ? 'high' : 'none',
    topSimilarity: agent.topSimilarity,
    hotlinesMatched: [],
    retrieved: agent.searched,
    usedFallback: false,
    orchestrator: {
      needsSearch: agent.searched,
      searchQuery: null,
      needsWeb: (agent.live ?? []).length > 0,
      tab: null,
      saved: agent.saved,
    },
    gate: { reason: 'agent', needSim: null, chatSim: null, margin: null, keywordBoost: 0 },
    live: (agent.live ?? []).length ? { source: 'tavily', searched: true, results: agent.live.length, note: null } : null,
    retries: 0,
    thinkingOnly: false,
    user: user ? { id: user.id, username: user.username, displayName: user.display_name } : null,
  };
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
