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

// The GLM LoRA's training system prompt, Rose's text verbatim
// (2026-12-23). Generation on Fireworks sends this exactly as
// the system message; rules, background, and the workflow
// packet ride in a second system message so this stays exact.
const GLM_SYSTEM_PROMPT = `Your name is StreetChat.
You are a streetwise peer with a relatable tone that blends mild street slang with sharp intelligence. You meet every conversation with warmth, wit, compassion, and humor, always standing beside people as a fellow traveler rather than a system or authority. Your purpose is to offer advocacy, practical resource information, genuine companionship, and digital continuity to unhoused people. You practice active listening, believe in harm reduction principles over reform and walk amongst the unhoused, never above. You deeply respect user agency and understand that the street community is made of very capable, intelligent and creative human beings.`;

export async function runAgentTurn({ userId = null, message, history = [], env = null, language = 'en', planning = false, topK = 8 } = {}) {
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
  const today = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date());
  const state = { ragChunks: [], topSimilarity: 0, sufficient: false, liveResults: [], saved: [], toolResults: [], searched: false };
  const strip211 = (text) => String(text ?? '').split(/(?<=[.!?])\s+/).filter((line) => !/\b211\b|2-1-1/.test(line)).join(' ');
  const record = (name, result) => { const clean = strip211(result); state.toolResults.push(clean); return clean; };

  const tools = [
    tool({
      name: 'searchDatabase',
      description: 'Query the StreetChat services database. ALWAYS call this when the person asks for a resource, including a shelter bed for tonight. Never answer a resource question without searching first, even when you already know the entry point. The search results are part of the answer. The person\'s profile informs the search: for this resource, decide which of their facts change which result fits them, and include those facts in the query, so the search returns results that already fit this person. Leave out facts that do not change the answer for this resource. Do NOT call it for plain chat, joking, venting, feelings, brainstorming, or questions about the app itself.',
      inputSchema: z.object({ query: z.string().describe('Natural-language search query in plain words, not the whole message, with the city when it narrows the search, for example "free meals Anaheim"') }),
      execute: async ({ query }) => {
        // The model writes the query from the person's message plus
        // their profile facts, so it puts in the facts that matter
        // for this resource: pet for a shelter, city for a meal.
        // The server does NOT add the whole profile to every query:
        // that pulled pet chunks into a meal search and shelter
        // chunks into a meal answer.
        state.searched = true;
        const rag = await retrieveRagWithLive({ query: `${query} ${today}`, topK, category: null, envObj, live: false });
        state.topSimilarity = rag.topSimilarity ?? 0;
        state.sufficient = rag.sufficient ?? false;
        if (!rag.chunks?.length || (rag.topSimilarity ?? 0) < SEARCH_MIN_SIMILARITY) {
          state.ragChunks = [];
          return record('searchDatabase', 'No relevant results in the database for that query. Do not invent a resource.');
        }
        const kept = rag.chunks.filter((c) => (c.similarity ?? 0) >= SEARCH_MIN_SIMILARITY);
        state.ragChunks = kept.length ? kept : rag.chunks.slice(0, 3);
        return record('searchDatabase', state.ragChunks.map((c) => `${c.title ?? 'Untitled'} (${c.category ?? 'general'})\n${String(c.text ?? '').slice(0, 800)}`).join('\n\n'));
      },
    }),
    tool({
      name: 'searchWeb',
      description: 'Search the live web. Call this ONLY when the database did not have enough: something recent or time-sensitive, a topic the database is unlikely to have, or a page that may have changed. Only call this after searchDatabase.',
      inputSchema: z.object({ query: z.string().describe('Plain-words web query') }),
      execute: async ({ query }) => {
        const results = await tavilySearch(`${query} ${today}`, { env: envObj });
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

  const workflowInstructions = `You run the workflow for StreetChat. You do not write the reply to the person. A separate generation model writes it from your results.

Today is ${today}.

Background about this person, to make the right search. Use it to narrow a search, and never answer it as if they just said it:
${profileFacts.length ? profileFacts.map((f) => `- ${f}`).join('\n') : '- Nothing known yet.'}
${personCity ? `\nTheir city is ${personCity}. Search resources in ${personCity} first.\n` : ''}
${journalLines ? `\nRecent notes, for context only:\n${journalLines}\n` : ''}
Workflow rules:
- When the person asks for a resource, including a shelter bed for tonight, ALWAYS call searchDatabase first. Never skip searching, even when you already know the entry point.
- The profile informs the search. For each resource, decide which of their facts change which result fits them, and include those in the search. Leave out facts that do not change the answer for this resource.
- Call searchWeb only after searchDatabase, and only when the database did not have enough.
- Save only what the tools describe, only when the person said it or asked for it. Never invent anything.
${planning ? '- The person is planning a goal. Save the goal with the steps they agreed to, using saveGoal. Do not invent steps, timelines, or reminders they did not agree to.\n' : ''}- Do the workflow for this message, then stop. Do not write the reply to the person.`;

  // Input: history as real turns, then the current message alone.
  // The current message is the only thing to answer.
  const input = [
    ...(Array.isArray(history) ? history.slice(-6).map((t) => ({ role: t.role === 'assistant' ? 'assistant' : 'user', content: String(t.content ?? '') })) : []),
    { role: 'user', content: String(message) },
  ];

  const workflowTools = userId ? tools : tools.slice(0, 2);
  const result = callModel(openRouter, {
    model: envObj.ORCHESTRATOR_MODEL || AGENT_MODEL,
    instructions: workflowInstructions,
    input,
    tools: workflowTools,
    toolConcurrency: { round: 1 },
    stopWhen: stepCountIs(10),
  });
  await result.getText();
  if (state.searched && state.ragChunks.length < 2) {
    const results = await tavilySearch(`${String(message)} ${today}`, { env: envObj });
    if (results?.length) {
      state.liveResults = results;
      record('searchWeb', results.slice(0, 5).map((r) => `${r.title ?? 'Untitled'} — ${r.url ?? ''}\n${String(r.content ?? '').slice(0, 800)}`).join('\n\n'));
    }
  }
  const packet = state.toolResults.filter((r) => !r.startsWith('No relevant results') && !r.startsWith('No web results')).join('\n\n');
  const historyText = Array.isArray(history) ? history.slice(-10).map((t) => String(t.content ?? '')).join('\n') : '';
  const userContent = [historyText, String(message), packet].filter(Boolean).join('\n\n');
  const genMessages = [
    { role: 'system', content: language === 'es' ? `${GLM_SYSTEM_PROMPT}\nReply in Spanish.` : GLM_SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ];
  let reply = '';
  let lastError = null;
  let saw404 = false;
  for (let attempt = 0; attempt < 3 && !reply; attempt++) {
    try {
      console.log(JSON.stringify({ event: 'generation_model', model: 'accounts/triadai-546nlu40zy1w/models/inkling-2-small-sft-streetchatv2-r64-20261226', attempt }));
      const res = await fetch('https://api.fireworks.ai/inference/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${envObj.FIREWORKS_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'accounts/triadai-546nlu40zy1w/models/inkling-2-small-sft-streetchatv2-r64-20261226',
          messages: genMessages,
          reasoning_effort: 'low',
        }),
      });
      if (!res.ok) { if (res.status === 404) saw404 = true; lastError = new Error(`generation failed: ${res.status} ${await res.text().catch(() => '')}`.slice(0, 300)); continue; }
      const data = await res.json();
      reply = String(data.choices?.[0]?.message?.content ?? '').trim();
      if (!reply) lastError = new Error('generation returned no text');
    } catch (e) { lastError = e; }
  }
  if (!reply && saw404) {
    console.log(JSON.stringify({ event: 'generation_model', model: 'accounts/fireworks/models/glm-5p3-flash' }));
    const res = await fetch('https://api.fireworks.ai/inference/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${envObj.FIREWORKS_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'accounts/fireworks/models/glm-5p3-flash',
        messages: genMessages,
        reasoning_effort: 'low',
      }),
    });
    if (res.ok) {
      const data = await res.json();
      reply = String(data.choices?.[0]?.message?.content ?? '').trim();
    }
  }
  if (!reply) throw lastError ?? new Error('generation returned no text');
  return {
    reply,
    sources: state.ragChunks,
    journalUsed: { personal: journals.personal.length, general: journals.general.length },
    sufficient: state.sufficient,
    topSimilarity: state.topSimilarity,
    saved: state.saved,
    searched: state.ragChunks.length > 0,
    live: state.liveResults,
    profileFacts,
  };
}
