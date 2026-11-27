// test_menu.mjs — side-menu data layer tests against the LIVE Neon DB.
//
// Creates two test users, then exercises every data function in menu.mjs
// and every route in menu_routes.mjs (called directly with fake session
// objects), plus the journal read isolation and the SMS reminder sender.
// Ownership: user B must never read or delete user A's rows (null / false /
// 404). Reminders use a FAKE sendSms — no real SMS is sent.
//
// Cleanup: all test rows and both test users are deleted, and the test
// verifies 0 remain. Nothing is written to the public RAG chunks.
// Never prints a phrase, token, or secret.
//
// Usage: node test_menu.mjs   (run apply_menu_schema.mjs first)
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { registerUser } from './auth.mjs';
import { createSession } from './sessions.mjs';
import { writeJournalEntry } from './journals.mjs';
import {
  listStars, addStar, removeStar,
  listGoals, addGoal, updateGoal, addProgress, listProgress,
  listContacts, addContact, deleteContact,
  listAppointments, addAppointment, deleteAppointment,
} from './menu.mjs';
import { handleMenuApi } from './menu_routes.mjs';
import { sendDueReminders } from './reminders.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (ok) passed++; else failed++;
}

console.log('--- Side-menu tests (live Neon) ---\n');

// --- setup: two test users + one real document/chunk to star ---------------
const userA = await registerUser(sql, { firstName: 'Menu', lastName: 'Testalpha', phrase: 'test-phrase-1234', termsAccepted: true });
const userB = await registerUser(sql, { firstName: 'Menu', lastName: 'Testbeta', phrase: 'test-phrase-1234', termsAccepted: true });
if (!userA.ok || !userB.ok) {
  console.error('SETUP FAILED: could not create test users', userA.ok, userB.ok);
  process.exit(1);
}
const idA = userA.user.id;
const idB = userB.user.id;
console.log(`test users created: A=${userA.user.username} B=${userB.user.username}`);

const docRows = await sql`SELECT id FROM documents ORDER BY id LIMIT 1`;
const chunkRows = await sql`SELECT id FROM chunks ORDER BY id LIMIT 1`;
if (!docRows[0] || !chunkRows[0]) {
  console.error('SETUP FAILED: no documents/chunks in the RAG to star');
  await sql.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[idA, idB]]);
  process.exit(1);
}
const docId = docRows[0].id;
const chunkId = chunkRows[0].id;
console.log(`starring real rows: document=${docId} chunk=${chunkId}`);

const sessA = { userId: idA };
const sessB = { userId: idB };
const ids = { stars: [], goals: [], progress: [], contacts: [], appts: [], journal: [] };

try {
  // --- Stars: data functions ------------------------------------------------
  const starDoc = await addStar(sql, idA, { documentId: docId, note: 'shelter list' });
  ids.stars.push(starDoc.id);
  check('addStar (document) returns the star', starDoc.documentId === docId && starDoc.note === 'shelter list');
  const starChunk = await addStar(sql, idA, { chunkId, note: 'phone number here' });
  ids.stars.push(starChunk.id);
  check('addStar (chunk) returns the star', starChunk.chunkId === chunkId);
  check('listStars A has 2', (await listStars(sql, idA)).length === 2);
  check('listStars B is empty', (await listStars(sql, idB)).length === 0);
  check("B cannot remove A's star (false)", (await removeStar(sql, idB, starDoc.id)) === false);
  check("A's star still listed after B's attempt", (await listStars(sql, idA)).length === 2);
  check('A removes own star (true)', (await removeStar(sql, idA, starDoc.id)) === true);
  check('listStars A has 1 after removal', (await listStars(sql, idA)).length === 1);
  let threw = false;
  try { await addStar(sql, idA, {}); } catch { threw = true; }
  check('addStar with neither id throws', threw);

  // --- Goals + progress: data functions -------------------------------------
  const goal = await addGoal(sql, idA, { title: 'Get my ID replaced', kind: 'housing-plan', targetDate: '2026-12-15' });
  ids.goals.push(goal.id);
  check('addGoal returns the goal', goal.title === 'Get my ID replaced' && goal.kind === 'housing-plan' && goal.status === 'active');
  check('listGoals A has 1', (await listGoals(sql, idA)).length === 1);
  check('listGoals B is empty', (await listGoals(sql, idB)).length === 0);
  check("B cannot update A's goal (null)", (await updateGoal(sql, idB, goal.id, { status: 'done' })) === null);
  const updated = await updateGoal(sql, idA, goal.id, { status: 'done' });
  check("A updates own goal to done", updated?.status === 'done');
  threw = false;
  try { await addGoal(sql, idA, { title: 'bad', kind: 'nope' }); } catch { threw = true; }
  check('addGoal with bad kind throws', threw);
  threw = false;
  try { await addGoal(sql, idA, { title: '   ', kind: 'short-term' }); } catch { threw = true; }
  check('addGoal with blank title throws', threw);

  const prog = await addProgress(sql, idA, goal.id, 'Called the DMV, appointment booked.');
  ids.progress.push(prog.id);
  check('addProgress returns the note', prog?.note?.includes('DMV'));
  check("B cannot add progress to A's goal (null)", (await addProgress(sql, idB, goal.id, 'nope')) === null);
  check("B cannot list progress of A's goal (null)", (await listProgress(sql, idB, goal.id)) === null);
  check('listProgress A has 1', (await listProgress(sql, idA, goal.id)).length === 1);

  // --- Contacts: data functions ---------------------------------------------
  const contact = await addContact(sql, idA, { name: 'Maria (case worker)', phone: '714-555-0100', role: 'case worker', notes: 'Tuesdays' });
  ids.contacts.push(contact.id);
  check('addContact returns the contact', contact.name === 'Maria (case worker)' && contact.role === 'case worker');
  check('listContacts A has 1', (await listContacts(sql, idA)).length === 1);
  check('listContacts B is empty', (await listContacts(sql, idB)).length === 0);
  check("B cannot delete A's contact (false)", (await deleteContact(sql, idB, contact.id)) === false);
  check("A's contact still listed after B's attempt", (await listContacts(sql, idA)).length === 1);

  // --- Appointments: data functions -----------------------------------------
  const appt = await addAppointment(sql, idA, {
    title: 'DMV appointment',
    address: '123 Main St, Santa Ana',
    apptAt: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
    contactId: contact.id,
    remindVia: 'sms',
    remindAt: new Date(Date.now() - 3600 * 1000).toISOString(),
  });
  ids.appts.push(appt.id);
  check('addAppointment returns the appointment', appt.title === 'DMV appointment' && appt.contactId === contact.id);
  check('listAppointments A has 1', (await listAppointments(sql, idA)).length === 1);
  check('listAppointments B is empty', (await listAppointments(sql, idB)).length === 0);
  check("B cannot delete A's appointment (false)", (await deleteAppointment(sql, idB, appt.id)) === false);
  check("addAppointment with another user's contact returns null",
    (await addAppointment(sql, idB, { title: 'x', apptAt: new Date().toISOString(), contactId: contact.id })) === null);
  threw = false;
  try { await addAppointment(sql, idA, { title: 'x', apptAt: 'not a date' }); } catch { threw = true; }
  check('addAppointment with invalid apptAt throws', threw);

  // --- Routes: stars ---------------------------------------------------------
  let r = await handleMenuApi({ sql, session: null, method: 'GET', pathname: '/api/stars' });
  check('GET /api/stars with no session -> 401', r.handled && r.status === 401);
  r = await handleMenuApi({ sql, session: sessA, method: 'GET', pathname: '/api/stars' });
  check('GET /api/stars as A -> 200 with 1 star', r.status === 200 && r.json.stars.length === 1);
  r = await handleMenuApi({ sql, session: sessB, method: 'GET', pathname: '/api/stars' });
  check('GET /api/stars as B -> 200, empty (no leak)', r.status === 200 && r.json.stars.length === 0);
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: '/api/stars', body: {} });
  check('POST /api/stars with no id -> 400', r.status === 400);
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: '/api/stars', body: { documentId: docId, note: 'route star' } });
  check('POST /api/stars as A -> 201', r.status === 201 && r.json.star?.documentId === docId);
  if (r.json.star?.id) ids.stars.push(r.json.star.id);
  r = await handleMenuApi({ sql, session: sessB, method: 'DELETE', pathname: `/api/stars/${starChunk.id}` });
  check("DELETE /api/stars/:id as B on A's star -> 404", r.status === 404);
  r = await handleMenuApi({ sql, session: sessA, method: 'DELETE', pathname: `/api/stars/${starChunk.id}` });
  check('DELETE /api/stars/:id as A -> 200', r.status === 200);
  r = await handleMenuApi({ sql, session: sessA, method: 'DELETE', pathname: '/api/stars/00000000-0000-0000-0000-000000000000' });
  check('DELETE /api/stars/:id unknown id -> 404', r.status === 404);
  r = await handleMenuApi({ sql, session: sessA, method: 'GET', pathname: '/api/not-a-menu-route' });
  check('unknown route -> handled:false', r.handled === false);

  // --- Routes: goals ---------------------------------------------------------
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: '/api/goals', body: { kind: 'short-term' } });
  check('POST /api/goals missing title -> 400', r.status === 400);
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: '/api/goals', body: { title: 'x', kind: 'nope' } });
  check('POST /api/goals bad kind -> 400', r.status === 400);
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: '/api/goals', body: { title: 'Save for deposit', kind: 'short-term' } });
  check('POST /api/goals as A -> 201', r.status === 201 && r.json.goal?.title === 'Save for deposit');
  const routeGoalId = r.json.goal?.id;
  if (routeGoalId) ids.goals.push(routeGoalId);
  r = await handleMenuApi({ sql, session: sessB, method: 'PATCH', pathname: `/api/goals/${routeGoalId}`, body: { status: 'done' } });
  check("PATCH /api/goals/:id as B on A's goal -> 404", r.status === 404);
  r = await handleMenuApi({ sql, session: sessA, method: 'PATCH', pathname: `/api/goals/${routeGoalId}`, body: { status: 'bogus' } });
  check('PATCH /api/goals/:id bad status -> 400', r.status === 400);
  r = await handleMenuApi({ sql, session: sessA, method: 'PATCH', pathname: `/api/goals/${routeGoalId}`, body: { status: 'paused' } });
  check('PATCH /api/goals/:id as A -> 200 paused', r.status === 200 && r.json.goal?.status === 'paused');
  r = await handleMenuApi({ sql, session: sessB, method: 'POST', pathname: `/api/goals/${routeGoalId}/progress`, body: { note: 'nope' } });
  check("POST /api/goals/:id/progress as B -> 404", r.status === 404);
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: `/api/goals/${routeGoalId}/progress`, body: {} });
  check('POST /api/goals/:id/progress missing note -> 400', r.status === 400);
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: `/api/goals/${routeGoalId}/progress`, body: { note: 'Opened a savings envelope.' } });
  check('POST /api/goals/:id/progress as A -> 201', r.status === 201 && r.json.progress?.note?.includes('envelope'));
  if (r.json.progress?.id) ids.progress.push(r.json.progress.id);
  r = await handleMenuApi({ sql, session: sessB, method: 'GET', pathname: `/api/goals/${routeGoalId}/progress` });
  check("GET /api/goals/:id/progress as B -> 404", r.status === 404);
  r = await handleMenuApi({ sql, session: sessA, method: 'GET', pathname: `/api/goals/${routeGoalId}/progress` });
  check('GET /api/goals/:id/progress as A -> 200 with 1', r.status === 200 && r.json.progress.length === 1);
  r = await handleMenuApi({ sql, session: sessA, method: 'GET', pathname: '/api/goals' });
  check('GET /api/goals as A -> 200 with 2', r.status === 200 && r.json.goals.length === 2);

  // --- Routes: contacts ------------------------------------------------------
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: '/api/contacts', body: { phone: '714-555-0101' } });
  check('POST /api/contacts missing name -> 400', r.status === 400);
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: '/api/contacts', body: { name: 'Clinic front desk', phone: '714-555-0101', role: 'clinic' } });
  check('POST /api/contacts as A -> 201', r.status === 201 && r.json.contact?.name === 'Clinic front desk');
  const routeContactId = r.json.contact?.id;
  if (routeContactId) ids.contacts.push(routeContactId);
  r = await handleMenuApi({ sql, session: sessB, method: 'DELETE', pathname: `/api/contacts/${routeContactId}` });
  check("DELETE /api/contacts/:id as B -> 404", r.status === 404);
  r = await handleMenuApi({ sql, session: sessA, method: 'DELETE', pathname: `/api/contacts/${routeContactId}` });
  check('DELETE /api/contacts/:id as A -> 200', r.status === 200);
  r = await handleMenuApi({ sql, session: sessA, method: 'GET', pathname: '/api/contacts' });
  check('GET /api/contacts as A -> 200 with 1 (Maria remains)', r.status === 200 && r.json.contacts.length === 1);

  // --- Routes: appointments --------------------------------------------------
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: '/api/appointments', body: { title: 'x', apptAt: 'garbage' } });
  check('POST /api/appointments invalid apptAt -> 400', r.status === 400);
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: '/api/appointments', body: { title: 'x', apptAt: new Date().toISOString(), remindVia: 'carrier-pigeon' } });
  check('POST /api/appointments bad remindVia -> 400', r.status === 400);
  r = await handleMenuApi({ sql, session: sessA, method: 'POST', pathname: '/api/appointments', body: { title: 'Clinic check-in', apptAt: new Date(Date.now() + 72 * 3600 * 1000).toISOString(), remindVia: 'none' } });
  check('POST /api/appointments as A -> 201', r.status === 201 && r.json.appointment?.title === 'Clinic check-in');
  const routeApptId = r.json.appointment?.id;
  if (routeApptId) ids.appts.push(routeApptId);
  r = await handleMenuApi({ sql, session: sessB, method: 'DELETE', pathname: `/api/appointments/${routeApptId}` });
  check("DELETE /api/appointments/:id as B -> 404", r.status === 404);
  r = await handleMenuApi({ sql, session: sessA, method: 'GET', pathname: '/api/appointments' });
  check('GET /api/appointments as A -> 200 with 2', r.status === 200 && r.json.appointments.length === 2);

  // --- Journal read: personal entries only, per user ------------------------
  const entryA = await writeJournalEntry({
    userId: idA,
    entryText: 'I talked with Menu Testalpha today. He likes the morning bus and wants me to remember he prefers route 43. He is working on getting his ID replaced.',
    entryType: 'session',
  });
  ids.journal.push(entryA.id);
  const entryB = await writeJournalEntry({
    userId: idB,
    entryText: 'I talked with Menu Testbeta today. She likes to sketch in the evening and wants a quiet place to draw. She asked me to remember she needs space when she is tired.',
    entryType: 'session',
  });
  ids.journal.push(entryB.id);
  // A general entry exists in the table too — the journal route must not show it.
  const entryGeneral = await writeJournalEntry({
    userId: null,
    entryText: 'I learned the OC Bus Wave pass caps at $4.50 a day. That is worth telling anyone who rides every day.',
    entryType: 'learning',
  });
  ids.journal.push(entryGeneral.id);

  r = await handleMenuApi({ sql, session: sessA, method: 'GET', pathname: '/api/journal' });
  check("GET /api/journal as A sees only A's entry",
    r.status === 200 && r.json.entries.length === 1 && r.json.entries[0].entryText.includes('route 43'));
  r = await handleMenuApi({ sql, session: sessB, method: 'GET', pathname: '/api/journal' });
  check("GET /api/journal as B sees only B's entry",
    r.status === 200 && r.json.entries.length === 1 && r.json.entries[0].entryText.includes('sketch'));
  r = await handleMenuApi({ sql, session: null, method: 'GET', pathname: '/api/journal' });
  check('GET /api/journal with no session -> 401', r.status === 401);

  // --- Reminders: fake sender, no real SMS ----------------------------------
  const fakePhoneA = '+17145550199';
  await createSession(sql, { userId: idA, channel: 'sms', channelKey: fakePhoneA });
  // B has no SMS session on purpose: their due appointment must be skipped.
  const dueB = await addAppointment(sql, idB, {
    title: 'Housing intake',
    apptAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    remindVia: 'sms',
    remindAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
  });
  ids.appts.push(dueB.id);

  const captured = [];
  const fakeSend = async (phone, message) => {
    captured.push({ phone, message });
    return { ok: true };
  };
  const first = await sendDueReminders(sql, fakeSend);
  check('sendDueReminders: 1 sent (A), 1 skipped (B, no SMS session)',
    first.sent === 1 && first.skipped === 1, JSON.stringify(first));
  check('fake SMS captured exactly once, to A\'s number, with title + address',
    captured.length === 1 && captured[0].phone === fakePhoneA
      && captured[0].message.includes('DMV appointment')
      && captured[0].message.includes('123 Main St'));
  const marked = await sql`SELECT reminder_sent_at FROM appointments WHERE id = ${appt.id}`;
  check("A's appointment reminder_sent_at is set", Boolean(marked[0]?.reminder_sent_at));
  const second = await sendDueReminders(sql, fakeSend);
  check('second run sends nothing twice (sent=0)', second.sent === 0, JSON.stringify(second));
  check('no duplicate SMS captured on second run', captured.length === 1);
} finally {
  // --- cleanup: delete both test users (cascades remove their rows) ---------
  // The general journal entry has no owner, so delete test journal rows by id.
  if (ids.journal.length) {
    await sql.query('DELETE FROM journal_entries WHERE id = ANY($1::uuid[])', [ids.journal]);
  }
  await sql.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[idA, idB]]);
  const left = await sql.query(
    `SELECT
       (SELECT count(*) FROM starred_resources WHERE user_id = ANY($1::uuid[])) AS stars,
       (SELECT count(*) FROM goals WHERE user_id = ANY($1::uuid[])) AS goals,
       (SELECT count(*) FROM goal_progress WHERE goal_id = ANY($2::uuid[])) AS progress,
       (SELECT count(*) FROM contacts WHERE user_id = ANY($1::uuid[])) AS contacts,
       (SELECT count(*) FROM appointments WHERE user_id = ANY($1::uuid[])) AS appts,
       (SELECT count(*) FROM sessions WHERE user_id = ANY($1::uuid[])) AS sessions,
       (SELECT count(*) FROM journal_entries WHERE id = ANY($3::uuid[])) AS journal,
       (SELECT count(*) FROM users WHERE id = ANY($1::uuid[])) AS users`,
    [[idA, idB], ids.goals, ids.journal],
  );
  const l = left[0];
  console.log(`\ncleanup remaining: stars=${l.stars} goals=${l.goals} progress=${l.progress} contacts=${l.contacts} appts=${l.appts} sessions=${l.sessions} journal=${l.journal} users=${l.users}`);
  check('cleanup: 0 test stars remain', Number(l.stars) === 0);
  check('cleanup: 0 test goals remain', Number(l.goals) === 0);
  check('cleanup: 0 test goal_progress remain', Number(l.progress) === 0);
  check('cleanup: 0 test contacts remain', Number(l.contacts) === 0);
  check('cleanup: 0 test appointments remain', Number(l.appts) === 0);
  check('cleanup: 0 test sessions remain', Number(l.sessions) === 0);
  check('cleanup: 0 test journal rows remain', Number(l.journal) === 0);
  check('cleanup: 0 test users remain', Number(l.users) === 0);
}

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
