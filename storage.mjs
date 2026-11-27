// StreetChat user folders — one private folder per user in the `uploads` bucket.
// Layout: users/<user-id>/documents/<uuid>-<safe-filename>
//         users/<user-id>/images/<uuid>-<safe-filename>
// The bucket is private; only the server (with the S3 credentials) touches it.
// Ownership is enforced in code on every operation: the storage key must start
// with the caller's own prefix, and metadata rows are always looked up by
// (file id AND user_id), so a user can never read, list, or delete another
// user's files — even if they guess a file id or key.
// Personal files are kept out of the public services RAG entirely.
import crypto from 'node:crypto';

export const USER_FILES_BUCKET = 'uploads';

export function userPrefix(userId) {
  return `users/${userId}/`;
}

function kindDir(kind) {
  if (kind === 'image') return 'images';
  if (kind === 'video') return 'videos';
  return 'documents';
}

// Strip directories and unsafe characters from a filename. Rejects anything
// that could escape the user's folder (.., /, \, empty names).
export function sanitizeFilename(name) {
  const base = String(name ?? '').split(/[\\/]/).pop().trim();
  const safe = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 120);
  if (!safe || safe === '.' || safe === '..') throw new Error('Invalid filename.');
  return safe;
}

function assertKind(kind) {
  // 'video' joined 2026-11-27 so a completed OpenRouter video can be saved
  // into the user's private files like an image (user_files kind check was
  // extended alongside; see apply_media_provider.mjs).
  if (kind !== 'document' && kind !== 'image' && kind !== 'video') throw new Error('kind must be "document", "image", or "video".');
  return kind;
}

export async function putUserFile(s3, sql, { userId, kind, filename, mimeType, body }) {
  assertKind(kind);
  if (!userId) throw new Error('userId is required.');
  const safeName = sanitizeFilename(filename);
  const key = `${userPrefix(userId)}${kindDir(kind)}/${crypto.randomUUID()}-${safeName}`;
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  await s3.putObject(USER_FILES_BUCKET, key, buf, mimeType || 'application/octet-stream');
  try {
    const rows = await sql`
      INSERT INTO user_files (user_id, bucket, storage_key, filename, kind, mime_type, size_bytes)
      VALUES (${userId}, ${USER_FILES_BUCKET}, ${key}, ${safeName}, ${kind}, ${mimeType || null}, ${buf.length})
      RETURNING id, user_id, storage_key, filename, kind, mime_type, size_bytes, created_at`;
    return rows[0];
  } catch (e) {
    // Metadata write failed: remove the orphan object rather than leaving
    // a file with no owner record.
    try { await s3.deleteObject(USER_FILES_BUCKET, key); } catch { /* best effort */ }
    throw e;
  }
}

export async function listUserFiles(sql, { userId, kind }) {
  if (!userId) throw new Error('userId is required.');
  if (kind) {
    assertKind(kind);
    return sql`
      SELECT id, filename, kind, mime_type, size_bytes, created_at
      FROM user_files WHERE user_id = ${userId} AND kind = ${kind}
      ORDER BY created_at DESC`;
  }
  return sql`
    SELECT id, filename, kind, mime_type, size_bytes, created_at
    FROM user_files WHERE user_id = ${userId}
    ORDER BY created_at DESC`;
}

export async function getUserFile(s3, sql, { userId, fileId }) {
  if (!userId || !fileId) throw new Error('userId and fileId are required.');
  const rows = await sql`
    SELECT id, storage_key, filename, kind, mime_type, size_bytes
    FROM user_files WHERE id = ${fileId} AND user_id = ${userId}`;
  if (!rows[0]) return null; // Unknown id OR another user's file: same answer.
  const body = await s3.getObject(USER_FILES_BUCKET, rows[0].storage_key);
  if (body === null) return null;
  return { ...rows[0], body };
}

export async function deleteUserFile(s3, sql, { userId, fileId }) {
  if (!userId || !fileId) throw new Error('userId and fileId are required.');
  const rows = await sql`
    SELECT id, storage_key FROM user_files
    WHERE id = ${fileId} AND user_id = ${userId}`;
  if (!rows[0]) return false;
  await s3.deleteObject(USER_FILES_BUCKET, rows[0].storage_key);
  await sql`DELETE FROM user_files WHERE id = ${fileId} AND user_id = ${userId}`;
  return true;
}
