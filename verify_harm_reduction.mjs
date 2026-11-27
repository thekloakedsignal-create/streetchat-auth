// Verify harm-reduction round: counts, per-category, search tests, phone-number spot-checks.
// Covers Narcan/naloxone access + how to use it, Good Samaritan law, syringe access
// (incl. the fact that no authorized SEP currently operates in OC), fentanyl test
// strips, safer injection / xylazine wound care, MAT, HIV/Hep C testing, crisis lines.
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
const hrDocs = await sql`SELECT title FROM documents WHERE category='harm-reduction' ORDER BY title`;
console.log(`\nharm-reduction docs (${hrDocs.length}):`);
for (const r of hrDocs) console.log(`  - ${r.title.slice(0,130)}`);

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
  'where can I get free Narcan in Orange County',
  'how do I use Narcan',
  'where can I get clean needles in Orange County',
  'what is the Good Samaritan law if I call 911 for an overdose in California',
  'where can I get fentanyl test strips in Orange County',
  'how do I treat a xylazine wound',
  'where can I get buprenorphine or methadone in Orange County',
  'free HIV testing Orange County 17th Street',
  'I am using alone who can I call to stay safe',
  'is there a supervised injection site in California',
];
for (const query of queries) {
  const emb = await embed(query);
  const hits = await sql`SELECT d.title, d.category, c.text, c.embedding <=> ${JSON.stringify(emb)}::vector AS sim FROM chunks c JOIN documents d ON d.id=c.document_id ORDER BY sim ASC LIMIT 3`;
  console.log(`\nQUERY: ${query}`);
  for (const h of hits) console.log(`  sim ${Number(h.sim).toFixed(3)} [${h.category}] ${h.title.slice(0,90)} :: ${h.text.slice(0,160).replace(/\s+/g,' ')}`);
}

// phone-number spot-checks: count chunks containing each number (digits only)
const phones = [
  ['855-625-4657 OC Links', '8556254657'],
  ['800-484-3731 Never Use Alone (English)', '8004843731'],
  ['800-972-0590 SafeSpot', '8009720590'],
  ['800-723-8641 Medi-Cal Member Access Line', '8007238641'],
  ['714-834-8787 17th Street Testing and Treatment', '7148348787'],
  ['714-723-4197 Recovery Road Anaheim', '7147234197'],
  ['949-612-5514 Solace Foundation RSVP', '9496125514'],
  ['888-587-8088 CalOptima / Medi-Cal Customer Service', '8885878088'],
  ['800-662-4357 SAMHSA National Helpline', '8006624357'],
  ['800-944-1807 CA Bridge Connect', '8009441807'],
  ['800-879-2772 DHCS SUD referral line', '8008792772'],
  ['800-643-1643 sharps disposal locator', '8006431643'],
  ['800-253-2687 1-800-CLEANUP sharps disposal', '8002532687'],
  ['844-462-7226 Narcan info line', '8444627226'],
  ['800-232-4636 HIV/hepatitis testing info', '8002324636'],
];
console.log('\nPHONE SPOT-CHECKS (chunks containing the number):');
for (const [label, digits] of phones) {
  const rows = await sql`SELECT COUNT(*) AS c FROM chunks WHERE regexp_replace(text, '[^0-9]', '', 'g') LIKE ${'%' + digits + '%'}`;
  console.log(`  ${label}: ${rows[0].c} chunks`);
}
// key-fact spot-checks: phrases that must be in the loaded text
const facts = [
  ['Narcan OTC no prescription needed', 'over-the-counter'],
  ['Repeat Narcan every 2 to 3 minutes', '2 to 3 minutes'],
  ['Narcan wears off in 30 to 120 minutes', '30 to 120 minutes'],
  ['Call 911 after Narcan', 'call 911'],
  ['Good Samaritan AB 472', 'AB 472'],
  ['Good Samaritan HSC 11376.5', '11376.5'],
  ['No authorized SEP in OC (HRI application withdrawn)', 'withdraw'],
  ['Pharmacies may sell syringes 18+ no prescription', 'without a prescription'],
  ['No limit on syringes an adult can buy', 'no limit'],
  ['Fentanyl test strips legal AB 1598', 'AB 1598'],
  ['Test strips detect presence not amount', 'cannot determine'],
  ['Xylazine: naloxone will not reverse xylazine alone', 'will not reverse'],
  ['Xylazine wounds wash with soap and water', 'soap and warm water'],
  ['Methadone only through OTP daily', 'opioid treatment program'],
  ['Buprenorphine available outside OTP', 'outside of an OTP'],
  ['17th Street free HIV Hep B Hep C STI testing', '17th Street'],
  ['SB 57 vetoed no safe injection sites in California', 'vetoed'],
  ['CalRx naloxone $17.50', '17.50'],
  ['460,000 overdose reversals NDP', '460,000'],
  ['Solace Sunday 10am Santa Ana', 'Sunday'],
  ['Recovery Road free naloxone by appointment', 'by appointment'],
];
console.log('\nKEY-FACT SPOT-CHECKS (chunks containing the phrase):');
for (const [label, phrase] of facts) {
  const rows = await sql`SELECT COUNT(*) AS c FROM chunks WHERE text ILIKE ${'%' + phrase + '%'}`;
  console.log(`  ${label}: ${rows[0].c} chunks`);
}
console.log('\nVERIFY DONE');
