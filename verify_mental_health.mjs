// Verify mental-health round: counts, per-category, search tests, phone-number spot-checks.
// Framing (Rose, firsthand — she worked at CityNet and took many clients into BeWell herself):
// BeWell will take intoxicated people overnight and try to get them into treatment before
// release. Official pages describe the sobering center differently over time — the RAG must
// carry both the official wording and the current status.
import { neon } from '@neondatabase/serverless';
import fs from 'node:fs';
const env = {};
for (const line of fs.readFileSync('.env.local','utf8').split('\n')) {
  const i = line.indexOf('=');
  if (i > 0 && !line.startsWith('#')) env[line.slice(0,i)] = line.slice(i+1).replace(/^"|"$/g,'');
}
const sql = neon(env.DATABASE_URL);

const totals = await sql`SELECT COUNT(*) AS docs FROM documents`;
const chunks = await sql`SELECT COUNT(*) AS c, COUNT(embedding) AS e FROM chunks`;
console.log(`documents=${totals[0].docs} chunks=${chunks[0].c} embedded=${chunks[0].e}`);
const cats = await sql`SELECT category, COUNT(*) AS docs, (SELECT COUNT(*) FROM chunks c WHERE c.document_id IN (SELECT id FROM documents d2 WHERE d2.category = documents.category)) AS chunks FROM documents GROUP BY category ORDER BY chunks DESC`;
for (const r of cats) console.log(`category ${r.category}: ${r.docs} docs, ${r.chunks} chunks`);
const mhDocs = await sql`SELECT title FROM documents WHERE category='mental-health' ORDER BY title`;
console.log(`\nmental-health docs (${mhDocs.length}):`);
for (const r of mhDocs) console.log(`  - ${r.title.slice(0,130)}`);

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
const queries = [
  'where do I get mental health help in Orange County',
  'BeWell sobering center intoxicated overnight',
  'I am in a mental health crisis who do I call Orange County',
  '5150 involuntary hold what are my rights California',
  'youth mental health help Orange County teenager crisis',
  'peer support groups mental health Orange County NAMI',
];
for (const query of queries) {
  const emb = await embed(query);
  const hits = await sql`SELECT d.title, d.category, c.text, c.embedding <=> ${JSON.stringify(emb)}::vector AS sim FROM chunks c JOIN documents d ON d.id=c.document_id ORDER BY sim ASC LIMIT 3`;
  console.log(`\nQUERY: ${query}`);
  for (const h of hits) console.log(`  sim ${Number(h.sim).toFixed(3)} [${h.category}] ${h.title.slice(0,90)} :: ${h.text.slice(0,140).replace(/\s+/g,' ')}`);
}

// phone-number spot-checks: count chunks containing each number (digits only)
const phones = [
  ['855-625-4657 OC Links (24/7)', '8556254657'],
  ['988 Suicide & Crisis Lifeline', '988'],
  ['714-991-6412 NAMI OC WarmLine', '7149916412'],
  ['877-910-9276 NAMI WarmLine toll-free', '8779109276'],
  ['714-834-6900 County Crisis Stabilization Unit', '7148346900'],
  ['949-942-2734 College Hospital CSU', '9499422734'],
  ['714-410-3500 Exodus CSU / Be Well Orange CSU', '7144103500'],
  ['1-855-877-3885 CalOptima Behavioral Health Line', '8558773885'],
  ['1-800-723-8641 DMC-ODS Member Access Line', '8007238641'],
  ['1-888-587-8088 CalOptima Customer Service', '8885878088'],
  ['1-844-585-9210 TeleMed2U', '8445859210'],
  ['714-989-8311 Didi Hirsch Orange County', '7149898311'],
  ['800-852-8336 Teen Line', '8008528336'],
  ['741741 Crisis Text Line (text HOME)', '741741'],
  ['714-509-8481 CHOC Mental Health Crisis Clinic', '7145098481'],
  ['714-953-4455 Child Guidance Center intake', '7149534455'],
  ['714-544-8488 NAMI OC office', '7145448488'],
  ['714-953-9373 Phoenix House Santa Ana (interim sobering)', '7149539373'],
  ['714-752-0854 Phoenix House after hours', '7147520854'],
  ['949-749-2500 Be Well OC Mobile Response Team', '9497492500'],
  ['1-800-773-8001 College Hospital Crisis Response Team', '8007738001'],
];
console.log('\nPHONE SPOT-CHECKS (chunks containing the number):');
for (const [label, digits] of phones) {
  const rows = await sql`SELECT COUNT(*) AS c FROM chunks WHERE regexp_replace(text, '[^0-9]', '', 'g') LIKE ${'%' + digits + '%'}`;
  console.log(`  ${label}: ${rows[0].c} chunks`);
}

// BeWell sobering-center status spot-checks
const phrases = [
  ['Sobering Center was closed by HCA in 2024, remains closed (Mar 2026)', 'remains closed to date'],
  ['Sobering Center temporarily closed / interim Phoenix House', 'temporarily closed'],
  ['Sobering Center voluntary short-stay intoxicated 18+', 'Voluntary short-stay'],
  ['sobering center lets intoxicated people recover safely, up to 24 hours', 'up to 24 hours'],
  ['Be Well care coordinators connected sobering patients to resources', 'connect 539'],
  ['BeWell will take intoxicated people overnight', 'overnight'],
];
console.log('\nBEWELL SOBERING SPOT-CHECKS (chunks containing the phrase):');
for (const [label, phrase] of phrases) {
  const rows = await sql`SELECT COUNT(*) AS c FROM chunks WHERE text ILIKE ${'%' + phrase + '%'}`;
  console.log(`  ${label}: ${rows[0].c} chunks`);
}
console.log('\nVERIFY DONE');
