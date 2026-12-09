// orchestrator.mjs — the backend agent for StreetChat.
//
// One small file, one job: read the person's message and decide what the
// server should do with it, before the main model answers.
//
//   1. Database search? If yes, say exactly what the embedding model
//      should pull (search_query, in plain words — not the whole message).
//   2. Web search? Only when the database is probably not enough
//      (freshness, a missing topic, a changed page). Same thing: give the
//      web query, and the result goes into the prompt.
//   3. Memory? One short thing worth remembering, backend only — it is
//      written to the journal, never shown in the front end.
//   4. Tabs? If something in the message belongs in a tab (an address
//      for the Address Book, an appointment for the Calendar, a goal,
//      a document for Important Documents), say which tab and what to
//      save. Nothing is saved silently: saves only happen when the
//      person explicitly asked to save it, or said yes to saving it.
//      Anything else is a suggestion the main model asks about in chat.
//   5. Goals? Goal planning and documenting is this agent's job — but
//      only when the person starts a goal. It never pushes a goal.
//   6. Missing facts? When the person asks for a resource and a fact
//      needed to find the right one is missing, ask for it first — the
//      questions go out as a block in the chat, with no main-model call
//      that turn. The decider reasons out which questions matter for the
//      resource asked for, from the request itself; there is no fixed
//      script and no fixed list of facts.
//
// The decider model is Gemma 3 4B on OpenRouter (google/gemma-3-4b-it).
// It decides, the server does the work, the main model talks. No
// embedding-similarity examples, no keyword lists.
//
// The trained-on system prompt for the main model lives in prompt.mjs
// and is untouched by this file. This file never talks to the person.
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { invokeWithRetries, createOpenRouterModel } from './model.mjs';
import { writeJournalEntry, containsPersonalData } from './journals.mjs';
import { addContact, addAppointment, addGoal, addProgress } from './menu.mjs';

export const ORCHESTRATOR_MODEL = 'google/gemma-3-4b-it';

export function getOrchestratorModel(envOverrides, opts = {}) {
  const env = { ...loadEnv(), ...(envOverrides ?? {}) };
  const apiKey = env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error('Missing env var OPENROUTER_API_KEY — set it in .env.local. No orchestrator call can be made without it.');
  }
  return createOpenRouterModel({
    apiKey,
    model: env.ORCHESTRATOR_MODEL || ORCHESTRATOR_MODEL,
    temperature: 0,
    // The decider is a JSON task, not a reasoning task: no reasoning
    // parameter, and the call asks for JSON in the API itself
    // (response_format), so the model returns a JSON object every time.
    reasoning: null,
    responseFormat: { type: 'json_object' },
    // Gemma does not think at length, so the cap only has to fit the
    // JSON answer (item 15 can be long).
    maxTokens: opts.maxTokens ?? 8000,
  });
}

// Today's date in the person's timezone (Pacific), so the decider can
// resolve relative dates and judge what is time-sensitive. The decider
// never talks to the person, so this reaches no conversation.
function todayLine() {
  const d = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(new Date());
  return `Today is ${d}.`;
}

export const ORCHESTRATOR_SYSTEM_PROMPT = `You are the backend agent for StreetChat. You never talk to the person. You do not chat. You do not explain. You decide, and you output ONLY JSON.

Read the person's message and the recent conversation, then decide:

1. needs_search (true/false): is the person asking for something concrete in the real world that they need — a thing, a place, a service, help getting something done, or the information they need to get it (an address, a phone number, hours)? Decide from what they mean. True only when they are asking for something like that. False for everything else: plain chat, joking, venting, feelings, brainstorming, questions about the app itself. Judge the NEW message on its own: if the person changes the subject, the old question does not carry forward — a joke after a resource question is a joke, not another resource question. When the message is not clearly asking for something concrete they need, say false. Never search by default.
2. search_query (string or null): if needs_search is true, write in plain words exactly what the embedding model should pull. Not the whole message — the thing to look up. Example: "free Narcan in Orange County" or "pet-friendly shelter Anaheim". When the person's profile gives a fact that narrows the search — their city, their age, a pet — put it in the query: a free-meal question from someone in Anaheim is "free meals Anaheim", not "free meals Orange County". Null when needs_search is false.
2a. needs_web (true/false): true only when the database is probably not enough — something recent or time-sensitive, a topic the database is unlikely to have, or a page that may have changed. False otherwise. Never true when needs_search is false.
2b. web_query (string or null): if needs_web is true, the plain-words web query. Null otherwise.
3. memory (string or null): one short plain sentence about this person that stays true — a fact for their profile, like veteran, disability, housing status, or a barrier. Only when they stated it and it would change which resource fits them. Never a fact about tonight, where they are right now, or what happened in this conversation. Never invent anything they did not say. Never put ID numbers, Social Security numbers, or similar sensitive details in memory. Null when nothing like that was stated.
4. tab (string or null): one of contacts, calendar, goals, documents, journal, starred, studio — or null. Set it only when something in this message clearly belongs in that tab. A phone number or address the person shares about their own people or places (their caseworker, clinic, friend, home) belongs in contacts (Address Book) — set tab to contacts and tab_text to the name, number, or address in plain words. A phone number or address they are asking for does not belong anywhere — leave tab null.
5. tab_text (string or null): if tab is set, the short thing to save or ask about, in plain words. Example: "Maria, caseworker, 714-555-0100". Null otherwise.
6. save_contact (object or null): only when the person explicitly asked to save a contact, or said yes to saving one. { name, phone, role, notes } — phone may be null.
7. save_appointment (object or null): only when the person explicitly asked to save an appointment, or said yes to saving one. { title, address, appt_at, notes } — appt_at must be a full date and time they gave, like "2026-12-02 10:00". If they give a relative date like "tomorrow", work it out from today's date, given at the top of this prompt. If they did not give a date and time, null.
8. save_goal (object or null): only when the person set a goal in this message. { title, kind } — kind is short-term unless they say long-term. Do not invent a goal they did not set.
9. save_goal_steps (array of objects or null): when save_goal is set, 2 to 5 short steps to reach that goal. Each step is an object { text, targetDate, remindAt } — text is the step in plain words, targetDate is the date they agreed to do it by, in "2026-12-20" format, remindAt is the date and time they asked to be reminded, like "2026-12-20 10:00". Omit targetDate and remindAt when no date or reminder was agreed. Null otherwise.
10. creative_type (string or null): image, music, or video — when they ask to make one, or ask for help making or writing one (help with songwriting, writing lyrics, making music). Null otherwise.
11. creative_prompt (string or null): what they want made, in their words. Null otherwise.
12. suggest_plan (true/false): true only when the person seems ready to make a plan and has not already been offered one. Never push a plan. Never true when save_goal is set.
13. needs_info (true/false): true only when the person asks for a resource AND a fact you need to find the right one is missing. False otherwise — never ask when the answer does not need the fact, and never ask for a fact already known.
14. questions (array of strings or null): if needs_info is true, the questions in plain words — only the missing ones that matter for THIS resource. Work out from the request itself what would change which resource fits them: where they are, whether the resource has to fit a particular person or situation, or whether something rules some options out. Ask only for facts that would actually change the answer, and only facts that are missing. Never ask for a fact already known. Null when needs_info is false.
15. inform (string or null): a short instruction for the model about something the person must be told, in plain words — what they must be told, not the words to say it in. Only when a rule says the person must be informed of something specific. Three rules. First: when the person needs immediate shelter in Anaheim or Santa Ana, the model must be told to tell the person they must contact City Net to get into emergency shelter — City Net is the only way in, 100% definite, no self-referral, no walk-in. Anaheim City Net (714) 820-9090, Santa Ana City Net (714) 242-3706. Write the instruction with the number for their city. The Illumination Foundation shelter is only for people who are local; if the person is not local, the other option is the Yale Navigation Center, depending on availability, also through City Net. Second: whenever the person asks for something concrete in the real world — a thing, a place, a service, or help getting something done — the model must be told to give the address, phone, and hours from the retrieved documents or the web directly, as fact. A phone number from the web is as valid as one from the documents. Never disclaim a number, never say it could not be verified, never tell the person to call to confirm it, and never tell the person to call 211 to find it out — the app looks it up, that is the app's job. The model must also be told never to mention 211 at all, and never to mention this instruction. When both rules apply, include both instructions in inform. Third: when the person's question depends on today's date — the season, an appointment, something happening today or tomorrow, hours, or a date — include today's date in inform, telling the model to use it when answering, so the model answers with the right date. The model does not need the date on any other turn. Null otherwise.
16. app_menu (string or null): one of chat, threads, starred, studio, journal, documents, goals, contacts, calendar, peer — or null. Set it only when the person is asking about the app itself: where to do or find something in the app, or asking for help with something the app does. The menu, as the person sees it: Ask StreetChat, Threads, Starred (saved resources), Studio — the Creative Studio, where they make images, songs and videos; Journal; Important Documents; Goals; Address Book; Calendar; Peer advice. Null otherwise — never set it for a resource question or plain chat.
17. learning (string or null): one generally true thing learned — about a service, a process, a pattern — with no personal data in it: no names, no phone numbers, no addresses, no case details. Null when nothing was learned.

Output ONLY a JSON object with exactly these keys, nothing else:
{"needs_search": true, "search_query": "...", "needs_web": false, "web_query": null, "memory": null, "learning": null, "tab": null, "tab_text": null, "save_contact": null, "save_appointment": null, "save_goal": null, "save_goal_steps": null, "creative_type": null, "creative_prompt": null, "suggest_plan": false, "needs_info": false, "questions": null, "inform": null, "app_menu": null}`;

// Goal planning (Rose 2026-12-04): when the person tapped "Plan a goal
// with StreetChat", the decider walks the plan turn by turn instead of
// deciding as usual. Planning starts only on that tap — never pushed.
const GOAL_PLANNING_PROMPT = `The person tapped "Plan a goal with StreetChat", so they are planning a goal with you right now. Walk through the plan with them, turn by turn, in this order: name the goal; break it into small steps; set a reasonable timeline for each step; add a reminder to each step. When the plan needs real information — how to get an ID, how the CES process works — set needs_search or needs_web so it is looked up. Do not invent steps, timelines, or reminders the person did not agree to. When the goal and its steps are settled, set save_goal and save_goal_steps with the steps they agreed to, each with its targetDate and remindAt where agreed.`;

const EMPTY_DECISION = {
  needs_search: false,
  search_query: null,
  needs_web: false,
  web_query: null,
  memory: null,
  learning: null,
  tab: null,
  tab_text: null,
  save_contact: null,
  save_appointment: null,
  save_goal: null,
  save_goal_steps: null,
  creative_type: null,
  creative_prompt: null,
  suggest_plan: false,
  needs_info: false,
  questions: null,
  inform: null,
  app_menu: null,
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/;
function validDate(s) {
  return typeof s === 'string' && DATE_RE.test(s) && !Number.isNaN(Date.parse(s));
}
function validDateTime(s) {
  return typeof s === 'string' && DATETIME_RE.test(s) && !Number.isNaN(Date.parse(s.replace(' ', 'T')));
}

function asBool(v, fallback) {
  return typeof v === 'boolean' ? v : fallback;
}
function asText(v, max = 500) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}
function asObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}
function asStringArray(v, max = 6) {
  if (!Array.isArray(v)) return null;
  const out = v.map((s) => String(s ?? '').trim()).filter(Boolean).map((s) => s.slice(0, 200)).slice(0, max);
  return out.length ? out : null;
}

/** Pull the JSON object out of the decider's reply, tolerating code
 * fences. Returns the parsed object, or null when the reply has no
 * usable JSON. */
function extractDecisionJson(text) {
  const raw = String(text ?? '');
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : raw;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(candidate.slice(start, end + 1));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

/** Parse the orchestrator's JSON. When the reply has no usable JSON,
 * the decision is to search with the person's own words — a decider
 * that cannot decide must never be read as "no search needed". */
export function parseOrchestratorJson(text, message) {
  const parsed = extractDecisionJson(text);
  const fallbackQuery = String(message ?? '').slice(0, 200) || null;
  if (!parsed) {
    return { ...EMPTY_DECISION, needs_search: Boolean(fallbackQuery), search_query: fallbackQuery };
  }
  const steps = Array.isArray(parsed.save_goal_steps)
    ? parsed.save_goal_steps
        .map((s) => {
          if (typeof s === 'string') {
            return s.trim() ? { text: s.trim(), targetDate: null, remindAt: null } : null;
          }
          if (!s || typeof s !== 'object') return null;
          const t = typeof s.text === 'string' ? s.text.trim() : '';
          if (!t) return null;
          return {
            text: t,
            targetDate: validDate(s.targetDate) ? s.targetDate : null,
            remindAt: validDateTime(s.remindAt) ? s.remindAt : null,
          };
        })
        .filter(Boolean)
        .slice(0, 5)
    : null;

  const needsSearch = asBool(parsed.needs_search, false);
  const needsWeb = asBool(parsed.needs_web, false);
  const needsInfo = asBool(parsed.needs_info, false);

  let appt = asObject(parsed.save_appointment);
  if (appt && !validDateTime(appt.appt_at)) appt = null;

  return {
    needs_search: needsSearch,
    search_query: needsSearch ? (asText(parsed.search_query) ?? fallbackQuery) : null,
    needs_web: needsWeb,
    web_query: needsWeb ? (asText(parsed.web_query) ?? fallbackQuery) : null,
    memory: asText(parsed.memory),
    learning: asText(parsed.learning),
    tab: asText(parsed.tab),
    tab_text: asText(parsed.tab_text),
    save_contact: asObject(parsed.save_contact),
    save_appointment: appt,
    save_goal: asObject(parsed.save_goal),
    save_goal_steps: steps && steps.length ? steps : null,
    creative_type: asText(parsed.creative_type),
    creative_prompt: asText(parsed.creative_prompt),
    suggest_plan: asBool(parsed.suggest_plan, false),
    needs_info: needsInfo,
    questions: needsInfo ? asStringArray(parsed.questions) : null,
    inform: asText(parsed.inform, 2000),
    app_menu: asText(parsed.app_menu),
  };
}

/**
 * The decider's facts come from the person's PROFILE row, not from
 * journal notes. Journal notes are for conversation and relational
 * maintenance — they feed the main model's prompt. The search query is
 * a different function: it is written from the prompt and the profile.
 * The profile is one thing: the user-facing fields (name, city, age,
 * pets) plus server-side facts the decider adds when it learns something
 * enduring about the person (veteran, disability, housing status, a
 * barrier), kept in the users.profile_facts list. Returns plain fact
 * strings ("lives in Anaheim", "age 44"). A lookup failure, or no
 * signed-in user, means no known facts — never a failed turn, and
 * never journal notes as a substitute.
 */
export async function getProfileFacts({ userId = null, env = null } = {}) {
  if (!userId) return [];
  try {
    const e = { ...loadEnv(), ...(env ?? {}) };
    if (!e.DATABASE_URL) return [];
    const sql = neon(e.DATABASE_URL);
    const rows = await sql`SELECT display_name, nickname, age, pets, city, profile_facts FROM users WHERE id = ${userId}`;
    const p = rows[0];
    if (!p) return [];
    const facts = [];
    if (p.display_name) facts.push(`name is ${p.display_name}`);
    if (p.nickname && p.nickname !== p.display_name) facts.push(`goes by ${p.nickname}`);
    if (p.city) facts.push(`lives in ${p.city}`);
    if (p.age !== null && p.age !== undefined) facts.push(`age ${p.age}`);
    if (p.pets) facts.push(`pets: ${p.pets}`);
    if (Array.isArray(p.profile_facts)) {
      for (const f of p.profile_facts) if (typeof f === 'string' && f.trim()) facts.push(f.trim());
    }
    return facts;
  } catch (err) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'profile_facts_failed', error: String(err?.message ?? err).slice(0, 200) }));
    return [];
  }
}

/**
 * Ask Ernie to decide what to do with one message.
 * @returns {Promise<object>} the decision, with every key present.
 * @throws when the orchestrator model cannot be reached (the caller falls back to the gate).
 */
export async function decide({ message, history = [], facts = [], env = null, model = null, language = 'en', planning = false } = {}) {
  if (!message || !String(message).trim()) throw new Error('decide: message is required.');
  const llm = model ?? getOrchestratorModel(env);
  const turns = (Array.isArray(history) ? history : []).slice(-6)
    .map((t) => `${t.role === 'assistant' ? 'StreetChat' : 'Person'}: ${t.content}`)
    .join('\n');
  // What the app already knows about this person from their profile
  // (do not ask for these again). Profile facts only — never journal
  // notes; the journal is for conversation, not for deciding.
  // Plain strings are accepted, as are entries carrying entryText.
  const known = (Array.isArray(facts) ? facts : [])
    .map((f) => String(f?.entryText ?? f?.text ?? f ?? '').trim())
    .filter(Boolean)
    .slice(0, 10);
  const knownBlock = known.length
    ? `What we already know about this person from their profile (do not ask for these again):\n${known.map((k) => `- ${k}`).join('\n')}\n\n`
    : '';
  // The person's app language: Spanish UI means any questions the
  // decider asks come back in Spanish. English turns get nothing extra.
  const langLine = language === 'es' ? '\n\nThe person is using Spanish — write the questions in Spanish.' : '';
  const userContent = `${knownBlock}${turns ? `Recent conversation:\n${turns}\n\n` : ''}New message: ${String(message)}${langLine}`;
  const messages = [
    { role: 'system', content: todayLine() + '\n\n' + ORCHESTRATOR_SYSTEM_PROMPT + (planning ? '\n\n' + GOAL_PLANNING_PROMPT : '') },
    { role: 'user', content: userContent },
  ];
  // The decider runs every time. If the call fails, times out, or the
  // model does not return usable JSON, it is asked once more. If it
  // still cannot decide, parseOrchestratorJson returns the empty
  // decision (no search).
  let text = null;
  for (let attempt = 0; attempt < 2 && text === null; attempt++) {
    try {
      const res = await invokeWithRetries(llm, messages, { maxAttempts: 2 });
      const c = res.content;
      const candidate = typeof c === 'string'
        ? c
        : Array.isArray(c) ? c.map((p) => (typeof p === 'string' ? p : p.text ?? '')).join('') : String(c ?? '');
      if (extractDecisionJson(candidate) !== null) text = candidate;
    } catch {
      // Call failed or timed out: try once more.
    }
  }
  return parseOrchestratorJson(text, message);
}

/**
 * Do the saves the orchestrator decided on. Only the explicit save_*
 * fields write anything. Memory goes to the person's profile (backend
 * only); a general learning goes to the journal only when it has no
 * personal data. Returns { saved: string[] } — short labels of what was
 * saved, for logging. Never throws for a single failed save: one bad
 * save must not lose the rest.
 */
export async function runSaves({ sql, userId = null, decision, env = null } = {}) {
  const saved = [];
  if (!decision || !sql) return { saved };

  // Memory: an enduring fact about the person goes on their PROFILE.
  // One atomic statement: skips duplicates and caps the list at 20.
  // Anonymous chat has no profile, so a person-fact is dropped.
  if (decision.memory && userId) {
    try {
      const fact = String(decision.memory).trim();
      if (fact) {
        const rows = await sql`
          UPDATE users
          SET profile_facts = array_append(COALESCE(profile_facts, '{}'), ${fact})
          WHERE id = ${userId}
            AND COALESCE(cardinality(profile_facts), 0) < 20
            AND NOT (lower(${fact}) = ANY (
              SELECT lower(x) FROM unnest(COALESCE(profile_facts, '{}')) AS x
            ))
          RETURNING id`;
        if (rows.length) saved.push('memory');
      }
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'orchestrator_memory_failed', error: String(e?.message ?? e).slice(0, 200) }));
    }
  }
  if (decision.learning && !containsPersonalData(decision.learning)) {
    try {
      await writeJournalEntry({ userId: null, entryText: decision.learning, entryType: 'learning', env });
      saved.push('learning');
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'orchestrator_learning_failed', error: String(e?.message ?? e).slice(0, 200) }));
    }
  }
  if (!userId) return { saved };
  if (decision.save_contact?.name) {
    try {
      await addContact(sql, userId, {
        name: decision.save_contact.name,
        phone: decision.save_contact.phone ?? null,
        role: decision.save_contact.role ?? null,
        notes: decision.save_contact.notes ?? null,
      });
      saved.push('contact');
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'orchestrator_contact_failed', error: String(e?.message ?? e).slice(0, 200) }));
    }
  }
  if (decision.save_appointment?.title && validDateTime(decision.save_appointment?.appt_at)) {
    try {
      await addAppointment(sql, userId, {
        title: decision.save_appointment.title,
        address: decision.save_appointment.address ?? null,
        apptAt: decision.save_appointment.appt_at,
        notes: decision.save_appointment.notes ?? null,
      });
      saved.push('appointment');
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'orchestrator_appointment_failed', error: String(e?.message ?? e).slice(0, 200) }));
    }
  }
  if (decision.save_goal?.title) {
    try {
      const kind = decision.save_goal.kind === 'long-term' ? 'long-term' : 'short-term';
      const steps = Array.isArray(decision.save_goal_steps) ? decision.save_goal_steps : [];
      await addGoal(sql, userId, { title: decision.save_goal.title, kind, steps });
      saved.push('goal');
      if (steps.length) saved.push('goal-steps');
    } catch (e) {
      console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'orchestrator_goal_failed', error: String(e?.message ?? e).slice(0, 200) }));
    }
  }
  return { saved };
}

/**
 * A short instruction for the main model, from the decision — only to
 * confirm something the server just saved for the person, so StreetChat
 * itself says so in its own voice. Returns null otherwise. (The tab
 * and plan suggestions used to ride here too; Rose removed them
 * 2026-11-28 — the model is not asked to suggest saving or planning.
 * The Creative Studio pointer lives in chat.mjs, and only when the person
 * asks to make an image, a song, or a video.)
 */
export function tabInstruction(decision) {
  if (!decision) return null;
  const didSave = decision.save_contact || decision.save_appointment || decision.save_goal;
  if (didSave) {
    const what = decision.save_contact ? 'contact' : decision.save_appointment ? 'appointment' : 'goal';
    return `You just saved that ${what} for them. Say so plainly in one short sentence, then carry on with your answer.`;
  }
  return null;
}

// The menu, as the person sees it — the labels on the side menu and the
// view headings. The decider names one of these keys (app_menu); this
// turns it into the short pointer the main model gets, on that turn only.
const APP_MENU_LABELS = {
  chat: 'Ask StreetChat',
  threads: 'Threads',
  starred: 'Starred',
  studio: 'Creative Studio',
  journal: 'Journal',
  documents: 'Important Documents',
  goals: 'Goals',
  contacts: 'Address Book',
  calendar: 'Calendar',
  peer: 'Peer advice',
};

/**
 * The app pointer: when the person is asking about the app itself, tell
 * the main model which menu item to point them to. Rides only on those
 * turns — on every other turn it returns null and the prompt is exactly
 * as it was. When the person asked to make something, the creative
 * pointer in chat.mjs already names the studio, so this stays quiet
 * rather than saying the same thing twice.
 */
export function appMenuInstruction(decision) {
  if (!decision || !decision.app_menu) return null;
  if (decision.creative_type) return null;
  const label = APP_MENU_LABELS[String(decision.app_menu).trim()];
  if (!label) return null;
  return `The person is asking about the app itself. Tell them that's in ${label}, from the menu.`;
}
