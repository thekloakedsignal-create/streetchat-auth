import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const sql = neon(env.DATABASE_URL);
const urls = process.argv.slice(2);
for (const u of urls) {
  const docs = await sql.query('SELECT id, title FROM documents WHERE source_url=$1', [u]);
  console.log(u, 'docs found:', docs.length);
  for (const d of docs) {
    const del = await sql.query('DELETE FROM chunks WHERE document_id=$1', [d.id]);
    console.log('  deleted chunks for doc', d.id, ':', del.length);
    await sql.query('DELETE FROM documents WHERE id=$1', [d.id]);
  }
  const left = await sql.query('SELECT count(*) AS c FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.source_url=$1', [u]);
  const leftDoc = await sql.query('SELECT count(*) AS c FROM documents WHERE source_url=$1', [u]);
  console.log('  remaining chunks:', left[0].c, 'remaining docs:', leftDoc[0].c);
}
