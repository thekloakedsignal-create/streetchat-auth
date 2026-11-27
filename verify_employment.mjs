// Verify employment+benefits round: counts, per-category, search tests, phone-number spot-checks.
// Framing: StreetChat reads form instructions from its OWN RAG database (copies of public
// agency forms/instructions). No agency access, no live connection, no submitting.
// Filled-in answers are personal data and must NEVER go into the public RAG.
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
for (const cat of ['employment', 'benefits']) {
  const docs = await sql`SELECT title FROM documents WHERE category=${cat} ORDER BY title`;
  console.log(`\n${cat} docs (${docs.length}):`);
  for (const r of docs) console.log(`  - ${r.title.slice(0,130)}`);
}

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
  'where can I get help finding a job in Orange County',
  'how do I apply for General Relief in Orange County',
  'how do I replace a lost EBT card',
  'how do I fill out the SSA-16 disability application form',
  'how do I apply for unemployment benefits California EDD',
];
for (const query of queries) {
  const emb = await embed(query);
  const hits = await sql`SELECT d.title, d.category, c.text, c.embedding <=> ${JSON.stringify(emb)}::vector AS sim FROM chunks c JOIN documents d ON d.id=c.document_id ORDER BY sim ASC LIMIT 3`;
  console.log(`\nQUERY: ${query}`);
  for (const h of hits) console.log(`  sim ${Number(h.sim).toFixed(3)} [${h.category}] ${h.title.slice(0,90)} :: ${h.text.slice(0,140).replace(/\s+/g,' ')}`);
}

// phone-number spot-checks: count chunks containing each number (digits only)
const phones = [
  ['866-500-6587 OC Workforce Solutions / One-Stop', '8665006587'],
  ['714-565-2600 Santa Ana WORK Center', '7145652600'],
  ['714-765-4350 Anaheim Workforce Connection', '7147654350'],
  ['714-204-3000 Chrysalis OC', '7142043000'],
  ['714-210-2460 Working Wardrobes', '7142102460'],
  ['714-547-6308 Goodwill OC', '7145476308'],
  ['800-758-0398 CalJOBS support desk', '8007580398'],
  ['800-300-5616 EDD unemployment English', '8003005616'],
  ['800-480-3287 EDD disability insurance', '8004803287'],
  ['877-238-4373 EDD paid family leave', '8772384373'],
  ['877-328-9677 EBT customer service helpline', '8773289677'],
  ['800-281-9799 OC SSA call center (GR/CalFresh)', '8002819799'],
  ['714-834-8500 OC SSA TTY', '7148348500'],
  ['800-772-1213 Social Security', '8007721213'],
  ['866-968-7842 Ticket to Work helpline', '8669687842'],
];
console.log('\nPHONE SPOT-CHECKS (chunks containing the number):');
for (const [label, digits] of phones) {
  const rows = await sql`SELECT COUNT(*) AS c FROM chunks WHERE regexp_replace(text, '[^0-9]', '', 'g') LIKE ${'%' + digits + '%'}`;
  console.log(`  ${label}: ${rows[0].c} chunks`);
}
// form-field spot-checks: the blank forms' fields must be in the loaded text
const forms = [
  ['SSA-16 item 1 PRINT your name', 'PRINT your name'],
  ['SSA-16 item 8 onset of disability', 'became severe enough to keep you from working'],
  ['SSA-16 SEND OR BRING THE COMPLETED FORM TO YOUR LOCAL SOCIAL SECURITY OFFICE', 'SEND OR BRING THE COMPLETED FORM'],
  ['SSA-8000 Part 1 Basic Eligibility', 'BASIC ELIGIBILITY'],
  ['SAWS 1 name address signature to begin CalFresh', 'name, address and signature'],
  ['SAWS 1 give application to County in person by mail by fax or online', 'Give the application to the County in person'],
  ['DE 2321 UI info checklist', 'Information Checklist'],
  ['DE 1857A DE 1101I fax or mail', 'DE 1101I'],
  ['DE 2501 not downloadable note', 'DE 2501'],
];
console.log('\nFORM-FIELD SPOT-CHECKS (chunks containing the phrase):');
for (const [label, phrase] of forms) {
  const rows = await sql`SELECT COUNT(*) AS c FROM chunks WHERE text ILIKE ${'%' + phrase + '%'}`;
  console.log(`  ${label}: ${rows[0].c} chunks`);
}
console.log('\nVERIFY DONE');
