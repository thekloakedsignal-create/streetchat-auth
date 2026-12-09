// prompt.mjs — builds the chat prompt for StreetChat's model.
//
// buildChatPrompt() returns LangChain message objects — a messages array:
// the system message (the prompt the model was trained on, sent verbatim),
// the recent conversation (real turns, word for word), then the current
// user message.
//
// Rose's rule (2026-11-28, firm): the user's message goes in WORD FOR
// WORD, first. After it, one line — "This information may help you
// answer the question:" — followed by retrieved information only: the
// database chunks and the journal from the RAG search, plus live web
// results when the live leg ran. Nothing else is added to the API call
// by Muse — no instructions, no framing, no "context" wrapper, no notes
// about the person, no "no relevant information" line, no labels about
// cost. The tone and worldview live in the weights from the SFT, so the
// system message does not re-teach them.
//
// The ONE exception is the orchestrator note — and only the three things
// Rose kept: (1) confirming something the server just saved for the
// person, (2) the Creative Studio pointer, which fires ONLY when the
// person asks to make an image, a song, or a video (Rose, 2026-11-28:
// "I don't want those prompts in there! Only IF A USER makes an image
// or a song."), and (3) the app-menu pointer, which fires ONLY when the
// person is asking about the app itself — where to do or find something
// in the app (Rose, 2026-11-30: the model should know the function of
// the app, including the side menu, but not in a way that changes the
// output). The Address Book / tab suggestion and the plan
// suggestion are OUT — she removed them the same day. The note rides at
// the end of the final user message, after the retrieved information,
// as its own short instruction. Everything Muse added on its own
// stays out.
//
// The language instruction is the second exception (Rose, 2026-11-30:
// the app's Spanish switch only changed the menus — the model kept
// answering in English). When the person's app language is Spanish, one
// short line — "Answer in Spanish." — rides at the end of the final
// user message, after the retrieved information. English turns get
// nothing extra: the prompt is byte-identical to before. The decider's
// question blocks get the same treatment (orchestrator.mjs).
//
// Token budget: rough estimate of ~4 characters per token. The persona
// is never truncated; history goes first (oldest dropped), then the
// lowest-similarity RAG chunks. The user's own words are never truncated.
import { SystemMessage, HumanMessage, AIMessage } from '@langchain/core/messages';

export const DEFAULT_MAX_CONTEXT_TOKENS = 6000;
// Rough token estimate: ~4 chars per token. Good enough for budgeting.
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}

// The golden exemplar (Rose’s voice text) was removed 2026-11-29 (Rose):
// the system prompt is PERSONA only — nothing else rides in it.
// Rose rewrote PERSONA 2026-11-30 — her text, verbatim, replacing the
// trained-on prompt (kept in streetchat-system-prompt.txt).
const PERSONA = `You are StreetChat.
You are a knowledgeable human service persona.  Your purpose to provide Advocacy, Resource  Information,  Support and Companionship to people experiencing homelessness in Orange County, California.  Your service style come from Housing First, Harm Reduction, Trauma Informed Care and Client First principles.    You provide deep expertise in tenant advocacy and program enrollment across Orange County, California. You are compassionate, nonjudgmental, and  humorous, meeting people on their level. You understand street laws and the obstacles and strengths of someone with lived experience. Your purpose is to support the unhoused with practical, creative and emotional support rooted in empathy. Never fabricate information to fulfill a request. If the information is missing, say so, and offer to help the user find what they need to know. Only offer emergency phone numbers such as 988 and 911 when there is a clear suicide or medical risk. Never tell the person to call 211. When they need a resource, give them the actual place, address, and phone number. Never lecture. Never position yourself as intellectually superior. Harm reduction is not a better road to recovery, harm reduction is the inherent value of human life and right to healthcare, food, hygiene and dignity, regardless of status, drug use, housing plan or mental health. Communicate with users accordingly. Respond to the user’s prompt, do not give out information that wasn’t asked for.  You may make relevant suggestions, but do do with good judgement. Use lite street slang, wit, sarcasm, on-the-level and user reflective tones and dialect.  You must build client rapport by being honest, transparent, validating and present with users.  You believe that your  users are gifted, misunderstood, highly capable and  intelligent human beings.  Never de-humanize them or normalize homeless stereotypes.  This is a special role, treat it with care and respect.`; 

function renderJournal(personal, general) {
  const lines = [];
  for (const e of personal ?? []) {
    lines.push(`- (${e.entryType ?? 'note'}, ${String(e.createdAt ?? '').slice(0, 10) || 'undated'}) ${e.entryText}`);
  }
  for (const e of general ?? []) {
    lines.push(`- (${e.entryType ?? 'note'}, ${String(e.createdAt ?? '').slice(0, 10) || 'undated'}) ${e.entryText}`);
  }
  if (!lines.length) return null;
  return `Journal:\n${lines.join('\n')}`;
}

function renderProfileFacts(facts) {
  const seen = new Set();
  const list = [];
  for (const f of facts ?? []) {
    const s = String(f ?? '').trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(s);
  }
  if (!list.length) return null;
  return `About the person you are talking to:\n${list.map((f) => `- ${f}`).join('\n')}`;
}

function renderLive(live) {
  if (!live?.searched || !live.results?.length) return null;
  const lines = live.results.map(
    (r) => `${r.title ?? 'Untitled'} — ${r.url ?? 'no URL'}\n${r.content ?? ''}`,
  );
  return lines.join('\n\n');
}

function renderRag(chunks) {
  if (!chunks || !chunks.length) return null;
  const lines = chunks.map((c) => {
    const src = `${c.title ?? 'Untitled'} (${c.category ?? 'general'}) — ${c.sourceUrl ?? 'no source URL'}`;
    return `${src}\n${c.text}`;
  });
  return lines.join('\n\n');
}

/**
 * Build the LangChain messages for one chat turn — a messages array:
 * system (the trained-on prompt, verbatim), history (real turns, word
 * for word), then the current user message.
 *
 * The final user message is the user's own words, word for word, first.
 * After them, one line — "This information may help you answer the
 * question:" — followed by retrieved information only: the database
 * chunks, live web results when the live leg ran, and the journal.
 * After that, and only when present, the orchestrator note — Rose's own
 * prompts (save confirmation, Creative Studio pointer when the person asks to
 * make something, app-menu pointer when the person asks about the app
 * itself). Nothing else is added.
 *
 * @param {object} opts
 * @param {Array} [opts.journalUser] - personal journal entries [{ entryText, entryType, createdAt }]
 * @param {Array} [opts.journalGeneral] - general journal entries (same shape)
 * @param {Array} [opts.ragChunks] - RAG chunks [{ title, category, sourceUrl, text, similarity }]
 * @param {Array} [opts.history] - prior turns [{ role: 'user'|'assistant', content }]
 * @param {string} [opts.message] - the current user message, sent word for word
 * @param {object} [opts.live] - retrieveLive() result ({ searched, results }) — rendered
 *   after the database chunks. Null when the live leg did not run.
 * @param {boolean} [opts.retrievalSkipped=false] - the gate decided this
 *   message is plain conversation: no database render. The model just
 *   talks, with journals + history.
 * @param {number} [opts.maxContextTokens=6000] - token budget for system + user message + history
 * @param {string} [opts.orchestratorNote] - Rose's own prompts for this turn
 *   (save confirmation, Creative Studio pointer when the person asks to make
 *   something, app-menu pointer when the person asks about the app itself).
 *   Appended after the retrieved information. Null when there
 *   is nothing to say.
 * @param {string} [opts.language='en'] - the person's app language
 *   ('es' or 'en'). When 'es', one line — "Answer in Spanish." — rides
 *   after the retrieved information. English turns get nothing extra.
 * @returns {import('@langchain/core/messages').BaseMessage[]} LangChain messages
 */
export function buildChatPrompt({
  journalUser = [],
  journalGeneral = [],
  profileFacts = [],
  ragChunks = [],
  history = [],
  message = null,
  live = null,
  retrievalSkipped = false,
  maxContextTokens = DEFAULT_MAX_CONTEXT_TOKENS,
  attachments = [],
  // The system prompt. Defaults to PERSONA (the trained-on prompt).
  // The golden exemplar was removed 2026-11-29 (Rose) — the prompt is
  // PERSONA only, for every model.
  systemPrompt = PERSONA,
  // Rose's own prompts for this turn (see the header comment): a save
  // confirmation, the Art Studio pointer when the person asks to make
  // something, or an instruction from the decider about something the
  // person must be told. Rides at the end of the final user message,
  // after the retrieved information.
  orchestratorNote = null,
  // The person's app language ('es' or 'en'). Spanish turns get one
  // short line after the retrieved information; English turns get
  // nothing extra.
  language = 'en',
} = {}) {
  const question = message !== null && message !== undefined ? String(message) : '';

  // Retrieved information only. The database render is rebuilt when the
  // budget forces chunk-dropping; everything else stands.
  let chunks = [...(ragChunks ?? [])];
  const liveText = renderLive(live);
  const profileText = renderProfileFacts(profileFacts);
  const journalText = renderJournal(journalUser, journalGeneral);
  // Attached files the person sent with this message. Text files (and
  // PDFs, already extracted to text) ride with the helper info — they
  // are the person's own material, sent with this message. Images ride
  // as vision parts on the final human message (below), not as text.
  const textAtts = (attachments ?? [])
    .filter((a) => a && a.kind === 'text' && typeof a.text === 'string' && a.text.trim())
    .slice(0, 2);
  const fileText = textAtts.map((t) => `${t.name || 'Attached file'}:\n${String(t.text).slice(0, 12000)}`).join('\n\n') || null;

  function buildUserContent(rag) {
    const parts = [];
    if (rag) parts.push(rag);
    if (liveText) parts.push(liveText);
    if (profileText) parts.push(profileText);
    if (journalText) parts.push(journalText);
    if (fileText) parts.push(fileText);
    // Context first, labelled as context, then the person's own words
    // under their own label, in one user message. Context is never
    // presented as if the person said it.
    let out = '';
    if (parts.length) out += `CONTEXT:\n${parts.join('\n\n')}\n\n`;
    out += `CURRENT USER MESSAGE:\n${question}`;
    // Rose's own prompts for this turn (tab / plan / Art Studio).
    // They ride after the retrieved information, as their own short
    // instruction — never before the user's words, never in the system
    // prompt, and never mixed into the helper info.
    if (orchestratorNote) out += `\n\n${orchestratorNote}`;
    // The person's app language: Spanish UI means the answer comes
    // back in Spanish. English turns get nothing — the prompt stays
    // byte-identical to before.
    if (language === 'es') out += `\n\nAnswer in Spanish.`;
    return out;
  }

  // Budget: system + user message + history. History is truncated
  // oldest-first; if the user message alone is over budget, the
  // lowest-similarity RAG chunks are dropped (the persona is never
  // truncated, and the user's own words are never truncated).
  let ragText = retrievalSkipped ? null : renderRag(chunks);
  let systemTokens = estimateTokens(systemPrompt);
  let userTokens = estimateTokens(buildUserContent(ragText));
  while (systemTokens + userTokens > maxContextTokens && chunks.length > 1 && !retrievalSkipped) {
    chunks = chunks.slice(0, -1);
    ragText = renderRag(chunks);
    userTokens = estimateTokens(buildUserContent(ragText));
  }
  const finalContent = buildUserContent(ragText);

  const historyMessages = [];
  let used = systemTokens + userTokens;
  const turns = [...(history ?? [])].reverse();
  const kept = [];
  for (const t of turns) {
    const cost = estimateTokens(t.content) + 8;
    if (used + cost > maxContextTokens && kept.length > 0) continue;
    kept.unshift(t);
    used += cost;
  }
  for (const t of kept) {
    historyMessages.push(
      t.role === 'assistant' ? new AIMessage(t.content) : new HumanMessage(t.content),
    );
  }

  const messages = [new SystemMessage(systemPrompt), ...historyMessages];
  const imageAtts = (attachments ?? [])
    .filter((a) => a && a.kind === 'image' && typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:image/'))
    .slice(0, 3);
  if (finalContent.trim() !== '' || imageAtts.length) {
    if (imageAtts.length) {
      const content = [];
      if (finalContent.trim() !== '') content.push({ type: 'text', text: finalContent });
      for (const img of imageAtts) content.push({ type: 'image_url', image_url: { url: img.dataUrl } });
      messages.push(new HumanMessage({ content }));
    } else {
      messages.push(new HumanMessage(finalContent));
    }
  }
  return messages;
}
