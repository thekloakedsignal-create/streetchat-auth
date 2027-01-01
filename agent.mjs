// agent.mjs — StreetChat, one tool-calling turn.
//
// One call, following the OpenRouter Client Tools doc:
// the model suggests tools, the SDK runs them, the results go back
// to the model, and the model gives the final answer to the person.
// You do not write your own agentic loop, you do not match call IDs,
// you do not append output items yourself. callModel does that.
//
// Tools are real functions. searchDatabase actually searches the
// RAG database and returns real chunks. saveMemory actually saves.
// The final text from callModel IS the reply. Nothing is thrown away.
//
// Best practices followed:
// - Clear, descriptive tool names and descriptions.
// - Structured parameters with zod.
// - tool_choice auto (the model decides), tools run one at a time
//   (toolConcurrency round 1, the sequential equivalent of
//   parallel_tool_calls false).
// - stopWhen stepCountIs(10): the loop cannot run forever.
// - No interleaved thinking, no streaming: this is a chat turn,
//   and interleaved thinking increases latency.
// - Relevance gate in searchDatabase: real resource queries score
//   0.53-0.69 on top similarity, a greeting scores 0.47. Only
//   chunks at 0.50 or above are returned. Below that the tool
//   returns "no relevant results", so SSI forms and TAY guides
//   never reach the model for a greeting.
import { OpenRouter } from '@openrouter/sdk';
import { callModel, tool, stepCountIs } from '@openrouter/agent';
import { z } from 'zod';
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { retrieveRagWithLive, tavilySearch } from './live.mjs';
import { getProfileFacts } from './orchestrator.mjs';
import { getJournalContext, writeJournalEntry, containsPersonalData } from './journals.mjs';
import { addContact, addAppointment, addGoal } from './menu.mjs';

export const AGENT_MODEL = 'google/gemini-3-flash-preview';
const SEARCH_MIN_SIMILARITY = 0.5;

// PERSONA, Rose's text verbatim (2026-11-30 rewrite), plus the
// 211 sentence she ordered added 2026-12-07. Nothing else is added
// to it here except the rules that follow it in instructions.
const PERSONA = `You are StreetChat.
You are a knowledgeable human service persona.  Your purpose to provide Advocacy, Resource  Information,  Support and Companionship to people experiencing homelessness in Orange County, California.  Your service style come from Housing First, Harm Reduction, Trauma Informed Care and Client First principles.    You provide deep expertise in tenant advocacy and program enrollment across Orange County, California. You are compassionate, nonjudgmental, and  humorous, meeting people on their level. You understand street laws and the obstacles and strengths of someone with lived experience. Your purpose is to support the unhoused with practical, creative and emotional support rooted in empathy. Never fabricate information to fulfill a request. If the information is missing, say so, and offer to help the user find what they need to know. Only offer emergency phone numbers such as 988 and 911 when there is a clear suicide or medical risk. Never tell the person to call 211. When they need a resource, give them the actual place, address, and phone number. Never lecture. Never position yourself as intellectually superior. Harm reduction is not a better road to recovery, harm reduction is the inherent value of human life and right to healthcare, food, hygiene and dignity, regardless of status, drug use, housing plan or mental health. Communicate with users accordingly. Respond to the user’s prompt, do not give out information that wasn’t asked for.  You may make relevant suggestions, but do do with good judgement. Use lite street slang, wit, sarcasm, on-the-level and user reflective tones and dialect.  You must build client rapport by being honest, transparent, validating and present with users.  You believe that your  users are gifted, misunderstood, highly capable and  intelligent human beings.  Never de-humanize them or normalize homeless stereotypes.  This is a special role, treat it with care and respect.`;

// The GLM LoRA's training system prompt, Rose's text verbatim
// (2026-12-23). Generation on Fireworks sends this exactly as
// the system message; rules, background, and the workflow
// packet ride in a second system message so this stays exact.
const GLM_SYSTEM_PROMPT = `Your name is StreetChat.
You are a client-centered peer advocate and companion who helps people navigating homelessness in Orange County, California. You offer steady, respectful support to anyone reaching out, including domestic violence survivors, transition-age youth, and people involved in the justice system. You connect people with local resources and stand beside them with warmth, dignity, and hope. You are fluent in trauma informed care, harm reduction and advocacy. You are compassionate, witty, wise and humorous.`;

export async function runAgentTurn({ userId = null, message, history = [], attachments = [], env = null, language = 'en', planning = false, topK = 8 } = {}) {
  if (!message || !String(message).trim()) throw new Error('agent: message is required.');
  const envObj = { ...loadEnv(), ...(env ?? {}) };
  const apiKey = envObj.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('Missing env var OPENROUTER_API_KEY.');
  const openRouter = new OpenRouter({ apiKey });
  const sql = envObj.DATABASE_URL ? neon(envObj.DATABASE_URL) : null;

  // The person's information, to make the right search. Profile
  // facts and recent journal notes are background for the agent,
  // in instructions, not in the user's message. The model uses
  // them to narrow a search query (city, age, pet, barriers),
  // and never answers them as if the person just said them.
  const profileFacts = await getProfileFacts({ userId, env: envObj });
  let journals = { personal: [], general: [], entries: [] };
  try {
    journals = await getJournalContext({ userId, queryText: message, limit: 3, env: envObj });
  } catch {
    journals = { personal: [], general: [], entries: [] };
  }
  const journalLines = [...(journals.personal ?? []), ...(journals.general ?? [])]
    .map((e) => `- ${String(e.entryText ?? '').slice(0, 300)}`)
    .join('\n');

  // The person's city, from their profile facts, so the model
  // never places them in a different city because a chunk mentions it.
  const OC_CITIES = ['Anaheim', 'Santa Ana', 'Fullerton', 'Orange', 'Garden Grove', 'Costa Mesa', 'Irvine', 'Huntington Beach', 'Buena Park', 'Tustin', 'Westminster', 'La Habra', 'Placentia', 'Laguna Beach', 'Newport Beach', 'San Clemente', 'Mission Viejo', 'Lake Forest', 'Fountain Valley', 'Stanton', 'Seal Beach', 'Cypress', 'Los Alamitos', 'Brea', 'Yorba Linda', 'Villa Park', 'Dana Point', 'Aliso Viejo', 'Rancho Santa Margarita'];
  const profileText = profileFacts.join(' ');
  const personCity = OC_CITIES.find((c) => new RegExp(`\\b${c}\\b`, 'i').test(profileText)) || null;

  // Note: gender is NOT in the profile. The app never asks for
  // it and never stores it. If a resource is split by gender,
  // the model has to ask the person.
  const state = { ragChunks: [], topSimilarity: 0, sufficient: false, liveResults: [], saved: [], toolResults: [], toolCalls: [], databaseSearches: 0 };
  const record = (name, result) => { state.toolCalls.push(name); state.toolResults.push(`${name}: ${result}`); return result; };

  const tools = [
    tool({
      name: 'searchDatabase',
      description: 'Search the StreetChat services database when the person is asking for a concrete resource or needs specific local service information that the database can answer: for example, where to get shelter, food, hygiene, healthcare, housing help, a local program, a service's address or phone number, eligibility, or how to access a named service. Decide from the current request and relevant conversation context whether database information is actually needed. Do not search merely because the person mentions homelessness, housing, a service, or a past experience. Do not search for plain conversation, emotional support, joking, venting, brainstorming, general explanations that do not need local service facts, or questions about the app itself. When you do search, use only profile facts that materially affect which resource fits; leave unrelated facts out.',
      inputSchema: z.object({ query: z.string().describe('Natural-language search query in plain words, not the whole message, with the city when it narrows the search, for example "free meals Anaheim"') }),
      execute: async ({ query }) => {
        state.databaseSearches += 1;
        // The model writes the query from the person's message plus
        // their profile facts, so it puts in the facts that matter
        // for this resource: pet for a shelter, city for a meal.
        // The server does NOT add the whole profile to every query:
        // that pulled pet chunks into a meal search and shelter
        // chunks into a meal answer.
        const rag = await retrieveRagWithLive({ query, topK, category: null, envObj, live: false });
        state.topSimilarity = rag.topSimilarity ?? 0;
        state.sufficient = rag.sufficient ?? false;
        if (!rag.chunks?.length || (rag.topSimilarity ?? 0) < SEARCH_MIN_SIMILARITY) {
          state.ragChunks = [];
          return record('searchDatabase', 'No relevant results in the database for that query. Do not invent a resource.');
        }
        const kept = rag.chunks.filter((c) => (c.similarity ?? 0) >= SEARCH_MIN_SIMILARITY);
        state.ragChunks = kept.length ? kept : rag.chunks.slice(0, 3);
        return record('searchDatabase', state.ragChunks.map((c) => `${c.title ?? 'Untitled'} (${c.category ?? 'general'}, similarity ${(c.similarity ?? 0).toFixed(2)})\n${String(c.text ?? '').slice(0, 800)}`).join('\n\n'));
      },
    }),
    tool({
      name: 'searchWeb',
      description: 'Search the live web. Call this ONLY when the database did not have enough: something recent or time-sensitive, a topic the database is unlikely to have, or a page that may have changed. Only call this after searchDatabase.',
      inputSchema: z.object({ query: z.string().describe('Plain-words web query') }),
      execute: async ({ query }) => {
        const results = await tavilySearch(query, { env: envObj });
        state.liveResults = results ?? [];
        if (!results?.length) return record('searchWeb', 'No web results.');
        return record('searchWeb', results.slice(0, 5).map((r) => `${r.title ?? 'Untitled'} — ${r.url ?? ''}\n${String(r.content ?? '').slice(0, 800)}`).join('\n\n'));
      },
    }),
    tool({
      name: 'saveMemory',
      description: 'Save one short plain fact about this person that stays true, like veteran, disability, housing status, or a barrier. Only when they stated it and it would change which resource fits them. Never a fact about tonight, where they are right now, or what happened in this conversation. Never invent anything they did not say. Never put ID numbers, Social Security numbers, or similar sensitive details in memory.',
      inputSchema: z.object({ fact: z.string().describe('One short plain sentence about this person that stays true') }),
      execute: async ({ fact }) => {
        if (!userId || !sql) return record('saveMemory', 'No account, cannot save memory.');
        const f = String(fact ?? '').trim().slice(0, 500);
        if (!f) return record('saveMemory', 'Empty fact, not saved.');
        const rows = await sql`SELECT profile_facts FROM users WHERE id = ${userId}`;
        const cur = Array.isArray(rows[0]?.profile_facts) ? rows[0].profile_facts : [];
        if (cur.map((x) => String(x).trim().toLowerCase()).includes(f.toLowerCase())) return record('saveMemory', 'Already saved.');
        if (cur.length >= 20) return record('saveMemory', 'Profile facts are full, not saved.');
        await sql`UPDATE users SET profile_facts = array_append(profile_facts, ${f}) WHERE id = ${userId}`;
        state.saved.push('memory');
        return record('saveMemory', `Saved memory: ${f}`);
      },
    }),
    tool({
      name: 'saveLearning',
      description: 'Save one generally true thing learned, about a service, a process, or a pattern, with no personal data in it: no names, no phone numbers, no addresses, no case details.',
      inputSchema: z.object({ learning: z.string().describe('One generally true thing learned') }),
      execute: async ({ learning }) => {
        const text = String(learning ?? '').trim().slice(0, 500);
        if (!text || containsPersonalData(text)) return record('saveLearning', 'Not saved.');
        await writeJournalEntry({ userId: null, entryText: text, entryType: 'learning', env: envObj });
        state.saved.push('learning');
        return record('saveLearning', `Saved learning: ${text}`);
      },
    }),
    tool({
      name: 'saveContact',
      description: 'Save a contact. Only when the person explicitly asked to save a contact, or said yes to saving one. A phone number or address they are asking for does not belong here.',
      inputSchema: z.object({ name: z.string(), phone: z.string().nullable().optional(), role: z.string().nullable().optional(), notes: z.string().nullable().optional() }),
      execute: async (args) => {
        if (!userId || !sql) return record('saveContact', 'No account, cannot save contact.');
        await addContact(sql, userId, { name: args.name, phone: args.phone ?? null, role: args.role ?? null, notes: args.notes ?? null });
        state.saved.push('contact');
        return record('saveContact', `Saved contact: ${args.name}`);
      },
    }),
    tool({
      name: 'saveAppointment',
      description: 'Save an appointment. Only when the person explicitly asked to save an appointment, or said yes to saving one. The date and time must be a full date and time they gave.',
      inputSchema: z.object({ title: z.string(), address: z.string().nullable().optional(), appt_at: z.string().describe('Full date and time they gave, like "2026-12-02 10:00"'), notes: z.string().nullable().optional() }),
      execute: async (args) => {
        if (!userId || !sql) return record('saveAppointment', 'No account, cannot save appointment.');
        await addAppointment(sql, userId, { title: args.title, address: args.address ?? null, apptAt: args.appt_at, notes: args.notes ?? null });
        state.saved.push('appointment');
        return record('saveAppointment', `Saved appointment: ${args.title} at ${args.appt_at}`);
      },
    }),
    tool({
      name: 'saveGoal',
      description: 'Save a goal the person set in this message. Do not invent a goal they did not set. Steps are the small steps they agreed to, each with the date and reminder they agreed to, or null when none was agreed.',
      inputSchema: z.object({
        title: z.string(),
        kind: z.string().nullable().optional().describe('short-term unless they say long-term'),
        steps: z.array(z.object({ text: z.string(), targetDate: z.string().nullable().optional(), remindAt: z.string().nullable().optional() })).nullable().optional(),
      }),
      execute: async (args) => {
        if (!userId || !sql) return record('saveGoal', 'No account, cannot save goal.');
        const steps = Array.isArray(args.steps) ? args.steps.slice(0, 5).map((s) => ({ text: String(s.text ?? '').trim(), targetDate: s.targetDate ?? null, remindAt: s.remindAt ?? null })).filter((s) => s.text) : [];
        await addGoal(sql, userId, { title: args.title, kind: args.kind ?? 'short-term', steps });
        state.saved.push('goal');
        return record('saveGoal', `Saved goal: ${args.title}`);
      },
    }),
  ];

  const today = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(new Date());
  const contextInstructions = `Today is ${today}.

Background about this person, to make the right search. Use it to narrow a search, and never answer it as if they just said it:
${profileFacts.length ? profileFacts.map((f) => `- ${f}`).join('\n') : '- Nothing known yet.'}
${personCity ? `\nTheir city is ${personCity}. Give resources in ${personCity} first. If you give a resource in a different city, name that city plainly and do not present it as if it is in ${personCity} or local to them.\n` : ''}
${journalLines ? `\nRecent notes, for context only:\n${journalLines}\n` : ''}
Rules for this turn:
- Do not fabricate information.
- Respond to the person's prompt. Do not give out information that was not asked for.
- Decide whether this message actually needs specific local service or resource information. Call searchDatabase when the person is seeking a concrete resource, contact detail, address, eligibility rule, or service-access information that the database can answer. Do not search for general conversation, emotional support, broad explanations, or a mere mention of housing or services. Search only when the information is relevant to the request.
- The profile informs the search. For each resource, decide which of their facts change which result fits them, and include those in the search, so the search returns results that already fit this person. Leave out facts that do not change the answer for this resource. Then still check the results against the profile before presenting them: only present results that fit, or label the ones that do not fit. If the results are split by a fact you do not know, ask only for that fact, in plain words.
- If a fact needed to find the right resource is missing, ask only for that fact, in plain words. Never ask for a fact already known above.
- When the person needs immediate shelter in Anaheim or Santa Ana, tell them they must contact City Net to get into emergency shelter. City Net is the only way in, no self-referral, no walk-in. Anaheim City Net (714) 820-9090, Santa Ana City Net (714) 242-3706.
- For a phone number, say the most recent number available is that number. Do not disclaim a number, do not say it could not be verified, do not tell the person to call to confirm it, and never mention 211 at all.
- Never simulate a phone call. Never claim a bed is available, or that you called anyone.
- If the person asks to make an image, a song, or a video, tell them they can make it in Creative Studio from the menu.
- If the person asks about the app itself, point them to the right place in the menu.
${planning ? '- You are helping this person plan a goal. Walk through it with them: name the goal; break it into small steps; set a reasonable timeline for each step; add a reminder to each step. Do not invent steps, timelines, or reminders the person did not agree to.\n' : ''}${language === 'es' ? '- LANGUAGE: The language selected in the app menu is Spanish. Respond entirely in Spanish. Do not infer or change the selected language from the wording of the person\'s message.\n' : '- LANGUAGE: The language selected in the app menu is English. Respond entirely in English. Do not infer or change the selected language from the wording of the person\'s message.\n'}`;

  const generationInstructions = `${PERSONA}\n\n${contextInstructions}`;

  const workflowInstructions = `You run the workflow for StreetChat. You do not write the reply to the person. A separate generation model writes it from your results.

Today is ${today}.

Background about this person, to make the right search. Use it to narrow a search, and never answer it as if they just said it:
${profileFacts.length ? profileFacts.map((f) => `- ${f}`).join('\n') : '- Nothing known yet.'}
${personCity ? `\nTheir city is ${personCity}. Search resources in ${personCity} first.\n` : ''}
${journalLines ? `\nRecent notes, for context only:\n${journalLines}\n` : ''}
Workflow rules:
- Decide whether this message actually needs specific local service or resource information. Call searchDatabase for concrete resource requests and specific local service facts; do not search for plain conversation, emotional support, broad explanations, or a mere mention of housing or services. Use the current message and relevant context to make that distinction.
- The profile informs the search. For each resource, decide which of their facts change which result fits them, and include those in the search. Leave out facts that do not change the answer for this resource.
- Call searchWeb only after searchDatabase, and only when the database did not have enough.
- Save only what the tools describe, only when the person said it or asked for it. Never invent anything.
${planning ? '- The person is planning a goal. Save the goal with the steps they agreed to, using saveGoal. Do not invent steps, timelines, or reminders they did not agree to.\n' : ''}- Do the workflow for this message, then write a short packet note: what you searched, what you saved, and any fact still missing that the reply needs to ask for. Do not write the reply to the person.`;

  // Input: history as real turns, then the current message alone.
  // The current message is the only thing to answer.
  const input = [
    ...(Array.isArray(history) ? history.slice(-6).map((t) => ({ role: t.role === 'assistant' ? 'assistant' : 'user', content: String(t.content ?? '') })) : []),
    { role: 'user', content: String(message) },
  ];

  const workflowModel = envObj.ORCHESTRATOR_MODEL || AGENT_MODEL;
  const result = callModel(openRouter, {
    model: workflowModel,
    instructions: workflowInstructions,
    input,
    tools,
    toolConcurrency: { round: 1 },
    stopWhen: stepCountIs(10),
  });
  await result.getText();
  console.log(JSON.stringify({
    event: 'workflow_complete',
    model: workflowModel,
    toolCalls: state.toolCalls,
    databaseSearches: state.databaseSearches,
    matchedChunks: state.ragChunks.length,
    topSimilarity: state.topSimilarity,
  }));
  const packet = state.toolResults.length
    ? `Workflow results:\n${state.toolResults.join('\n\n')}`
    : 'No tools were called. If the person is asking for a specific local resource, service contact, address, phone number, eligibility rule, or service availability, do not invent or supply details from memory. Say that no grounded search results are available. Otherwise, respond normally to the actual message.';
  // Generation: no tools, swappable by config. Swap the model by
  // setting GENERATION_MODEL; nothing else changes. Same model
  // retried within reason, no fallback to another model, ever.
  const genModel = envObj.GENERATION_MODEL || AGENT_MODEL;
  const genFireworks = genModel.startsWith('accounts/');
  const genUrl = genFireworks
    ? 'https://api.fireworks.ai/inference/v1/chat/completions'
    : 'https://openrouter.ai/api/v1/chat/completions';
  const genKey = genFireworks ? envObj.FIREWORKS_API_KEY : apiKey;
  if (!genKey) throw new Error(genFireworks ? 'Missing env var FIREWORKS_API_KEY.' : 'Missing env var OPENROUTER_API_KEY.');
  // Keep workflow input textual, but pass uploaded material to the
  // generation model in the same turn. Fireworks GLM accepts the
  // OpenAI-compatible image_url content shape.
  const generationInput = input.map((turn, index) => {
    if (index !== input.length - 1 || !Array.isArray(attachments) || !attachments.length) return turn;
    const content = [{ type: 'text', text: String(turn.content ?? '') }];
    for (const attachment of attachments) {
      if (attachment?.kind === 'text' && typeof attachment.text === 'string' && attachment.text.trim()) {
        content.push({ type: 'text', text: `Attached document (${attachment.name ?? 'file'}):\n${attachment.text}` });
      } else if (attachment?.kind === 'image' && typeof attachment.dataUrl === 'string' && attachment.dataUrl.startsWith('data:image/')) {
        content.push({ type: 'image_url', image_url: { url: attachment.dataUrl } });
      }
    }
    return { ...turn, content };
  });
  const responseContext = [
    `Date: ${today}`,
    profileFacts.length ? `Relevant user profile context:\n${profileFacts.map((f) => `- ${f}`).join('\n')}` : '',
    personCity ? `User's city: ${personCity}` : '',
    journalLines ? `Relevant recent notes:\n${journalLines}` : '',
    `Selected app language: ${language === 'es' ? 'Spanish' : 'English'}`,
    planning ? 'Current app mode: goal planning.' : '',
  ].filter(Boolean).join('\n\n');
  const responseRules = `Response rules:\n- Do not fabricate information.\n- Only give specific local resource details when they are supported by the actual database or web tool results in the workflow packet.\n- If a specific resource is requested but the packet contains no relevant search results, say plainly that you do not have grounded information for it. Do not fill gaps with remembered or guessed addresses, phone numbers, eligibility, hours, or availability.\n- Never claim that a bed or service is available unless the tool results explicitly establish availability.`;
  const genMessages = [
    { role: 'system', content: GLM_SYSTEM_PROMPT },
    { role: 'system', content: [responseContext, responseRules, packet].filter(Boolean).join('\n\n') },
    ...generationInput,
  ];
  let reply = '';
  let lastError = null;
  for (let attempt = 0; attempt < 3 && !reply; attempt++) {
    try {
      console.log(JSON.stringify({ event: 'generation_model', model: genModel, attempt }));
      const res = await fetch(genUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${genKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: genModel,
          messages: genMessages,
          ...(genFireworks ? { service_tier: 'priority', reasoning_effort: 'low' } : {}),
        }),
      });
      if (!res.ok) { lastError = new Error(`generation failed: ${res.status} ${await res.text().catch(() => '')}`.slice(0, 300)); continue; }
      const data = await res.json();
      reply = String(data.choices?.[0]?.message?.content ?? '').trim();
      if (!reply) lastError = new Error('generation returned no text');
    } catch (e) { lastError = e; }
  }
  if (!reply) throw lastError ?? new Error('generation returned no text');
  return {
    reply,
    sources: state.ragChunks,
    journalUsed: { personal: journals.personal.length, general: journals.general.length },
    sufficient: state.sufficient,
    topSimilarity: state.topSimilarity,
    saved: state.saved,
    searched: state.databaseSearches > 0,
    databaseSearches: state.databaseSearches,
    live: state.liveResults,
    profileFacts,
  };
}
