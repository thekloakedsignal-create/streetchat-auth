// Verify pets round: counts, per-category, search tests, phone-number spot-checks.
// Covers shelter pet policies (incl. ESA-paper shelters), low-cost vet care,
// pet food pantries, temporary boarding/foster, and service-animal / ESA rights + docs.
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
const petsDocs = await sql`SELECT title FROM documents WHERE category='pets' ORDER BY title`;
console.log(`\npets docs (${petsDocs.length}):`);
for (const r of petsDocs) console.log(`  - ${r.title.slice(0,130)}`);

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
  'which shelters in Orange County allow pets',
  'where can I board my dog for free while I go into a shelter in Orange County',
  'low cost vet care for my pet in Orange County',
  'where can I get free pet food in Orange County',
  'what papers do I need for an emotional support animal in housing',
  'service animal vs emotional support animal rights California housing',
  'how do I license my dog in Orange County',
  'free spay neuter for my pet Orange County',
];
for (const query of queries) {
  const emb = await embed(query);
  const hits = await sql`SELECT d.title, d.category, c.text, c.embedding <=> ${JSON.stringify(emb)}::vector AS sim FROM chunks c JOIN documents d ON d.id=c.document_id ORDER BY sim ASC LIMIT 3`;
  console.log(`\nQUERY: ${query}`);
  for (const h of hits) console.log(`  sim ${Number(h.sim).toFixed(3)} [${h.category}] ${h.title.slice(0,90)} :: ${h.text.slice(0,160).replace(/\s+/g,' ')}`);
}

// phone-number spot-checks: count chunks containing each number (digits only)
const phones = [
  ['657-999-2430 Salvation Army Anaheim Emergency Shelter', '6579992430'],
  ['714-451-6198 The Link / OC homeless outreach line', '7144516198'],
  ['714-993-9193 HEART (Safe Haven + mobile clinics)', '7149939193'],
  ['714-935-6848 OC Animal Care', '7149356848'],
  ['714-964-4445 OC Animal Allies', '7149644445'],
  ['714-893-4393 Animal Assistance League of OC', '7148934393'],
  ['657-314-8758 Furever Family OC', '6573148758'],
  ['714-638-8111 Golden State Humane Society Garden Grove', '7146388111'],
  ['714-348-3292 RSM Food Pantry pet food', '7143483292'],
  ['949-589-7767 SFS Community Food Bank', '9495897767'],
  ['800-799-7233 National Domestic Violence Hotline', '8007997233'],
];
console.log('\nPHONE SPOT-CHECKS (chunks containing the number):');
for (const [label, digits] of phones) {
  const rows = await sql`SELECT COUNT(*) AS c FROM chunks WHERE regexp_replace(text, '[^0-9]', '', 'g') LIKE ${'%' + digits + '%'}`;
  console.log(`  ${label}: ${rows[0].c} chunks`);
}
// key-fact spot-checks: phrases that must be in the loaded text
const facts = [
  ['Salvation Army accommodates up to 30 pets', 'up to 30 pets'],
  ['The Link one pet per person', 'one pet per person'],
  ['Costa Mesa Bridge Shelter 10% pet occupancy standard', '10% of the client occupancy'],
  ['HEART Safe Haven free boarding while owner in treatment', 'Safe Haven'],
  ['HEART ESA certification help', 'Emotional Support Animal'],
  ['RedRover 45 days boarding', '45 days'],
  ['CRD: ESA no registration required', 'registered or certified'],
  ['CRD: landlord may ask for documentation if need not obvious', 'not obvious'],
  ['CA ESA letter: 30-day client-provider relationship', '30 days'],
  ['HUD: internet certificates not sufficient alone', 'not, by itself, sufficient'],
  ['Service animal: only two questions', 'What work or task'],
  ['OC dogs over 4 months must be licensed', 'four (4) months'],
  ['OC Animal Care Take Me Home Program', 'Take Me Home'],
  ['No Empty Bowls one week bag for homeless owners', "one week"],
  ['AALOC free spay/neuter vouchers monthly', 'free spay'],
];
console.log('\nKEY-FACT SPOT-CHECKS (chunks containing the phrase):');
for (const [label, phrase] of facts) {
  const rows = await sql`SELECT COUNT(*) AS c FROM chunks WHERE text ILIKE ${'%' + phrase + '%'}`;
  console.log(`  ${label}: ${rows[0].c} chunks`);
}
console.log('\nVERIFY DONE');
