// StreetChat server-managed sessions — auth piece 2.
// One table for web and SMS. The raw token is never stored: only its
// SHA-256 hash. Both channels expire after 30 minutes of inactivity,
// enforced here against last_seen_at in the database, so closing the
// browser cannot keep a session alive. SMS also has an 8 h absolute max;
// web sessions have a 30-day absolute cap. All functions take the
// Neon serverless `sql` client, matching auth.mjs.
import crypto from 'node:crypto';

export const SMS_TTL_SECONDS = 8 * 60 * 60; // 8 hours absolute max
export const INACTIVITY_SECONDS = 30 * 60; // 30 minutes of inactivity, web and SMS
export const WEB_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function publicSession(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    channel: row.channel,
    channelKey: row.channel_key,
    expiresAt: row.expires_at,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
  };
}

// Delete stale sessions. A session is stale when it passed its absolute
// expiry, or when it has been idle longer than INACTIVITY_SECONDS, on
// either channel. Only the session row (the login ticket) is deleted;
// no user content is touched. The comparison runs in the database so
// both timestamps come from the same clock (no VM/DB clock-skew surprises).
async function deleteStaleByTokenHash(sql, tokenHash) {
  await sql`
    DELETE FROM sessions WHERE token_hash = ${tokenHash}
      AND (expires_at <= now()
        OR last_seen_at < now() - (${INACTIVITY_SECONDS} || ' seconds')::interval)`;
}

async function deleteStaleByChannelKey(sql, channel, channelKey) {
  await sql`
    DELETE FROM sessions WHERE channel = ${channel} AND channel_key = ${channelKey}
      AND (expires_at <= now()
        OR last_seen_at < now() - (${INACTIVITY_SECONDS} || ' seconds')::interval)`;
}

/**
 * Create a session. Returns { token, session }.
 * The caller must deliver the raw token safely (httpOnly cookie for web;
 * server memory only for SMS) and must never log it.
 * ttlSeconds defaults: 8h for sms, 30 days for web.
 */
export async function createSession(sql, { userId, channel, channelKey = null, ttlSeconds = null }) {
  if (channel !== 'web' && channel !== 'sms') throw new Error('channel must be web or sms');
  const ttl = ttlSeconds ?? (channel === 'sms' ? SMS_TTL_SECONDS : WEB_TTL_SECONDS);
  const token = crypto.randomBytes(32).toString('base64url');
  const rows = await sql`
    INSERT INTO sessions (user_id, channel, channel_key, token_hash,
      expires_at, last_seen_at)
    VALUES (${userId}, ${channel}, ${channelKey}, ${hashToken(token)},
      now() + (${ttl} || ' seconds')::interval, now())
    RETURNING id, user_id, channel, channel_key, expires_at, last_seen_at, created_at`;
  return { token, session: publicSession(rows[0]) };
}

/**
 * Validate a raw token: hash lookup, expiry, inactivity. On success the
 * session's last_seen_at is touched. Returns { ok: true, session } or
 * { ok: false, reason }.
 */
export async function validateSession(sql, token) {
  if (!token) return { ok: false, reason: 'missing' };
  const hash = hashToken(token);
  await deleteStaleByTokenHash(sql, hash);
  const rows = await sql`
    SELECT id, user_id, channel, channel_key, expires_at, last_seen_at, created_at
    FROM sessions WHERE token_hash = ${hash}`;
  const row = rows[0];
  if (!row) return { ok: false, reason: 'unknown-or-expired' };
  const touched = await sql`
    UPDATE sessions SET last_seen_at = now() WHERE id = ${row.id}
    RETURNING id, user_id, channel, channel_key, expires_at, last_seen_at, created_at`;
  return { ok: true, session: publicSession(touched[0]) };
}

/**
 * Find the live session for a channel key (used for SMS: the sender's phone
 * number). Returns { ok: true, session } or { ok: false, reason }.
 * Stale sessions are deleted as a side effect.
 */
export async function findSessionByChannelKey(sql, channel, channelKey) {
  await deleteStaleByChannelKey(sql, channel, channelKey);
  const rows = await sql`
    SELECT id, user_id, channel, channel_key, expires_at, last_seen_at, created_at
    FROM sessions
    WHERE channel = ${channel} AND channel_key = ${channelKey}
    ORDER BY last_seen_at DESC LIMIT 1`;
  const row = rows[0];
  if (!row) return { ok: false, reason: 'none' };
  const touched = await sql`
    UPDATE sessions SET last_seen_at = now() WHERE id = ${row.id}
    RETURNING id, user_id, channel, channel_key, expires_at, last_seen_at, created_at`;
  return { ok: true, session: publicSession(touched[0]) };
}

/** Revoke one session by raw token. Returns true if a row was deleted. */
export async function revokeSession(sql, token) {
  if (!token) return false;
  const rows = await sql`DELETE FROM sessions WHERE token_hash = ${hashToken(token)} RETURNING id`;
  return rows.length > 0;
}

/** Revoke one session by id. Returns true if a row was deleted. */
export async function revokeSessionById(sql, sessionId) {
  const rows = await sql`DELETE FROM sessions WHERE id = ${sessionId} RETURNING id`;
  return rows.length > 0;
}

/** Revoke all sessions for a user (optionally only one channel). */
export async function revokeAllForUser(sql, userId, channel = null) {
  const rows = channel
    ? await sql`DELETE FROM sessions WHERE user_id = ${userId} AND channel = ${channel} RETURNING id`
    : await sql`DELETE FROM sessions WHERE user_id = ${userId} RETURNING id`;
  return rows.length;
}

/** List a user's live sessions (no token material). Expired rows are pruned. */
export async function listSessionsForUser(sql, userId) {
  await sql`DELETE FROM sessions WHERE user_id = ${userId} AND expires_at <= now()`;
  const rows = await sql`
    SELECT id, user_id, channel, channel_key, expires_at, last_seen_at, created_at
    FROM sessions WHERE user_id = ${userId} ORDER BY last_seen_at DESC`;
  return rows.map(publicSession);
}

/**
 * Webhook idempotency: record a processed idempotencyKey.
 * Returns true the first time a key is seen, false if it was already stored.
 */
export async function markWebhookSeen(sql, idempotencyKey, event) {
  try {
    await sql`
      INSERT INTO webhook_deliveries (idempotency_key, event) VALUES (${idempotencyKey}, ${event})`;
    return true;
  } catch (e) {
    if (e?.code === '23505') return false; // unique violation: duplicate delivery
    throw e;
  }
}

/** Prune webhook delivery records older than `olderThanDays` (default 30). */
export async function pruneWebhookDeliveries(sql, olderThanDays = 30) {
  const rows = await sql`
    DELETE FROM webhook_deliveries
    WHERE received_at < now() - (${olderThanDays} || ' days')::interval
    RETURNING idempotency_key`;
  return rows.length;
}
