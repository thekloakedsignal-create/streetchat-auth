// StreetChat side-menu data layer — starred resources, goals + progress,
// address book, calendar + reminders. All functions take the Neon
// serverless `sql` client and a userId, and enforce ownership in SQL:
// rows are always looked up by id AND user_id, so a wrong-owner id returns
// null/false, never the row (same pattern as storage.mjs).
// Returns plain objects (no embeddings, no hashes).

export const GOAL_KINDS = ['housing-plan', 'short-term', 'long-term'];
export const GOAL_STATUSES = ['active', 'done', 'paused'];
export const REMIND_VIA = ['sms', 'web', 'none'];

function requireUserId(userId) {
  if (!userId) throw new Error('userId is required.');
}

function cleanText(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function cleanSteps(v) {
  if (!Array.isArray(v)) throw new Error('steps must be an array.');
  return v
    .map((s) => {
      if (typeof s === 'string') return { text: s.trim(), done: false, targetDate: null, remindAt: null, reminderSentAt: null };
      if (!s || typeof s !== 'object') return null;
      const text = typeof s.text === 'string' ? s.text.trim() : '';
      if (!text) return null;
      return {
        text,
        done: !!s.done,
        targetDate: typeof s.targetDate === 'string' && s.targetDate ? s.targetDate : null,
        remindAt: typeof s.remindAt === 'string' && s.remindAt ? s.remindAt : null,
        // Preserve an already-sent marker so a later edit (e.g. ticking a
        // checkbox) never re-arms a reminder that already went out.
        reminderSentAt: typeof s.reminderSentAt === 'string' && s.reminderSentAt ? s.reminderSentAt : null,
      };
    })
    .filter(Boolean);
}

function parseDate(v, field) {
  if (v === undefined || v === null || v === '') return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`${field} is not a valid date.`);
  return d.toISOString();
}

function starOut(r) {
  return {
    id: r.id,
    userId: r.user_id,
    documentId: r.document_id,
    chunkId: r.chunk_id,
    note: r.note,
    createdAt: r.created_at,
  };
}

function goalOut(r) {
  return {
    id: r.id,
    userId: r.user_id,
    title: r.title,
    kind: r.kind,
    steps: Array.isArray(r.steps) ? r.steps : [],
    targetDate: r.target_date,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function progressOut(r) {
  return { id: r.id, goalId: r.goal_id, note: r.note, createdAt: r.created_at };
}

function contactOut(r) {
  return {
    id: r.id,
    userId: r.user_id,
    name: r.name,
    phone: r.phone,
    role: r.role,
    notes: r.notes,
    createdAt: r.created_at,
  };
}

function appointmentOut(r) {
  return {
    id: r.id,
    userId: r.user_id,
    title: r.title,
    address: r.address,
    apptAt: r.appt_at,
    contactId: r.contact_id,
    notes: r.notes,
    remindVia: r.remind_via,
    remindAt: r.remind_at,
    reminderSentAt: r.reminder_sent_at,
    createdAt: r.created_at,
  };
}

// --- Starred resources -----------------------------------------------------

export async function listStars(sql, userId) {
  requireUserId(userId);
  const rows = await sql`
    SELECT id, user_id, document_id, chunk_id, note, created_at
    FROM starred_resources WHERE user_id = ${userId}
    ORDER BY created_at DESC`;
  return rows.map(starOut);
}

export async function addStar(sql, userId, { documentId = null, chunkId = null, note = null } = {}) {
  requireUserId(userId);
  if (documentId == null && chunkId == null) {
    throw new Error('addStar: a documentId or chunkId is required.');
  }
  const rows = await sql`
    INSERT INTO starred_resources (user_id, document_id, chunk_id, note)
    VALUES (${userId}, ${documentId}, ${chunkId}, ${cleanText(note)})
    RETURNING id, user_id, document_id, chunk_id, note, created_at`;
  return starOut(rows[0]);
}

export async function removeStar(sql, userId, starId) {
  requireUserId(userId);
  if (!starId) return false;
  const rows = await sql`
    DELETE FROM starred_resources WHERE id = ${starId} AND user_id = ${userId}
    RETURNING id`;
  return rows.length > 0;
}

// One starred resource with the information behind it: the saved chunk's
// text (or the document's first chunk when only a document was saved),
// plus the document title, category, and source page. Returns null when
// the star does not exist or belongs to another user.
export async function getStarDetail(sql, userId, starId) {
  requireUserId(userId);
  if (!starId) return null;
  const stars = await sql`
    SELECT id, user_id, document_id, chunk_id, note, created_at
    FROM starred_resources WHERE id = ${starId} AND user_id = ${userId}`;
  if (!stars.length) return null;
  const s = stars[0];
  let content = null, docTitle = null, sourceUrl = null, category = null;
  if (s.chunk_id != null) {
    const rows = await sql`
      SELECT c.text AS chunk_text, d.title AS doc_title, d.source_url, d.category
      FROM chunks c JOIN documents d ON d.id = c.document_id
      WHERE c.id = ${s.chunk_id}`;
    if (rows.length) {
      content = rows[0].chunk_text;
      docTitle = rows[0].doc_title;
      sourceUrl = rows[0].source_url;
      category = rows[0].category;
    }
  } else if (s.document_id != null) {
    const docs = await sql`
      SELECT title, source_url, category FROM documents WHERE id = ${s.document_id}`;
    if (docs.length) {
      docTitle = docs[0].title;
      sourceUrl = docs[0].source_url;
      category = docs[0].category;
      const first = await sql`
        SELECT text FROM chunks WHERE document_id = ${s.document_id}
        ORDER BY chunk_index ASC LIMIT 1`;
      if (first.length) content = first[0].text;
    }
  }
  return { ...starOut(s), docTitle, sourceUrl, category, content };
}

// --- Goals + progress ------------------------------------------------------

export async function listGoals(sql, userId) {
  requireUserId(userId);
  const rows = await sql`
    SELECT id, user_id, title, kind, target_date, status, steps, created_at, updated_at
    FROM goals WHERE user_id = ${userId}
    ORDER BY created_at DESC`;
  return rows.map(goalOut);
}

export async function addGoal(sql, userId, { title, kind, targetDate = null, steps = [] } = {}) {
  requireUserId(userId);
  const cleanTitle = cleanText(title);
  if (!cleanTitle) throw new Error('addGoal: title is required.');
  if (!GOAL_KINDS.includes(kind)) throw new Error(`addGoal: kind must be one of ${GOAL_KINDS.join(', ')}.`);
  const clean = cleanSteps(steps);
  const rows = await sql`
    INSERT INTO goals (user_id, title, kind, target_date, steps)
    VALUES (${userId}, ${cleanTitle}, ${kind}, ${targetDate || null}, ${JSON.stringify(clean)}::jsonb)
    RETURNING id, user_id, title, kind, target_date, status, steps, created_at, updated_at`;
  return goalOut(rows[0]);
}

export async function updateGoal(sql, userId, goalId, { status, title, targetDate, steps } = {}) {
  requireUserId(userId);
  if (!goalId) return null;
  if (status !== undefined && !GOAL_STATUSES.includes(status)) {
    throw new Error(`updateGoal: status must be one of ${GOAL_STATUSES.join(', ')}.`);
  }
  if (title !== undefined && !cleanText(title)) throw new Error('updateGoal: title must not be empty.');
  const sets = [];
  const params = [goalId, userId];
  let i = 3;
  if (status !== undefined) { sets.push(`status = $${i++}`); params.push(status); }
  if (title !== undefined) { sets.push(`title = $${i++}`); params.push(cleanText(title)); }
  if (targetDate !== undefined) { sets.push(`target_date = $${i++}`); params.push(targetDate || null); }
  if (steps !== undefined) { sets.push(`steps = $${i++}::jsonb`); params.push(JSON.stringify(cleanSteps(steps))); }
  if (!sets.length) {
    // Nothing to change: return the goal if it is theirs, else null.
    const rows = await sql`
      SELECT id, user_id, title, kind, target_date, status, steps, created_at, updated_at
      FROM goals WHERE id = ${goalId} AND user_id = ${userId}`;
    return rows[0] ? goalOut(rows[0]) : null;
  }
  const rows = await sql.query(
    `UPDATE goals SET ${sets.join(', ')}, updated_at = now()
     WHERE id = $1 AND user_id = $2
     RETURNING id, user_id, title, kind, target_date, status, steps, created_at, updated_at`,
    params,
  );
  return rows[0] ? goalOut(rows[0]) : null;
}

export async function removeGoal(sql, userId, goalId) {
  requireUserId(userId);
  if (!goalId) return false;
  const rows = await sql`
    DELETE FROM goals WHERE id = ${goalId} AND user_id = ${userId}
    RETURNING id`;
  return rows.length > 0;
}

export async function addProgress(sql, userId, goalId, note) {
  requireUserId(userId);
  const cleanNote = cleanText(note);
  if (!cleanNote) throw new Error('addProgress: note is required.');
  // Ownership check first: the goal must be theirs.
  const owned = await sql`SELECT id FROM goals WHERE id = ${goalId} AND user_id = ${userId}`;
  if (!owned[0]) return null;
  const rows = await sql`
    INSERT INTO goal_progress (goal_id, note)
    VALUES (${goalId}, ${cleanNote})
    RETURNING id, goal_id, note, created_at`;
  return progressOut(rows[0]);
}

export async function listProgress(sql, userId, goalId) {
  requireUserId(userId);
  const owned = await sql`SELECT id FROM goals WHERE id = ${goalId} AND user_id = ${userId}`;
  if (!owned[0]) return null;
  const rows = await sql`
    SELECT id, goal_id, note, created_at FROM goal_progress
    WHERE goal_id = ${goalId} ORDER BY created_at ASC`;
  return rows.map(progressOut);
}

// --- Contacts (address book) -----------------------------------------------

export async function listContacts(sql, userId) {
  requireUserId(userId);
  const rows = await sql`
    SELECT id, user_id, name, phone, role, notes, created_at
    FROM contacts WHERE user_id = ${userId}
    ORDER BY name ASC, created_at DESC`;
  return rows.map(contactOut);
}

export async function addContact(sql, userId, { name, phone = null, role = null, notes = null } = {}) {
  requireUserId(userId);
  const cleanName = cleanText(name);
  if (!cleanName) throw new Error('addContact: name is required.');
  const rows = await sql`
    INSERT INTO contacts (user_id, name, phone, role, notes)
    VALUES (${userId}, ${cleanName}, ${cleanText(phone)}, ${cleanText(role)}, ${cleanText(notes)})
    RETURNING id, user_id, name, phone, role, notes, created_at`;
  return contactOut(rows[0]);
}

export async function deleteContact(sql, userId, contactId) {
  requireUserId(userId);
  if (!contactId) return false;
  const rows = await sql`
    DELETE FROM contacts WHERE id = ${contactId} AND user_id = ${userId}
    RETURNING id`;
  return rows.length > 0;
}

// --- Appointments (calendar) -----------------------------------------------

export async function listAppointments(sql, userId) {
  requireUserId(userId);
  const rows = await sql`
    SELECT id, user_id, title, address, appt_at, contact_id, notes,
      remind_via, remind_at, reminder_sent_at, created_at
    FROM appointments WHERE user_id = ${userId}
    ORDER BY appt_at ASC`;
  return rows.map(appointmentOut);
}

export async function addAppointment(
  sql,
  userId,
  { title, address = null, apptAt, contactId = null, notes = null, remindVia = 'sms', remindAt = null } = {},
) {
  requireUserId(userId);
  const cleanTitle = cleanText(title);
  if (!cleanTitle) throw new Error('addAppointment: title is required.');
  const apptIso = parseDate(apptAt, 'apptAt');
  if (!apptIso) throw new Error('addAppointment: apptAt is required.');
  if (!REMIND_VIA.includes(remindVia)) {
    throw new Error(`addAppointment: remindVia must be one of ${REMIND_VIA.join(', ')}.`);
  }
  const remindIso = parseDate(remindAt, 'remindAt');
  if (contactId) {
    // The linked contact must be theirs; a stranger's contact id is not usable.
    const owned = await sql`SELECT id FROM contacts WHERE id = ${contactId} AND user_id = ${userId}`;
    if (!owned[0]) return null;
  }
  const rows = await sql`
    INSERT INTO appointments (user_id, title, address, appt_at, contact_id, notes, remind_via, remind_at)
    VALUES (${userId}, ${cleanTitle}, ${cleanText(address)}, ${apptIso}, ${contactId}, ${cleanText(notes)}, ${remindVia}, ${remindIso})
    RETURNING id, user_id, title, address, appt_at, contact_id, notes,
      remind_via, remind_at, reminder_sent_at, created_at`;
  return appointmentOut(rows[0]);
}

export async function deleteAppointment(sql, userId, appointmentId) {
  requireUserId(userId);
  if (!appointmentId) return false;
  const rows = await sql`
    DELETE FROM appointments WHERE id = ${appointmentId} AND user_id = ${userId}
    RETURNING id`;
  return rows.length > 0;
}
