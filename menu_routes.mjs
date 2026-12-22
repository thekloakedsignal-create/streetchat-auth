// StreetChat side-menu API routes. The server mounts this module and calls
// handleMenuApi with the already-validated web session
// (session = { userId, ... } or null). It returns
//   { handled: true, status, json }   — this module answered the request, or
//   { handled: false }                — not a menu route; the server handles it.
//
// Ownership: every lookup is by id AND user_id (see menu.mjs), so an id
// belonging to another user is indistinguishable from an unknown id:
// 404 { error: 'not found' }.
// GET /api/journal returns the caller's PERSONAL journal entries only —
// never another user's entries, never the general journal (user_id NULL).

import {
  GOAL_KINDS,
  GOAL_STATUSES,
  REMIND_VIA,
  listStars,
  addStar,
  removeStar,
  getStarDetail,
  listGoals,
  addGoal,
  updateGoal,
  removeGoal,
  addProgress,
  listProgress,
  listContacts,
  addContact,
  deleteContact,
  listAppointments,
  addAppointment,
  deleteAppointment,
} from './menu.mjs';
import { writeJournalEntry, MEDIA_KINDS, MAX_MEDIA_BYTES, mediaBytes } from './journals.mjs';

const RESOURCES = new Set(['stars', 'goals', 'contacts', 'appointments', 'journal', 'studio', 'profile', 'account']);

function ok(status, json) {
  return { handled: true, status, json };
}
function badRequest(message) {
  return ok(400, { error: message });
}
function notFound() {
  return ok(404, { error: 'not found' });
}

function hasText(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function validDate(v) {
  if (v === undefined || v === null || v === '') return false;
  return !Number.isNaN(new Date(v).getTime());
}

function bodyObject(body) {
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
}

/**
 * Handle one menu API request.
 * @param {object} opts
 * @param {object} opts.sql - Neon serverless client
 * @param {object|null} opts.session - validated web session { userId, ... } or null
 * @param {string} opts.method - HTTP method (GET, POST, PATCH, DELETE)
 * @param {string} opts.pathname - request path, e.g. '/api/goals/abc/progress'
 * @param {object} [opts.body] - parsed JSON body (for POST/PATCH)
 */
export async function handleMenuApi({ sql, session, method, pathname, body }) {
  const parts = String(pathname ?? '')
    .split('/')
    .filter(Boolean);
  if (parts.length < 2 || parts[0] !== 'api' || !RESOURCES.has(parts[1])) {
    return { handled: false };
  }
  const resource = parts[1];
  const id = parts[2] ?? null;
  const sub = parts[3] ?? null;
  const m = String(method ?? '').toUpperCase();

  if (!session?.userId) {
    return ok(401, { error: 'not logged in' });
  }
  const userId = session.userId;

  try {
    // --- Stars -------------------------------------------------------------
    if (resource === 'stars') {
      if (!id && m === 'GET') return ok(200, { stars: await listStars(sql, userId) });
      if (id && !sub && m === 'GET') {
        const star = await getStarDetail(sql, userId, id);
        return star ? ok(200, { star }) : notFound();
      }
      if (!id && m === 'POST') {
        const b = bodyObject(body);
        if (!b) return badRequest('request body is required');
        if (b.documentId == null && b.chunkId == null) {
          return badRequest('a documentId or chunkId is required');
        }
        const star = await addStar(sql, userId, {
          documentId: b.documentId ?? null,
          chunkId: b.chunkId ?? null,
          note: b.note ?? null,
        });
        return ok(201, { star });
      }
      if (id && !sub && m === 'DELETE') {
        const removed = await removeStar(sql, userId, id);
        return removed ? ok(200, { ok: true }) : notFound();
      }
      return ok(405, { error: 'method not allowed' });
    }

    // --- Goals -------------------------------------------------------------
    if (resource === 'goals') {
      if (!id && m === 'GET') return ok(200, { goals: await listGoals(sql, userId) });
      if (!id && m === 'POST') {
        const b = bodyObject(body);
        if (!b) return badRequest('request body is required');
        if (!hasText(b.title)) return badRequest('title is required');
        if (!GOAL_KINDS.includes(b.kind)) {
          return badRequest(`kind must be one of ${GOAL_KINDS.join(', ')}`);
        }
        if (b.targetDate !== undefined && b.targetDate !== null && !validDate(b.targetDate)) {
          return badRequest('targetDate is not a valid date');
        }
        if (b.steps !== undefined && !Array.isArray(b.steps)) return badRequest('steps must be an array');
        const goal = await addGoal(sql, userId, {
          title: b.title,
          kind: b.kind,
          targetDate: b.targetDate ?? null,
          steps: b.steps ?? [],
        });
        return ok(201, { goal });
      }
      if (id && !sub && m === 'PATCH') {
        const b = bodyObject(body);
        if (!b) return badRequest('request body is required');
        if (b.status !== undefined && !GOAL_STATUSES.includes(b.status)) {
          return badRequest(`status must be one of ${GOAL_STATUSES.join(', ')}`);
        }
        if (b.title !== undefined && !hasText(b.title)) return badRequest('title must not be empty');
        if (b.targetDate !== undefined && b.targetDate !== null && !validDate(b.targetDate)) {
          return badRequest('targetDate is not a valid date');
        }
        if (b.steps !== undefined && !Array.isArray(b.steps)) return badRequest('steps must be an array');
        const goal = await updateGoal(sql, userId, id, {
          status: b.status,
          title: b.title,
          targetDate: b.targetDate,
          steps: b.steps,
        });
        return goal ? ok(200, { goal }) : notFound();
      }
      if (id && !sub && m === 'DELETE') {
        const removed = await removeGoal(sql, userId, id);
        return removed ? ok(200, { ok: true }) : notFound();
      }
      if (id && sub === 'progress' && m === 'POST') {
        const b = bodyObject(body);
        if (!b) return badRequest('request body is required');
        if (!hasText(b.note)) return badRequest('note is required');
        const progress = await addProgress(sql, userId, id, b.note);
        return progress ? ok(201, { progress }) : notFound();
      }
      if (id && sub === 'progress' && m === 'GET') {
        const progress = await listProgress(sql, userId, id);
        return progress ? ok(200, { progress }) : notFound();
      }
      return ok(405, { error: 'method not allowed' });
    }

    // --- Contacts ----------------------------------------------------------
    if (resource === 'contacts') {
      if (!id && m === 'GET') return ok(200, { contacts: await listContacts(sql, userId) });
      if (!id && m === 'POST') {
        const b = bodyObject(body);
        if (!b) return badRequest('request body is required');
        if (!hasText(b.name)) return badRequest('name is required');
        const contact = await addContact(sql, userId, {
          name: b.name,
          phone: b.phone ?? null,
          role: b.role ?? null,
          notes: b.notes ?? null,
        });
        return ok(201, { contact });
      }
      if (id && !sub && m === 'DELETE') {
        const removed = await deleteContact(sql, userId, id);
        return removed ? ok(200, { ok: true }) : notFound();
      }
      return ok(405, { error: 'method not allowed' });
    }

    // --- Appointments ------------------------------------------------------
    if (resource === 'appointments') {
      if (!id && m === 'GET') {
        return ok(200, { appointments: await listAppointments(sql, userId) });
      }
      if (!id && m === 'POST') {
        const b = bodyObject(body);
        if (!b) return badRequest('request body is required');
        if (!hasText(b.title)) return badRequest('title is required');
        if (!validDate(b.apptAt)) return badRequest('apptAt is not a valid date');
        if (b.remindVia !== undefined && b.remindVia !== null && !REMIND_VIA.includes(b.remindVia)) {
          return badRequest(`remindVia must be one of ${REMIND_VIA.join(', ')}`);
        }
        if (b.remindAt !== undefined && b.remindAt !== null && !validDate(b.remindAt)) {
          return badRequest('remindAt is not a valid date');
        }
        const appointment = await addAppointment(sql, userId, {
          title: b.title,
          address: b.address ?? null,
          apptAt: b.apptAt,
          contactId: b.contactId ?? null,
          notes: b.notes ?? null,
          remindVia: b.remindVia ?? 'sms',
          remindAt: b.remindAt ?? null,
        });
        if (!appointment) return badRequest('contact not found');
        return ok(201, { appointment });
      }
      if (id && !sub && m === 'DELETE') {
        const removed = await deleteAppointment(sql, userId, id);
        return removed ? ok(200, { ok: true }) : notFound();
      }
      return ok(405, { error: 'method not allowed' });
    }

    // --- Journal (the person's own entries only) ------------------------
    // GET returns ONLY entries the caller wrote themself (source='user'):
    // their Journal-tab entries (words, a photo) and Art Studio items
    // they saved to their journal. The AI's own journal about them
    // (source='model': conversation summaries, facts it was asked to
    // remember) is its memory — it lives in the same table but is NEVER
    // returned here. POST writes the person's own entry AND embeds it, so
    // it enters the model memory (getJournalContext can retrieve it next
    // time they talk). Entries are newest first.
    if (resource === 'journal' || resource === 'studio') {
      if (!id && m === 'GET') {
        const source = resource === 'studio' ? 'studio' : 'user';
        const rows = await sql`
          SELECT id, entry_text, entry_type, media_kind, media_url, created_at
          FROM journal_entries WHERE user_id = ${userId} AND source = ${source}
          ORDER BY created_at DESC LIMIT 50`;
        return ok(200, {
          entries: rows.map((r) => ({
            id: r.id,
            entryText: r.entry_text,
            entryType: r.entry_type,
            mediaKind: r.media_kind,
            mediaUrl: r.media_url,
            createdAt: r.created_at,
          })),
        });
      }
      if (!id && m === 'POST') {
        const b = bodyObject(body);
        const text = typeof b?.entryText === 'string' ? b.entryText : '';
        const mediaKind = typeof b?.mediaKind === 'string' ? b.mediaKind : null;
        const mediaUrl = typeof b?.mediaUrl === 'string' ? b.mediaUrl : null;
        if (!text.trim() && !mediaUrl) return badRequest('Write something first, or add a photo.');
        if (mediaKind !== null && !MEDIA_KINDS.includes(mediaKind)) {
          return badRequest(`mediaKind must be one of ${MEDIA_KINDS.join(', ')}`);
        }
        if (mediaKind && !mediaUrl) return badRequest('mediaKind needs mediaUrl.');
        if (mediaUrl) {
          const isData = mediaUrl.startsWith('data:');
          const isRemote = /^https?:\/\//.test(mediaUrl);
          if (!isData && !isRemote) return badRequest('media must be a data URL or an http(s) URL.');
          if (mediaKind === 'video' && !isRemote) return badRequest('video media must be a URL.');
          if (mediaBytes(mediaUrl) > MAX_MEDIA_BYTES) return badRequest('media is too large (5 MB max).');
        }
        const destination = b?.destination === 'studio' ? 'studio' : 'user';
        if (destination === 'studio' && !mediaUrl) return badRequest('studio saves need media.');
        const entry = await writeJournalEntry({ userId, entryText: text, entryType: 'session', source: destination, mediaKind, mediaUrl });
        return ok(201, {
          ok: true,
          entry: { id: entry.id, entryType: entry.entryType, mediaKind: entry.mediaKind, mediaUrl: entry.mediaUrl, createdAt: entry.createdAt },
        });
      }
      return ok(405, { error: 'method not allowed' });
    }

    // --- Profile -----------------------------------------------------------
    // Optional facts and preferences on the caller's own account row.
    // Everything is optional; an empty profile is fine. Eligibility facts
    // that changed (city, age, pets) are also written once as a session
    // journal entry, so the decider already knows them and does not ask
    // again — the same memory path the orchestrator uses.
    if (resource === 'profile') {
      if (!id && m === 'GET') {
        const rows = await sql`
          SELECT display_name, nickname, age, pets, city, theme, language, voice, profile_photo
          FROM users WHERE id = ${userId}`;
        if (!rows[0]) return notFound();
        const p = rows[0];
        return ok(200, {
          profile: {
            name: p.display_name ?? null, nickname: p.nickname ?? null,
            age: p.age ?? null, pets: p.pets ?? null, city: p.city ?? null,
            theme: p.theme ?? null, language: p.language ?? null,
            voice: p.voice ?? null, profilePhoto: p.profile_photo ?? null,
          },
        });
      }
      if (!id && (m === 'POST' || m === 'PATCH')) {
        const b = bodyObject(body);
        if (!b) return badRequest('request body is required');
        const patch = {};
        if (b.name !== undefined) {
          if (!hasText(b.name)) return badRequest('name must not be empty');
          patch.display_name = String(b.name).trim().slice(0, 120);
        }
        if (b.nickname !== undefined) {
          patch.nickname = hasText(b.nickname) ? String(b.nickname).trim().slice(0, 120) : null;
        }
        if (b.age !== undefined) {
          if (b.age === null || b.age === '') { patch.age = null; }
          else {
            const n = Number(b.age);
            if (!Number.isInteger(n) || n < 0 || n > 120) return badRequest('age must be a whole number from 0 to 120');
            patch.age = n;
          }
        }
        if (b.pets !== undefined) {
          patch.pets = hasText(b.pets) ? String(b.pets).trim().slice(0, 200) : null;
        }
        if (b.city !== undefined) {
          patch.city = hasText(b.city) ? String(b.city).trim().slice(0, 120) : null;
        }
        if (b.theme !== undefined) {
          if (b.theme !== null && b.theme !== 'light' && b.theme !== 'dark') return badRequest('theme must be "light" or "dark"');
          patch.theme = b.theme;
        }
        if (b.language !== undefined) {
          if (b.language !== null && b.language !== 'en' && b.language !== 'es') return badRequest('language must be "en" or "es"');
          patch.language = b.language;
        }
        if (b.voice !== undefined) {
          if (b.voice !== null && b.voice !== '1' && b.voice !== '2') return badRequest('voice must be "1" or "2"');
          patch.voice = b.voice;
        }
        if (b.profilePhoto !== undefined) {
          if (b.profilePhoto === null || b.profilePhoto === '') { patch.profile_photo = null; }
          else {
            if (typeof b.profilePhoto !== 'string' || !b.profilePhoto.startsWith('data:image/')) return badRequest('profile photo must be an image data URL');
            if (b.profilePhoto.length > 500000) return badRequest('profile photo is too large');
            patch.profile_photo = b.profilePhoto;
          }
        }
        if (!Object.keys(patch).length) return badRequest('nothing to save');
        // Only write a memory note for eligibility facts that changed.
        const before = await sql`
          SELECT city, age, pets FROM users WHERE id = ${userId}`;
        const keys = Object.keys(patch);
        const sets = keys.map((k, i) => `${k} = $${i + 1}`).join(', ');
        const values = keys.map((k) => patch[k]);
        values.push(userId);
        const updated = await sql.query(
          `UPDATE users SET ${sets}, updated_at = now() WHERE id = $${values.length} RETURNING display_name, nickname, age, pets, city, theme, language, voice, profile_photo`,
          values,
        );
        if (!updated[0]) return notFound();
        const facts = [];
        const old = before[0] || {};
        if (patch.city !== undefined && patch.city && patch.city !== old.city) facts.push(`lives in ${patch.city}`);
        if (patch.age !== undefined && patch.age !== null && patch.age !== old.age) facts.push(`age ${patch.age}`);
        if (patch.pets !== undefined && patch.pets && patch.pets !== old.pets) facts.push(`pets: ${patch.pets}`);
        if (facts.length) {
          try {
            await writeJournalEntry({ userId, entryText: `Profile: ${facts.join('; ')}.`, entryType: 'session', source: 'user' });
          } catch { /* Profile saved; the memory note is best-effort. */ }
        }
        const p = updated[0];
        return ok(200, {
          profile: {
            name: p.display_name ?? null, nickname: p.nickname ?? null,
            age: p.age ?? null, pets: p.pets ?? null, city: p.city ?? null,
            theme: p.theme ?? null, language: p.language ?? null,
            voice: p.voice ?? null, profilePhoto: p.profile_photo ?? null,
          },
        });
      }
      return ok(405, { error: 'method not allowed' });
    }

    // --- Delete account ----------------------------------------------------
    // The caller deletes their own account and everything tied to it.
    // Child rows are deleted explicitly first; the users row goes last.
    // Peer advice is anonymous (no user_id) and sms_conversations is
    // phone-keyed, so neither has anything to delete here.
    if (resource === 'account') {
      if (!id && m === 'DELETE') {
        await sql`DELETE FROM sessions WHERE user_id = ${userId}`;
        await sql`DELETE FROM journal_entries WHERE user_id = ${userId}`;
        await sql`DELETE FROM starred_resources WHERE user_id = ${userId}`;
        await sql`DELETE FROM user_files WHERE user_id = ${userId}`;
        await sql`DELETE FROM web_chat_history WHERE user_id = ${userId}`;
        await sql`DELETE FROM web_chat_threads WHERE user_id = ${userId}`;
        await sql`DELETE FROM contacts WHERE user_id = ${userId}`;
        await sql`DELETE FROM appointments WHERE user_id = ${userId}`;
        await sql`DELETE FROM goal_progress WHERE goal_id IN (SELECT id FROM goals WHERE user_id = ${userId})`;
        await sql`DELETE FROM goals WHERE user_id = ${userId}`;
        await sql`DELETE FROM media_jobs WHERE user_id = ${userId}`;
        await sql`DELETE FROM media_usage WHERE user_id = ${userId}`;
        await sql`DELETE FROM sms_history WHERE user_id = ${userId}`;
        const gone = await sql`DELETE FROM users WHERE id = ${userId} RETURNING id`;
        if (!gone[0]) return notFound();
        return ok(200, { ok: true });
      }
      return ok(405, { error: 'method not allowed' });
    }

    return { handled: false };
  } catch (e) {
    // Validation errors from the data layer are the client's fault (400);
    // anything else is a server error — never leak internals.
    const msg = String(e?.message ?? '');
    if (/required|must be|not a valid date|not found/i.test(msg)) {
      return badRequest(msg);
    }
    console.error('handleMenuApi error:', e);
    return ok(500, { error: 'internal error' });
  }
}
