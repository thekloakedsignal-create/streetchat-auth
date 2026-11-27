// peer_advice.mjs — Peer advice submissions (Rose 2026-11-27).
//
// A tab in the menu called "Peer advice", three free-text options, no preset
// themes, no score cards. People speak in their own words. Anonymous: no
// user_id, no phone, no name is ever stored, whether the person is logged
// in or not. Every submission sits as 'pending' until a human (Rose)
// approves it; reject = deleted, not stored. This is what enforces "no
// profanity or hate speech" and "no naming specific people" — a human reads
// it first. Surfacing (how approved reviews reach other users) is NOT
// built here — free text has no theme to count, so that needs Rose's call.
import { neon } from '@neondatabase/serverless';

export const PEER_ADVICE_KINDS = ['feedback', 'resource', 'review'];
export const MAX_PEER_ADVICE_CHARS = 5000;

/**
 * Store one anonymous submission. Returns { id }.
 * @throws Error('invalid kind') | Error('empty text') | Error('text too long')
 */
export async function submitPeerAdvice(sql, { kind, text }) {
  if (!PEER_ADVICE_KINDS.includes(kind)) throw new Error('invalid kind');
  const clean = String(text ?? '').trim();
  if (!clean) throw new Error('empty text');
  if (clean.length > MAX_PEER_ADVICE_CHARS) throw new Error('text too long');
  const rows = await sql`
    INSERT INTO peer_advice (kind, text, status)
    VALUES (${kind}, ${clean}, 'pending')
    RETURNING id`;
  return { id: rows[0].id };
}

/** Pending submissions, oldest first (moderation queue). */
export async function listPendingPeerAdvice(sql) {
  const rows = await sql`
    SELECT id, kind, text, created_at
    FROM peer_advice
    WHERE status = 'pending'
    ORDER BY created_at ASC`;
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    text: r.text,
    createdAt: r.created_at,
  }));
}

/**
 * Moderate one submission. 'approve' marks it approved; 'reject' deletes
 * the row entirely (reject = deleted, not stored).
 * Returns { ok: true, action }.
 */
export async function reviewPeerAdvice(sql, { id, action }) {
  if (action !== 'approve' && action !== 'reject') throw new Error('invalid action');
  if (!id || typeof id !== 'string') throw new Error('missing id');
  if (action === 'approve') {
    await sql`UPDATE peer_advice SET status = 'approved' WHERE id = ${id}`;
  } else {
    await sql`DELETE FROM peer_advice WHERE id = ${id}`;
  }
  return { ok: true, action };
}
