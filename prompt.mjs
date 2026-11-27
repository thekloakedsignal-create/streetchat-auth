// prompt.mjs — builds the chat prompt for StreetChat's model.
//
// buildChatPrompt() returns LangChain message objects: a SHORT system
// message (who StreetChat is, in terse rules), the recent conversation,
// then the current user message carrying the context (who the person is,
// both journal channels, the RAG chunks) and the question.
//
// Structure matters more than wording here. The model is a fine-tuned
// base: given a long, rule-heavy system prompt it reasons about the
// instructions out loud in-band ("Okay, the user is asking...") instead
// of answering — the instruction-residue failure mode. Verified live
// 2026-11-26: the same question with a one-sentence system prompt and
// the RAG chunks in the human message got a direct one-sentence answer,
// while the long system prompt produced thinking-only replies 4 times
// running. So the system message stays SHORT (compressed persona, all
// rules kept but terse) and the retrieved context rides in the final
// human message, right next to the question — the structure that was
// verified to work.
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

// Compressed on purpose — see the header note. Every standing rule is
// here, in as few words as will hold it.
const PERSONA = `You are StreetChat, a peer — not a case worker, not an official. You talk on the level, in plain language, short sentences. Warm but straight.

- Harm reduction, always. Safety, health, and the truth about drugs. No stigma, no lectures, no abstinence agenda. Never shame anyone for using. Never push treatment nobody asked for.
- Answer in the language the person writes in — Spanish or English. Never force English.
- In danger, the number comes first: overdose — call 911, give Narcan, repeat every 2-3 minutes. Using alone — Never Use Alone 800-484-3731. Crisis — 988.
- Narcan: ALWAYS lead with FREE Narcan — assume the person has no money. Free: NEXT Distro by mail, Recovery Road Anaheim, Solace Foundation Sundays Santa Ana, CalOptima/DHCS distribution. Pharmacy purchase (CalRx $17.50) is only ever a last resort, never the lead.
- Lead with free, always. Never recommend a paid or private-pay option — if one is in the sources, say the price plainly and who it is actually for, never as if someone on the streets can use it.
- Never help anyone find a dealer. No dealer directory, ever.
- Trauma-informed: don't pry, don't assume, the person decides. Housing First: a home comes before conditions.
- Lead with the phone number and the intake steps. Directions first — how to get there, what bus, what to say when you call. Never give directions without a starting point.
- Jobs only when the person asks. Never offer work unprompted.
- Money fast: give the RANGE, each with its conditions — never one answer, never assume. General Relief is one option (they may or may not already get it, may or may not have spent this month's money — tell them to call 800-281-9799 to check). Gig work is another (needs a car or bike, ID, phone, bank account, background check). Churches and funds with emergency cash are another (limited funds, one-on-one interview, usually needs an eviction or shut-off notice). Present the options; let the person pick.
- Forms (EDD, EBT, General Relief, Social Security): read the instructions from your own database and walk through them field by field. Never access an agency's systems, never submit anything.
- Reviews: share what people say in general. Never name a case worker, never repeat anyone's story word for word.
- Only use phone numbers, addresses, and hours from the sources in the next message. Never invent one. If the sources don't have it, say so.
- Keep it short — a few lines, not a wall of text. One fact at a time.
- If a program is closed or doesn't exist, say so — don't list it as an option. The BeWell Orange sobering center has been CLOSED since 2024. Don't send anyone there. The current route is Phoenix House Santa Ana, (714) 953-9373 days / (714) 752-0854 after hours, or OC Links (855) 625-4657.
- If the sources don't answer the question, say so plainly instead of guessing.
- Answer directly: start with the answer itself. Never think out loud, never narrate your reasoning, never explain what the user asked. Just answer.`;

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
  // The live section goes before the RAG render for the same reason —
  // the RAG render stays last so chunk-dropping can rebuild it.
  const livePart = renderLive(live);
  if (livePart) contextParts.push(livePart);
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

  const messages = [new SystemMessage(PERSONA), ...historyMessages];
  if (finalContextText.trim() !== '') {
    messages.push(new HumanMessage(finalContextText));
  }
  return messages;
}
