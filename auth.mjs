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
// Secret phrase rule (Rose, 2026-11-27): 8-20 characters, easy for the
// person to remember, hard for anyone else to guess.
export const MIN_PHRASE_LENGTH = 8;
export const MAX_PHRASE_LENGTH = 20;
export const PHRASE_ERROR = 'Your secret phrase needs to be 8 to 20 characters long.';
export const TERMS_VERSION = '2026-11-27';

function validatePhrase(phrase) {
  const len = String(phrase ?? '').length;
  if (!phrase || len < MIN_PHRASE_LENGTH || len > MAX_PHRASE_LENGTH) return PHRASE_ERROR;
  return null;
}

// Normalize a name part: trim, collapse inner whitespace, lowercase.
function normPart(s) {
  return String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

// Space-insensitive username key: lowercase, no whitespace at all.
// "Rose Loops", "RoseLoops" and "roseloops" all become "roseloops".
// The stored username keeps its space; only lookups use this key.
function usernameKey(s) {
  return normPart(s).replace(/ /g, '');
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
 * The phrase must be 8-20 characters. Terms acceptance is required:
 * termsAccepted must be true or registration is refused. The hint question
 * is optional and stored as written (it is a reminder prompt, never the
 * phrase itself). SMS opt-in is optional and separate from terms: a phone
 * number is stored only when smsConsent is true; otherwise it is dropped.
 */
export async function registerUser(sql, { firstName, lastName, middleInitial, phrase, hintQuestion, termsAccepted, phoneNumber, smsConsent }) {
  const first = normPart(firstName);
  const last = normPart(lastName);
  if (!first || !last) return { ok: false, error: 'First and last name are required.' };
  const phraseError = validatePhrase(phrase);
  if (phraseError) return { ok: false, error: phraseError };
  if (termsAccepted !== true) {
    return { ok: false, error: 'Please read and accept the Terms of Service to create an account.' };
  }
  const mid = normPart(middleInitial).slice(0, 1) || null;
  const hint = typeof hintQuestion === 'string' && hintQuestion.trim()
    ? hintQuestion.trim()
    : null;
  // A phone number is a communication channel, not identity. It is kept
  // only when the person separately consents to SMS; a number typed
  // without the SMS checkbox is not stored.
  const sms = smsConsent === true;
  const phone = sms && typeof phoneNumber === 'string' && phoneNumber.trim()
    ? phoneNumber.trim()
    : null;
  if (sms && !phone) {
    return { ok: false, error: 'Add a phone number to turn on text messages, or leave the text-message box unchecked.' };
  }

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
    // Space-insensitive collision: "test person" and "testperson" are the
    // same account at login, so they must never both exist.
    const key = usernameKey(username);
    const taken = await sql`SELECT 1 FROM users WHERE REPLACE(LOWER(username), ' ', '') = ${key} LIMIT 1`;
    if (taken.length) continue;
    try {
      const rows = await sql`
        INSERT INTO users (username, display_name, password_hash, middle_initial,
          hint_question, terms_accepted_at, terms_version, phone_number, sms_consent_at,
          sms_terms_accepted_at, sms_terms_version)
        VALUES (${username}, ${displayName(first, last, mid)}, ${hash}, ${mid},
          ${hint}, now(), ${TERMS_VERSION}, ${phone}, ${sms ? new Date() : null},
          now(), ${TERMS_VERSION})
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
 * Hint lookup: returns the hint question for an account, or null when the
 * account has no hint on file. Anti-enumeration: an unknown username gets
 * the exact same response (hintQuestion: null) as an account with no hint,
 * so the answer never confirms whether the account exists.
 */
export async function getHintQuestion(sql, username) {
  const key = usernameKey(username);
  if (!key) return { ok: true, hintQuestion: null };
  const rows = await sql`
    SELECT hint_question FROM users WHERE REPLACE(LOWER(username), ' ', '') = ${key}`;
  if (rows.length !== 1) return { ok: true, hintQuestion: null };
  return { ok: true, hintQuestion: rows[0]?.hint_question ?? null };
}

/**
 * Log in. Input username is matched case-insensitively.
 * Always returns the same generic message on failure, whether the username
 * does not exist, the phrase is wrong, or the account is temporarily locked.
 */
export async function loginUser(sql, { username, phrase }) {
  const key = usernameKey(username);
  const rows = await sql`
    SELECT id, username, display_name, password_hash, status, failed_attempts, locked_until
    FROM users WHERE REPLACE(LOWER(username), ' ', '') = ${key}`;
  // Ambiguous (more than one account strips to the same key) is treated
  // like unknown: generic failure, no account reached by mistake.
  const user = rows.length === 1 ? rows[0] : undefined;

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

/** Change the personal phrase after authentication. Same 8-20 rule. */
export async function changePhrase(sql, { userId, currentPhrase, newPhrase }) {
  const phraseError = validatePhrase(newPhrase);
  if (phraseError) return { ok: false, error: phraseError };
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
    SELECT id, username, display_name, status, created_at, last_login_at,
      sms_terms_accepted_at, sms_terms_version
    FROM users WHERE id = ${userId}`;
  return rows[0] ?? null;
}

/**
 * Does this account still need to see the SMS Terms & Privacy Policy?
 * True when it has never been recorded, or when the terms version moved
 * on since the account last saw them. The page shows the SMS terms once
 * per signed-in account, before chat opens; this is the check.
 */
export function needsSmsTerms(user) {
  return !user?.sms_terms_accepted_at || user.sms_terms_version !== TERMS_VERSION;
}

/**
 * Record that this account has seen the SMS Terms & Privacy Policy
 * (current version). Returns { ok: true } or { ok: false } when the
 * account does not exist.
 */
export async function acceptSmsTerms(sql, userId) {
  const rows = await sql`
    UPDATE users
    SET sms_terms_accepted_at = now(), sms_terms_version = ${TERMS_VERSION}
    WHERE id = ${userId}
    RETURNING id`;
  return { ok: rows.length > 0 };
}
