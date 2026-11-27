import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const sql = neon(env.DATABASE_URL);
console.log('usvets chunks:', await sql`SELECT count(*) FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.source_url='https://USVets.org/locations/los-angeles/'`);
console.log('private_pay chunks:', await sql`SELECT count(*) FROM chunks WHERE metadata->>'private_pay'='true'`);
console.log('kinship chunks:', await sql`SELECT count(*) FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.source_url LIKE '%projectkinship.org%'`);
console.log('orangewood chunks:', await sql`SELECT count(*) FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.source_url LIKE '%orangewoodfoundation.org%'`);
console.log('sud coc chunks:', await sql`SELECT count(*) FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.title ILIKE '%SUD Continuum%'`);
