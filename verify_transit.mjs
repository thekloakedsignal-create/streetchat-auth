// Verify transit round: counts, per-category, search tests, phone-number spot-checks.
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const sql = neon(env.DATABASE_URL);
const q = process.argv[2] || 'how do I get a bus to the shelter in Santa Ana';
const q2 = process.argv[3] || 'how do I book Medi-Cal transportation Orange County';

const totals = await sql`SELECT COUNT(*) AS docs FROM documents`;
const chunks = await sql`SELECT COUNT(*) AS c, COUNT(embedding) AS e FROM chunks`;
console.log(`documents=${totals[0].docs} chunks=${chunks[0].c} embedded=${chunks[0].e}`);
const cats = await sql`SELECT category, COUNT(*) AS c FROM documents GROUP BY category ORDER BY c DESC`;
for (const r of cats) console.log(`category ${r.category}: ${r.c} docs`);
const transitChunks = await sql`SELECT COUNT(*) AS c FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.category='transit'`;
console.log(`transit chunks=${transitChunks[0].c}`);
const transitDocs = await sql`SELECT title FROM documents WHERE category='transit' ORDER BY title`;
for (const r of transitDocs) console.log(`  transit doc: ${r.title.slice(0,120)}`);

// embedding helper via gateway
const base = env.NEON_AI_GATEWAY_BASE_URL;
const tok = env.NEON_AI_GATEWAY_TOKEN;
async function embed(text) {
  const r = await fetch(`${base}/v1/embeddings`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${tok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'qwen3-embedding-0-6b', input: text, dimensions: 1024 }),
  });
  if (!r.ok) throw new Error(`gateway ${r.status}`);
  const j = await r.json();
  return j.data[0].embedding;
}
for (const query of [q, q2]) {
  const emb = await embed(query);
  const hits = await sql`SELECT d.title, d.category, c.text, c.embedding <=> ${JSON.stringify(emb)}::vector AS sim FROM chunks c JOIN documents d ON d.id=c.document_id ORDER BY sim ASC LIMIT 5`;
  console.log(`\nQUERY: ${query}`);
  for (const h of hits) console.log(`  sim ${Number(h.sim).toFixed(3)} [${h.category}] ${h.title.slice(0,100)} :: ${h.text.slice(0,120).replace(/\s+/g,' ')}`);
}

// phone-number spot-checks: count chunks containing each number (digits only, tolerant of punctuation)
const phones = [
  ['714-636-7433 OCTA bus info (636-RIDE)', '7146367433'],
  ['833-648-7528 CalOptima Medi-Cal rides (Modivcare)', '8336487528'],
  ['866-612-1256 CalOptima OneCare rides', '8666121256'],
  ['877-628-2232 OC ACCESS reservations', '8776282232'],
  ['714-560-5956 OC ACCESS eligibility', '7145605956'],
  ['877-628-3539 OC Flex booking', '8776283539'],
  ['949-855-9766 Age Well senior transport', '9498559766'],
  ['2-1-1 (211OC)', '211'],
  ['628246 Text4Next short code', '628246'],
  ['855-625-4657 OC Links', '8556254657'],
];
console.log('\nPHONE SPOT-CHECKS (chunks containing the number):');
for (const [label, digits] of phones) {
  const rows = await sql`SELECT COUNT(*) AS c FROM chunks WHERE regexp_replace(text, '[^0-9]', '', 'g') LIKE ${'%' + digits + '%'}`;
  console.log(`  ${label}: ${rows[0].c} chunks`);
}
console.log('\nVERIFY DONE');
