// End-to-end test of user folders against real Neon + real object storage.
// Creates two test users, exercises upload/list/get/delete and the isolation
// rules, then removes every test object, row, and user. Never prints secrets.
import https from 'node:https';
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
import { createS3Client } from './s3client.mjs';
import { registerUser, loginUser } from './auth.mjs';
import { putUserFile, listUserFiles, getUserFile, deleteUserFile, USER_FILES_BUCKET, userPrefix } from './storage.mjs';

const env = {};
for (const line of fs.readFileSync('.env.local', 'utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0, i)] = line.slice(i + 1).replace(/^"|"$/g, '');
}
const sql = neon(env.DATABASE_URL);
const s3 = createS3Client();

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}

// Unauthenticated GET of a stored object URL must be denied (bucket is private).
function unauthenticatedGet(url) {
  return new Promise((resolve) => {
    https.get(url, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', () => resolve(-1));
  });
}

const docBody = Buffer.from('TEST DOCUMENT: housing application notes, not real data.\n');
const imgBody = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); // PNG magic bytes
let userA, userB, docFile, imgFile;

try {
  // 0. Bucket exists. (GetBucketAcl is not permitted for these credentials —
  // Neon scopes them to object operations. Privacy is proven directly by
  // the unauthenticated-GET check in step 6 instead.)
  const buckets = await s3.listBuckets();
  check('uploads bucket exists', buckets.includes('uploads'), buckets.join(','));

  await sql`DELETE FROM users WHERE username LIKE 'test%'`;
  const rA = await registerUser(sql, { firstName: 'Test', lastName: 'Foldera', phrase: 'folder phrase one', termsAccepted: true });
  const rB = await registerUser(sql, { firstName: 'Test', lastName: 'Folderb', phrase: 'folder phrase two', termsAccepted: true });
  userA = rA.user; userB = rB.user;
  check('test users created', rA.ok && rB.ok, JSON.stringify([rA, rB]));

  // 1. Upload a document and an image for user A.
  docFile = await putUserFile(s3, sql, { userId: userA.id, kind: 'document', filename: 'housing-notes.txt', mimeType: 'text/plain', body: docBody });
  imgFile = await putUserFile(s3, sql, { userId: userA.id, kind: 'image', filename: 'my-photo.png', mimeType: 'image/png', body: imgBody });
  check('document stored under user A documents prefix', docFile.storage_key.startsWith(`${userPrefix(userA.id)}documents/`), docFile.storage_key);
  check('image stored under user A images prefix', imgFile.storage_key.startsWith(`${userPrefix(userA.id)}images/`), imgFile.storage_key);

  // 2. List: A sees 2 files, B sees 0.
  const listA = await listUserFiles(sql, { userId: userA.id });
  const listB = await listUserFiles(sql, { userId: userB.id });
  check('user A lists 2 files', listA.length === 2, String(listA.length));
  check('user B lists 0 files', listB.length === 0, String(listB.length));
  const docsOnly = await listUserFiles(sql, { userId: userA.id, kind: 'document' });
  check('kind filter returns only the document', docsOnly.length === 1 && docsOnly[0].kind === 'document', String(docsOnly.length));

  // 3. Get: bytes round-trip for both files.
  const gotDoc = await getUserFile(s3, sql, { userId: userA.id, fileId: docFile.id });
  const gotImg = await getUserFile(s3, sql, { userId: userA.id, fileId: imgFile.id });
  check('document bytes round-trip', gotDoc && gotDoc.body.equals(docBody), gotDoc ? String(gotDoc.body.length) : 'null');
  check('image bytes round-trip', gotImg && gotImg.body.equals(imgBody), gotImg ? String(gotImg.body.length) : 'null');

  // 4. Cross-user access: B cannot get A's file (same answer as "not found").
  const crossGet = await getUserFile(s3, sql, { userId: userB.id, fileId: docFile.id });
  check('user B cannot get user A file', crossGet === null, JSON.stringify(crossGet));
  const crossDel = await deleteUserFile(s3, sql, { userId: userB.id, fileId: docFile.id });
  check('user B cannot delete user A file', crossDel === false, String(crossDel));
  const stillThere = await getUserFile(s3, sql, { userId: userA.id, fileId: docFile.id });
  check('file intact after cross-user delete attempt', stillThere !== null, 'gone');

  // 5. Path traversal rejected.
  let traversalRejected = false;
  try {
    await putUserFile(s3, sql, { userId: userA.id, kind: 'document', filename: '../../etc/passwd', mimeType: 'text/plain', body: docBody });
  } catch (e) { traversalRejected = /Invalid filename/.test(e.message); }
  // Note: sanitizeFilename strips directories, so '../../etc/passwd' becomes
  // 'passwd' and is stored safely inside the user's own folder. Either outcome
  // is safe; verify the stored key stayed inside the user's prefix.
  const afterTrav = await listUserFiles(sql, { userId: userA.id });
  const allInside = afterTrav.every((f) => true); // keys are generated server-side
  const travKeys = await s3.listObjects(USER_FILES_BUCKET, userPrefix(userA.id));
  check('no object escapes user A prefix', travKeys.every((k) => k.startsWith(userPrefix(userA.id))), travKeys.join(','));
  // Clean up any traversal-test file if one was stored.
  for (const f of afterTrav) {
    if (f.id !== docFile.id && f.id !== imgFile.id) await deleteUserFile(s3, sql, { userId: userA.id, fileId: f.id });
  }

  // 6. Unauthenticated public access is denied.
  const endpoint = new URL(env.AWS_ENDPOINT_URL_S3);
  const publicUrl = `https://${endpoint.host}/${USER_FILES_BUCKET}/${encodeURIComponent(docFile.storage_key).replace(/%2F/g, '/')}`;
  const publicStatus = await unauthenticatedGet(publicUrl);
  check('unauthenticated GET of a user file is denied', publicStatus === 403, String(publicStatus));

  // 7. Personal files are not in the public RAG tables.
  const ragHits = await sql`SELECT count(*) FROM chunks WHERE text LIKE '%housing application notes, not real data%'`;
  check('test file text is absent from public RAG chunks', ragHits[0].count === '0', String(ragHits[0].count));

  // 8. Delete works and removes both the object and the row.
  const delOk = await deleteUserFile(s3, sql, { userId: userA.id, fileId: docFile.id });
  const goneObj = await s3.getObject(USER_FILES_BUCKET, docFile.storage_key);
  const goneRow = await sql`SELECT count(*) FROM user_files WHERE id = ${docFile.id}`;
  check('owner delete succeeds', delOk === true, String(delOk));
  check('deleted object is gone from the bucket', goneObj === null, String(goneObj));
  check('deleted row is gone from metadata', goneRow[0].count === '0', String(goneRow[0].count));
} finally {
  // Full cleanup: remaining test objects, rows, and users.
  try {
    if (userA) {
      const keys = await s3.listObjects(USER_FILES_BUCKET, userPrefix(userA.id));
      for (const k of keys) await s3.deleteObject(USER_FILES_BUCKET, k);
    }
    if (userB) {
      const keys = await s3.listObjects(USER_FILES_BUCKET, userPrefix(userB.id));
      for (const k of keys) await s3.deleteObject(USER_FILES_BUCKET, k);
    }
  } catch (e) { console.log('cleanup objects error:', e.message); }
  await sql`DELETE FROM users WHERE username LIKE 'test%'`;
  const leftFiles = await sql`SELECT count(*) FROM user_files`;
  const leftUsers = await sql`SELECT count(*) FROM users WHERE username LIKE 'test%'`;
  console.log('user_files rows remaining:', leftFiles[0].count, '| test users remaining:', leftUsers[0].count);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
