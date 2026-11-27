import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const sql = neon(process.env.NEON_DATABASE_URL);
const text = fs.readFileSync('schema.sql','utf8');
const start = text.indexOf('CREATE OR REPLACE FUNCTION search_chunks');
const fn = text.slice(start).replace(/:EMBED_DIM/g,'1024');
console.log(await sql.query(fn, []));
console.log('FN OK');
