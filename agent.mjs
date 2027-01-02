// agent.mjs — StreetChat, one workflow.
// A plain prompt goes straight to Gemini with the message, history,
// date and time, language, and the profile loaded once. Gemini decides,
// searches, reads the menu, and adds to the menu. Gemini never deletes
// anything and never touches the user's journal. When Gemini is done,
// code sends GLM one simple packet: Rose's exact system prompt, then
// history, the current message, and the raw tool results. GLM writes
// the reply and does nothing else. No other model answers a chat turn.
import { OpenRouter } from '@openrouter/sdk';
import { callModel, tool, stepCountIs } from '@openrouter/agent';
import { z } from 'zod';
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { retrieveRagWithLive, tavilySearch } from './live.mjs';
import { writeJournalEntry, containsPersonalData } from './journals.mjs';
import { addContact, listContacts, addAppointment, listAppointments, addGoal, listGoals, addProgress, listStars, addStar } from './menu.mjs';
import { listUserFiles, getUserFileDb } from './storage.mjs';

export const AGENT_MODEL = 'google/gemini-3-flash-preview';
const SEARCH_MIN_SIMILARITY = 0.5;

// The GLM LoRA's training system prompt, Rose's text verbatim.
// Generation sends this exactly as the system message.
const GLM_SYSTEM_PROMPT = `Your name is StreetChat.
You are a client-centered peer advocate and companion who helps people navigating homelessness in Orange County, California. You offer steady, respectful support to anyone reaching out, including domestic violence survivors, transition-age youth, and people involved in the justice system. You connect people with local resources and stand beside them with warmth, dignity, and hope. You are fluent in trauma informed care, harm reduction and advocacy. You are compassionate, witty, wise and humorous.`;

export async function runAgentTurn({ userId = null, user = null, message, history = [], attachments = [], env = null, language = 'en', planning = false, topK = 8 } = {}) {
  if (!message || !String(message).trim()) throw new Error('agent: message is required.');
  const envObj = { ...loadEnv(), ...(env ?? {}) };
  const apiKey = envObj.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('Missing env var OPENROUTER_API_KEY.');
  const openRouter = new OpenRouter({ apiKey });
  const sql = envObj.DATABASE_URL ? neon(envObj.DATABASE_URL) : null;

  // Profile loaded once by the route and passed in. Fact lines are
  // formatted straight from that object. No profile query here.
  const profileFacts = [];
  if (user) {
    const name = user.nickname || user.display_name || user.username;
    if (name) profileFacts.push(`name is ${name}`);
    if (user.age) profileFacts.push(`age ${user.age}`);
    if (user.pets) profileFacts.push(`has pets: ${user.pets}`);
    if (user.city) profileFacts.push(`lives in ${user.city}`);
    if (Array.isArray(user.profile_facts)) profileFacts.push(...user.profile_facts.map(String));
  }
  const personCity = user?.city ?? null;

  const state = { ragChunks: [], topSimilarity: 0, sufficient: false, liveResults: [], saved: [], toolResults: [], toolNames: [] };
  const record = (name, result) => { state.toolNames.push(name); state.toolResults.push(result); return result; };
  const noAccount = (name) => record(name, 'No account, cannot use the menu.');

  const searchTools = [
    tool({
      name: 'searchDatabase',
      description: 'Query the StreetChat services database. ALWAYS call this when the person asks for a resource, including a shelter bed for tonight. Never answer a resource question without searching first, even when you already know the entry point. The search results are part of the answer. The person\'s profile informs the search: decide which of their facts change which result fits them, and include those facts in the query. Do NOT call it for plain chat, joking, venting, feelings, brainstorming, or questions about the app itself.',
      inputSchema: z.object({ query: z.string().describe('Natural-language search query in plain words, with the city when it narrows the search, for example "free meals Anaheim"') }),
      execute: async ({ query }) => {
        const rag = await retrieveRagWithLive({ query, topK, category: null, envObj, live: false });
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
        const results = await tavilySearch(query, { env: envObj });
        state.liveResults = results ?? [];
        if (!results?.length) return record('searchWeb', 'No web results.');
        return record('searchWeb', results.slice(0, 5).map((r) => `${r.title ?? 'Untitled'} — ${r.url ?? ''}\n${String(r.content ?? '').slice(0, 800)}`).join('\n\n'));
      },
    }),
  ];

  const menuTools = [
    tool({
      name: 'saveMemory',
      description: 'Save one short plain fact about this person that stays true, like veteran, disability, housing status, or a barrier. Only when they stated it and it would change which resource fits them. Never invent anything they did not say. Never put ID numbers or similar sensitive details in memory.',
      inputSchema: z.object({ fact: z.string() }),
      execute: async ({ fact }) => {
        if (!userId || !sql) return noAccount('saveMemory');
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
      description: 'Save one generally true thing learned to StreetChat memories, about a service, a process, or a pattern, with no personal data in it. This is not the user journal. The journal belongs to the user only.',
      inputSchema: z.object({ learning: z.string() }),
      execute: async ({ learning }) => {
        const text = String(learning ?? '').trim().slice(0, 500);
        if (!text || containsPersonalData(text)) return record('saveLearning', 'Not saved.');
        await writeJournalEntry({ userId: null, entryText: text, entryType: 'learning', env: envObj });
        state.saved.push('learning');
        return record('saveLearning', `Saved to StreetChat memories: ${text}`);
      },
    }),
    tool({
      name: 'listContacts',
      description: 'Read back the person\'s saved contacts from their Address Book. Call when they ask about their contacts or a saved number.',
      inputSchema: z.object({}),
      execute: async () => {
        if (!userId || !sql) return noAccount('listContacts');
        const rows = await listContacts(sql, userId);
        return record('listContacts', rows.length ? rows.map((c) => `${c.name}${c.phone ? `, ${c.phone}` : ''}${c.role ? `, ${c.role}` : ''}${c.notes ? `, ${c.notes}` : ''}`).join('\n') : 'No saved contacts.');
      },
    }),
    tool({
      name: 'saveContact',
      description: 'Add a contact to the Address Book. Only when the person explicitly asked to save a contact, or said yes to saving one.',
      inputSchema: z.object({ name: z.string(), phone: z.string().nullable().optional(), role: z.string().nullable().optional(), notes: z.string().nullable().optional() }),
      execute: async (args) => {
        if (!userId || !sql) return noAccount('saveContact');
        await addContact(sql, userId, { name: args.name, phone: args.phone ?? null, role: args.role ?? null, notes: args.notes ?? null });
        state.saved.push('contact');
        return record('saveContact', `Saved contact: ${args.name}`);
      },
    }),
    tool({
      name: 'listAppointments',
      description: 'Read back the person\'s saved appointments from their Calendar. Call when they ask what is coming up or about a saved appointment.',
      inputSchema: z.object({}),
      execute: async () => {
        if (!userId || !sql) return noAccount('listAppointments');
        const rows = await listAppointments(sql, userId);
        return record('listAppointments', rows.length ? rows.map((a) => `${a.title}, ${a.apptAt ?? a.appt_at ?? ''}${a.address ? `, ${a.address}` : ''}${a.notes ? `, ${a.notes}` : ''}`).join('\n') : 'No saved appointments.');
      },
    }),
    tool({
      name: 'saveAppointment',
      description: 'Add an appointment to the Calendar. Only when the person explicitly asked to save an appointment, or said yes to saving one. The date and time must be a full date and time they gave.',
      inputSchema: z.object({ title: z.string(), address: z.string().nullable().optional(), appt_at: z.string().describe('Full date and time they gave, like "2026-12-02 10:00"'), notes: z.string().nullable().optional() }),
      execute: async (args) => {
        if (!userId || !sql) return noAccount('saveAppointment');
        await addAppointment(sql, userId, { title: args.title, address: args.address ?? null, apptAt: args.appt_at, notes: args.notes ?? null });
        state.saved.push('appointment');
        return record('saveAppointment', `Saved appointment: ${args.title} at ${args.appt_at}`);
      },
    }),
    tool({
      name: 'listGoals',
      description: 'Read back the person\'s saved goals. Call when they ask about their goals or progress.',
      inputSchema: z.object({}),
      execute: async () => {
        if (!userId || !sql) return noAccount('listGoals');
        const rows = await listGoals(sql, userId);
        return record('listGoals', rows.length ? rows.map((g) => `${g.title} (${g.kind}, ${g.status})${Array.isArray(g.steps) && g.steps.length ? `\nSteps: ${g.steps.map((s) => s.text ?? s).join('; ')}` : ''}`).join('\n') : 'No saved goals.');
      },
    }),
    tool({
      name: 'saveGoal',
      description: 'Add a goal the person set in this message. Do not invent a goal they did not set. Steps are the small steps they agreed to.',
      inputSchema: z.object({
        title: z.string(),
        kind: z.string().nullable().optional().describe('short-term unless they say long-term'),
        steps: z.array(z.object({ text: z.string(), targetDate: z.string().nullable().optional(), remindAt: z.string().nullable().optional() })).nullable().optional(),
      }),
      execute: async (args) => {
        if (!userId || !sql) return noAccount('saveGoal');
        const steps = Array.isArray(args.steps) ? args.steps.slice(0, 5).map((s) => ({ text: String(s.text ?? '').trim(), targetDate: s.targetDate ?? null, remindAt: s.remindAt ?? null })).filter((s) => s.text) : [];
        await addGoal(sql, userId, { title: args.title, kind: args.kind ?? 'short-term', steps });
        state.saved.push('goal');
        return record('saveGoal', `Saved goal: ${args.title}`);
      },
    }),
    tool({
      name: 'saveGoalProgress',
      description: 'Add a progress note to one of the person\'s goals. Only when they report progress on a goal they set.',
      inputSchema: z.object({ goalId: z.string(), note: z.string() }),
      execute: async ({ goalId, note }) => {
        if (!userId || !sql) return noAccount('saveGoalProgress');
        const out = await addProgress(sql, userId, goalId, note);
        if (!out) return record('saveGoalProgress', 'Goal not found, progress not saved.');
        state.saved.push('goalProgress');
        return record('saveGoalProgress', `Saved progress: ${note}`);
      },
    }),
    tool({
      name: 'listStars',
      description: 'Read back the person\'s starred resources. Call when they ask about resources they saved or starred.',
      inputSchema: z.object({}),
      execute: async () => {
        if (!userId || !sql) return noAccount('listStars');
        const rows = await listStars(sql, userId);
        return record('listStars', rows.length ? rows.map((s) => `${s.note ?? 'Starred resource'} (document ${s.documentId ?? s.document_id ?? ''}, chunk ${s.chunkId ?? s.chunk_id ?? ''})`).join('\n') : 'No starred resources.');
      },
    }),
    tool({
      name: 'saveStar',
      description: 'Star a resource from the search results so the person can find it again. Only when they asked to save or star it. Use the document or chunk ID from the results.',
      inputSchema: z.object({ documentId: z.string().nullable().optional(), chunkId: z.string().nullable().optional(), note: z.string().nullable().optional() }),
      execute: async (args) => {
        if (!userId || !sql) return noAccount('saveStar');
        await addStar(sql, userId, { documentId: args.documentId ?? null, chunkId: args.chunkId ?? null, note: args.note ?? null });
        state.saved.push('star');
        return record('saveStar', 'Starred that resource.');
      },
    }),
    tool({
      name: 'listDocuments',
      description: 'List the person\'s saved documents by name. Call when they ask about their documents or files.',
      inputSchema: z.object({}),
      execute: async () => {
        if (!userId || !sql) return noAccount('listDocuments');
        const rows = await listUserFiles(sql, { userId });
        return record('listDocuments', rows.length ? rows.map((f) => `${f.filename} (${f.kind ?? 'document'})`).join('\n') : 'No saved documents.');
      },
    }),
    tool({
      name: 'openDocument',
      description: 'Open one saved document by its exact filename from listDocuments and return its text. Call when the person asks about something in a saved document.',
      inputSchema: z.object({ filename: z.string() }),
      execute: async ({ filename }) => {
        if (!userId || !sql) return noAccount('openDocument');
        const rows = await listUserFiles(sql, { userId });
        const match = rows.find((f) => String(f.filename).toLowerCase() === String(filename).toLowerCase());
        if (!match) return record('openDocument', `No saved document named ${filename}.`);
        const file = await getUserFileDb(sql, { userId, fileId: match.id });
        if (!file?.body) return record('openDocument', `Could not read ${filename}.`);
        const text = Buffer.from(file.body).toString('utf8').replace(/[^\x09\x0a\x0d\x20-\x7e]/g, ' ').trim();
        if (!text) return record('openDocument', `${filename} has no readable text.`);
        return record('openDocument', `${filename}:\n${text.slice(0, 6000)}`);
      },
    }),
  ];

  const tools = userId ? [...searchTools, ...menuTools] : searchTools;

  const today = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date());

  const workflowInstructions = `You run the workflow for StreetChat. You do not write the reply to the person. A separate generation model writes it from your tool results.

Today is ${today}. The selected app language is ${language === 'es' ? 'Spanish' : 'English'}.

Background about this person, to make the right search. Use it to narrow a search, and never answer it as if they just said it:
${profileFacts.length ? profileFacts.map((f) => `- ${f}`).join('\n') : '- Nothing known yet.'}
${personCity ? `\nTheir city is ${personCity}. Search resources in ${personCity} first.\n` : ''}
Workflow rules:
- Do not fabricate information.
- When the person asks for a resource, including a shelter bed for tonight, ALWAYS call searchDatabase first. Never skip searching, even when you already know the entry point. A request for a CES access point is not a shelter bed request; search for the exact thing asked for. Shelter entry is not through CES only.
- The profile informs the search. For each resource, decide which of their facts change which result fits them, and include those in the search. Leave out facts that do not change the answer for this resource. Never label what does not fit.
- Call searchWeb only after searchDatabase, and only when the database did not have enough.
- When the person needs immediate shelter in Anaheim or Santa Ana, the search results must include City Net as the only way in, no self-referral, no walk-in. Anaheim City Net (714) 820-9090, Santa Ana City Net (714) 242-3706.
- Save only what the tools describe, only when the person said it or asked for it. Never invent anything. You add to the menu, you never delete anything.
- The journal belongs to the user only. You never read it and never write to it.
${planning ? '- The person is planning a goal. Save the goal with the steps they agreed to, using saveGoal. Do not invent steps, timelines, or reminders they did not agree to.\n' : ''}- Do the workflow for this message, then stop. Do not write the reply to the person.`;

  const input = [
    ...(Array.isArray(history) ? history.slice(-6).map((t) => ({ role: t.role === 'assistant' ? 'assistant' : 'user', content: String(t.content ?? '') })) : []),
    { role: 'user', content: String(message) },
  ];

  const result = callModel(openRouter, {
    model: envObj.GEMINI_AGENT_MODEL || AGENT_MODEL,
    instructions: workflowInstructions,
    input,
    tools,
    toolConcurrency: { round: 1 },
    stopWhen: stepCountIs(10),
  });
  await result.getText();
  console.log(JSON.stringify({ event: 'decision', search: state.toolNames.some((n) => n === 'searchDatabase' || n === 'searchWeb') ? 'yes' : 'no', tools: state.toolNames, ragChunks: state.ragChunks.length, webResults: state.liveResults.length, saved: state.saved, workflowModel: envObj.GEMINI_AGENT_MODEL || AGENT_MODEL, generationModel: envObj.GENERATION_MODEL ?? null }));

  // One simple packet to GLM: exact system prompt, then history,
  // current message, and the raw tool results. Nothing else.
  const genModel = envObj.GENERATION_MODEL;
  if (!genModel || !genModel.startsWith('accounts/')) {
    throw new Error('GENERATION_MODEL must be the account-qualified Fireworks fine-tuned model ID. No alternate generation model is used.');
  }
  const genKey = envObj.FIREWORKS_API_KEY;
  if (!genKey) throw new Error('Missing env var FIREWORKS_API_KEY.');

  const historyText = (Array.isArray(history) ? history.slice(-6) : [])
    .map((t) => String(t.content ?? '')).filter(Boolean).join('\n');
  const packetParts = [historyText, String(message)];
  if (Array.isArray(attachments)) {
    for (const attachment of attachments) {
      if (attachment?.kind === 'text' && typeof attachment.text === 'string' && attachment.text.trim()) {
        packetParts.push(`Attached document (${attachment.name ?? 'file'}):\n${attachment.text}`);
      }
    }
  }
  if (state.toolResults.length) packetParts.push(state.toolResults.join('\n\n'));
  const packetText = packetParts.filter(Boolean).join('\n\n');

  const imageParts = (Array.isArray(attachments) ? attachments : [])
    .filter((a) => a?.kind === 'image' && typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:image/'))
    .map((a) => ({ type: 'image_url', image_url: { url: a.dataUrl } }));
  const userContent = imageParts.length
    ? [{ type: 'text', text: packetText }, ...imageParts]
    : packetText;

  const genMessages = [
    { role: 'system', content: GLM_SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ];

  let reply = '';
  let lastError = null;
  for (let attempt = 0; attempt < 3 && !reply; attempt++) {
    try {
      console.log(JSON.stringify({ event: 'generation_model', model: genModel, attempt, packetChars: packetText.length, toolResults: state.toolResults.length }));
      const res = await fetch('https://api.fireworks.ai/inference/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${genKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: genModel,
          messages: genMessages,
          service_tier: 'priority',
          reasoning_effort: 'low',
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
    journalUsed: { personal: 0, general: 0 },
    sufficient: state.sufficient,
    topSimilarity: state.topSimilarity,
    saved: state.saved,
    searched: state.toolNames.some((n) => n === 'searchDatabase' || n === 'searchWeb'),
    live: state.liveResults,
    profileFacts,
  };
}
