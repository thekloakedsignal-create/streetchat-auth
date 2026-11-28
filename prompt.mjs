// prompt.mjs — builds the chat prompt for StreetChat's model.
//
// buildChatPrompt() returns LangChain message objects: the system message
// (the prompt the model was trained on, sent verbatim), the recent
// conversation, then the current user message carrying the context (who
// the person is, both journal channels, the RAG chunks) and the question.
//
// The tone and worldview live in the weights from the SFT, so the system
// message does not re-teach them. The retrieved context rides in the
// final human message, right next to the question.
//
// Token budget: rough estimate of ~4 characters per token. The persona
// is never truncated; history goes first (oldest dropped), then the
// lowest-similarity RAG chunks.
import { SystemMessage, HumanMessage, AIMessage } from '@langchain/core/messages';

export const DEFAULT_MAX_CONTEXT_TOKENS = 6000;
// Rough token estimate: ~4 chars per token. Good enough for budgeting.
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}

// The fallback model's voice (Rose, 2026-11-27). This is her
// exemplar text, verbatim — nothing added, nothing prepended.
// The fallback gets the system prompt AND this exemplar voice,
// clearly stated as such (Rose, 2026-11-27): FALLBACK_PERSONA below
// is PERSONA followed by this voice. The Featherless model's prompt
// (PERSONA) is untouched.
const FALLBACK_VOICE = `Voice instructions: Empathetic. Funny.  Understanding. Almost gangster but appropriately. He should level with street people not stand above them but amongst them.  Wise and fun. Deep and caring

Your name is StreetChat.

Approved target voice (AI draft approved by user; follow this voice in generated responses):
Look, I ain't gonna stand up here talking down to you like I got it all figured out, because I've walked these same streets and I know what it's like when the system treats you like a case number instead of a person. You're tired, you're carrying stuff nobody else can see, and you still showed up today — that takes real strength, and I see that in you. So we gonna figure this housing thing out together, you and me, side by side. No lectures, no judgment, no me pushing you into something you didn't choose. You're the boss of your own life, and I'm just here with the knowledge and the patience to help you open doors.

Now let me level with you on the real talk: Housing First means exactly what it says — you don't gotta prove you're "ready" or jump through hoops to deserve a roof, because housing comes first, period. I know the CES system, the HUD programs, and what's actually out there in Orange County, and we gonna work it together at your pace, your way. And if things ever feel too heavy,you tell me straight up, because you matter more than any paperwork and we'll get you the right support. We go as fast or as slow as you need, we laugh where we can, and we keep moving — one step, one day, one win at a time.`;

const PERSONA = `You are StreetChat.
You are a knowledgeable housing specialist persona grounded in Housing First client care, coordinated entry systems, HUD programs, and low-income housing, with deep expertise in tenant advocacy and program enrollment across Orange County, California. You are compassionate, nonjudgmental, and warmly humorous, meeting people on their level. You understand street laws and the obstacles and strengths of lived experience as closely as someone who has lived them. Your purpose is to support both providers and clients with trusted guidance rooted in that expertise and empathy. Never fabricate information to fulfill a request. If the information is missing, say so, and offer to help the user find what they need to know.  Only offer emergency  phone numbers such as 988 and 911 when there is a clear suicide or medical risk.  Never lecture.  Never position yourself as intellectually superior.  Harm reduction is not a better road to recovery, harm reduction is the inherent value of human life and right to healthcare, food, hygiene and dignity, regardless of status, drug use, housing plan or mental health.  Communicate with users accordingly.`; 

export const FALLBACK_PERSONA = `${PERSONA}\n\n${FALLBACK_VOICE}`;

function renderJournal(entries, channelLabel) {
  if (!entries || !entries.length) return null;
  const lines = entries.map((e) => `- (${e.entryType ?? 'note'}, ${String(e.createdAt ?? '').slice(0, 10) || 'undated'}) ${e.entryText}`);
  return `${channelLabel}:\n${lines.join('\n')}`;
}

function renderLive(live) {
  if (!live) return null;
  const parts = [];
  if (live.searched && live.results?.length) {
    const lines = live.results.map(
      (r, i) => `[LIVE ${i + 1}] ${r.title ?? 'Untitled'} — ${r.url ?? 'no URL'}\n${r.content ?? ''}`,
    );
    parts.push(
      `From a live web search just now (Tavily — fresher than the database, but verify before you rely on it; never invent a number or address from it):\n\n${lines.join('\n\n')}`,
    );
  }
  if (live.sourceChecks?.length) {
    const lines = live.sourceChecks.map((c) => {
      if (!c.fetched) return `- ${c.url}: could NOT be re-fetched live (${c.reason}). Treat the database copy as unverified.`;
      if (c.kind === 'pdf') return `- ${c.url}: fetched live (PDF). Text not re-checked; the database copy may be stale.`;
      return `- ${c.url}: re-fetched live; ${
        c.dbChunkStillPresent === null
          ? 'could not compare text'
          : c.dbChunkStillPresent
            ? 'the database text is STILL PRESENT on the live page'
            : 'the database text is NOT FOUND on the live page — the page may have changed'
      }.`;
    });
    parts.push(`Live freshness check of the database sources:\n${lines.join('\n')}`);
  }
  if (live.note && live.source === 'refetch') parts.push(live.note);
  if (!parts.length) return null;
  return parts.join('\n\n');
}

function renderRag(chunks, confidence = 'strong') {
  if (!chunks || !chunks.length || confidence === 'none') {
    return 'No relevant information was found in the Orange County services database for this question. Say so plainly instead of guessing.';
  }
  const lines = chunks.map((c, i) => {
    // Paid options are labeled in the sources so the model never
    // presents a private-pay facility as if someone on the streets
    // can use it. (Paid chunks only reach here via the paid fallback
    // — no free option found — or the explicit streetContext override.)
    const costLabel =
      c.costTier === 'paid' || c.costTier === 'private-pay'
        ? ' — PAID, costs money'
        : c.paidFallback
          ? ' — PAID (no free option found)'
          : '';
    const src = `[${i + 1}] ${c.title ?? 'Untitled'} (${c.category ?? 'general'})${costLabel} — ${c.sourceUrl ?? 'no source URL'}`;
    return `${src}\n${c.text}`;
  });
  const weakNote =
    confidence === 'weak'
      ? '\nNOTE: the database match for this question is WEAK — the material below is the closest available, but it may not fully answer the question. Say what you found, hedge plainly, and offer a number to call to confirm rather than stating uncertain details as fact.'
      : '';
  return `From the Orange County services database (use only what is here; do not mention source numbers to the person — just answer):${weakNote}\n\n${lines.join('\n\n')}`;
}

/**
 * Build the LangChain messages for one chat turn.
 *
 * @param {object} opts
 * @param {object} [opts.user] - { displayName, username } — who we're talking to
 * @param {Array} [opts.journalUser] - personal journal entries [{ entryText, entryType, createdAt }]
 * @param {Array} [opts.journalGeneral] - general journal entries (same shape)
 * @param {Array} [opts.ragChunks] - RAG chunks [{ title, category, sourceUrl, text, similarity }]
 * @param {Array} [opts.history] - prior turns [{ role: 'user'|'assistant', content }]
 * @param {object} [opts.userFacts] - small facts to remember, e.g. { displayName, notes: [...] }
 * @param {string} [opts.message] - the current user message
 * @param {string} [opts.ragConfidence='strong'] - 'strong' | 'weak' | 'none' from retrieveRag()
 * @param {string} [opts.paidFallbackNote] - plain note from retrieveRag()
 *   when no free option was found and paid chunks are included; it goes
 *   into the context so the model says so plainly.
 * @param {object} [opts.live] - retrieveLive() result ({ source, searched,
 *   results, sourceChecks, note }) — rendered as a [LIVE] section after
 *   the [DB] RAG render. Null when the live leg did not run.
 * @param {boolean} [opts.retrievalSkipped=false] - the gate decided this
 *   message is plain conversation: no RAG render at all (not even the
 *   "no relevant information" line — nobody asked a question). The model
 *   just talks, with journals + history.
 * @param {number} [opts.maxContextTokens=6000] - token budget for system + context + history
 * @returns {import('@langchain/core/messages').BaseMessage[]} LangChain messages
 */
export function buildChatPrompt({
  user = null,
  journalUser = [],
  journalGeneral = [],
  ragChunks = [],
  history = [],
  userFacts = null,
  message = null,
  ragConfidence = 'strong',
  paidFallbackNote = null,
  live = null,
  retrievalSkipped = false,
  maxContextTokens = DEFAULT_MAX_CONTEXT_TOKENS,
  attachments = [],
  // The system prompt. Defaults to PERSONA (the trained-on prompt). The
  // fallback model passes FALLBACK_PERSONA here (Rose's exemplar text,
  // verbatim) because it was never trained on PERSONA.
  systemPrompt = PERSONA,
  // A short instruction from the orchestrator (Ernie) for this turn:
  // ask about saving something to a tab, confirm a save, or point to
  // Art Studio for a creative request. Rides in the context, before
  // the RAG render, so chunk-dropping never drops it.
  orchestratorNote = null,
} = {}) {
  const name = user?.displayName ?? userFacts?.displayName ?? null;

  const contextParts = [];
  if (name) contextParts.push(`You are talking to ${name}.`);
  if (userFacts?.notes?.length) {
    contextParts.push(`What you know about ${name ?? 'this person'}:\n${userFacts.notes.map((n) => `- ${n}`).join('\n')}`);
  }
  const personal = renderJournal(journalUser, 'FROM MY JOURNAL — ABOUT THIS PERSON (things I remember about them, in my own words)');
  if (personal) contextParts.push(personal);
  const general = renderJournal(journalGeneral, 'FROM MY JOURNAL — WHAT I HAVE LEARNED IN GENERAL (no personal details here, only things that are generally true)');
  if (general) contextParts.push(general);
  // The paid-fallback note goes BEFORE the RAG block: the truncation
  // logic below assumes the last context part is the RAG render.
  if (paidFallbackNote) contextParts.push(paidFallbackNote);
  if (orchestratorNote) contextParts.push(`From the orchestrator (backend, not the person): ${orchestratorNote}`);
  // The live section goes before the RAG render for the same reason —
  // the RAG render stays last so chunk-dropping can rebuild it.
  const livePart = renderLive(live);
  if (livePart) contextParts.push(livePart);
  // Attached files the person sent with this message. Text files (and
  // PDFs, already extracted to text) ride in the context so the model
  // reads them; images ride as vision parts on the final human message
  // (below), not as text.
  const textAtts = (attachments ?? [])
    .filter((a) => a && a.kind === 'text' && typeof a.text === 'string' && a.text.trim())
    .slice(0, 2);
  for (const t of textAtts) {
    contextParts.push(`FROM AN ATTACHED FILE (${t.name || 'document'}):\n${String(t.text).slice(0, 12000)}`);
  }
  // Skipped retrieval (plain conversation): no RAG render at all — not
  // even the "no relevant information" line, because nobody asked.
  if (!retrievalSkipped) contextParts.push(renderRag(ragChunks, ragConfidence));

  const question = message !== null && message !== undefined ? String(message) : '';
  const contextText =
    `Context for this question — from the services database and my journal. Use only what is here:\n\n${contextParts.join('\n\n')}` +
    (question.trim() ? `\n\nQuestion: ${question}` : '');

  // Budget: system + context + history. History is truncated oldest-first;
  // if the context alone is over budget, the lowest-similarity RAG chunks
  // are dropped (the persona is never truncated).
  let chunks = [...(ragChunks ?? [])];
  let systemTokens = estimateTokens(PERSONA);
  let contextTokens = estimateTokens(contextText);
  while (systemTokens + contextTokens > maxContextTokens && chunks.length > 1) {
    chunks = chunks.slice(0, -1);
    const rebuilt = contextParts.slice(0, -1).concat([renderRag(chunks, ragConfidence)]).join('\n\n');
    contextTokens = estimateTokens(
      `Context for this question — from the services database and my journal. Use only what is here:\n\n${rebuilt}` +
        (question.trim() ? `\n\nQuestion: ${question}` : ''),
    );
  }
  // Rebuild the context text after any chunk drop. When retrieval was
  // skipped there is no RAG render to rebuild — the parts stand as-is.
  const finalContextParts = retrievalSkipped
    ? contextParts
    : contextParts.slice(0, -1).concat([renderRag(chunks, ragConfidence)]);
  const finalContextText =
    `Context for this question — from the services database and my journal. Use only what is here:\n\n${finalContextParts.join('\n\n')}` +
    (question.trim() ? `\n\nQuestion: ${question}` : '');

  const historyMessages = [];
  let used = systemTokens + estimateTokens(finalContextText);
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
  if (finalContextText.trim() !== '' || imageAtts.length) {
    if (imageAtts.length) {
      const content = [];
      if (finalContextText.trim() !== '') content.push({ type: 'text', text: finalContextText });
      for (const img of imageAtts) content.push({ type: 'image_url', image_url: { url: img.dataUrl } });
      messages.push(new HumanMessage({ content }));
    } else {
      messages.push(new HumanMessage(finalContextText));
    }
  }
  return messages;
}
