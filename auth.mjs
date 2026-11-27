// StreetChat unified identity — piece 1 of the auth layer.
// One account per person, shared by web and SMS. Identity is a username
// (first + last name, case-insensitive) plus a personally chosen phrase.
// No email, phone, social login, passkey, or device binding is required.
// Phrases are stored only as Argon2id hashes. All failures return the same
// generic message so an attacker cannot tell a bad username from a bad phrase.
import argon2 from 'argon2';

export const GENERIC_FAILURE = 'Invalid username or personal phrase.';
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;
const MIN_PHRASE_LENGTH = 4;

// Normalize a name part: trim, collapse inner whitespace, lowercase.
function normPart(s) {
  return String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeUsername(firstName, lastName, middleInitial) {
  const first = normPart(firstName);
  const last = normPart(lastName);
  const mid = normPart(middleInitial);
  return mid ? `${first} ${mid} ${last}` : `${first} ${last}`;
}

function displayName(firstName, lastName, middleInitial) {
  const cap = (s) =>
    String(s ?? '').trim().replace(/\s+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const first = cap(firstName);
  const last = cap(lastName);
  const mid = String(middleInitial ?? '').trim().toUpperCase();
  return mid ? `${first} ${mid} ${last}` : `${first} ${last}`;
}

// A fixed hash used for dummy verification when the username does not exist,
// so a wrong username costs the same time as a wrong phrase.
let dummyHash = null;
async function getDummyHash() {
  if (!dummyHash) dummyHash = await argon2.hash('dummy-phrase-that-matches-nothing');
  return dummyHash;
}

/**
 * Register a person. Returns { ok: true, user: { id, username, displayName } }.
 * Username collision rule, per spec: first + last; if taken, insert the
 * middle initial; if still taken, append a simple number (2, 3, ...).
 * The phrase must be at least 4 characters; nothing else is imposed on it.
 */
export async function registerUser(sql, { firstName, lastName, middleInitial, phrase }) {
  const first = normPart(firstName);
  const last = normPart(lastName);
  if (!first || !last) return { ok: false, error: 'First and last name are required.' };
  if (!phrase || String(phrase).length < MIN_PHRASE_LENGTH) {
    return { ok: false, error: 'Please choose a personal phrase of at least 4 characters.' };
  }
  const mid = normPart(middleInitial).slice(0, 1) || null;

  const candidates = [];
  candidates.push(normalizeUsername(first, last, null));
  if (mid) candidates.push(normalizeUsername(first, last, mid));
  // Simple numeric disambiguator, starting at 2.
  let n = 2;
  while (candidates.length < 12) {
    const base = mid ? normalizeUsername(first, last, mid) : normalizeUsername(first, last, null);
    candidates.push(`${base} ${n}`);
    n++;
  }

  const hash = await argon2.hash(String(phrase), { type: argon2.argon2id });
  for (const username of candidates) {
    try {
      const rows = await sql`
        INSERT INTO users (username, display_name, password_hash, middle_initial)
        VALUES (${username}, ${displayName(first, last, mid)}, ${hash}, ${mid})
        RETURNING id, username, display_name`;
      const u = rows[0];
      return { ok: true, user: { id: u.id, username: u.username, displayName: u.display_name } };
    } catch (e) {
      // 23505 = unique violation: username taken, try the next candidate.
      if (e?.code === '23505') continue;
      throw e;
    }
  }
  return { ok: false, error: 'Could not create an account. Please try again.' };
}

/**
 * Log in. Input username is matched case-insensitively.
 * Always returns the same generic message on failure, whether the username
 * does not exist, the phrase is wrong, or the account is temporarily locked.
 */
export async function loginUser(sql, { username, phrase }) {
  const normalized = normPart(username);
  const rows = await sql`
    SELECT id, username, display_name, password_hash, status, failed_attempts, locked_until
    FROM users WHERE username = ${normalized}`;
  const user = rows[0];

  if (!user) {
    await argon2.verify(await getDummyHash(), String(phrase ?? ''));
    return { ok: false, error: GENERIC_FAILURE };
  }
  if (user.status !== 'active') return { ok: false, error: GENERIC_FAILURE };
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    return { ok: false, error: GENERIC_FAILURE };
  }

  let valid = false;
  try {
    valid = await argon2.verify(user.password_hash, String(phrase ?? ''));
  } catch {
    valid = false;
  }

  if (!valid) {
    const attempts = (user.failed_attempts || 0) + 1;
    if (attempts >= MAX_FAILED_ATTEMPTS) {
      await sql`
        UPDATE users SET failed_attempts = ${attempts},
          locked_until = now() + (${LOCKOUT_MINUTES} || ' minutes')::interval,
          updated_at = now() WHERE id = ${user.id}`;
    } else {
      await sql`
        UPDATE users SET failed_attempts = ${attempts}, updated_at = now()
        WHERE id = ${user.id}`;
    }
    return { ok: false, error: GENERIC_FAILURE };
  }

  await sql`
    UPDATE users SET failed_attempts = 0, locked_until = NULL,
      last_login_at = now(), updated_at = now() WHERE id = ${user.id}`;
  return {
    ok: true,
    user: { id: user.id, username: user.username, displayName: user.display_name },
  };
}

/** Change the personal phrase after authentication. */
export async function changePhrase(sql, { userId, currentPhrase, newPhrase }) {
  if (!newPhrase || String(newPhrase).length < MIN_PHRASE_LENGTH) {
    return { ok: false, error: 'Please choose a personal phrase of at least 4 characters.' };
  }
  const rows = await sql`SELECT password_hash FROM users WHERE id = ${userId}`;
  if (!rows[0]) return { ok: false, error: 'Account not found.' };
  let valid = false;
  try {
    valid = await argon2.verify(rows[0].password_hash, String(currentPhrase ?? ''));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, error: 'Your current phrase did not match.' };
  const hash = await argon2.hash(String(newPhrase), { type: argon2.argon2id });
  await sql`UPDATE users SET password_hash = ${hash}, updated_at = now() WHERE id = ${userId}`;
  return { ok: true };
}

export async function getUserById(sql, userId) {
  const rows = await sql`
    SELECT id, username, display_name, status, created_at, last_login_at
    FROM users WHERE id = ${userId}`;
  return rows[0] ?? null;
}
