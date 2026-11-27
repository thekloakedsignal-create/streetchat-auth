import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const sql = neon(env.DATABASE_URL);
for (const id of process.argv.slice(2).map(Number)) {
  const docs = await sql.query('SELECT id, title, source_url FROM documents WHERE id=$1', [id]);
  console.log('deleting doc', id, docs[0]?.title);
  await sql.query('DELETE FROM chunks WHERE document_id=$1', [id]);
  await sql.query('DELETE FROM documents WHERE id=$1', [id]);
  console.log('  done');
}
