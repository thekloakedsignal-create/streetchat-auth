// backfill_cost_tiers.mjs — classify every chunk in Neon into
// metadata.cost_tier (+ no_id_needed / no_insurance_needed / walk_in
// flags) using the shared classifier in cost_tiers.mjs. No model
// calls: pure text-pattern matching + per-category defaults, so it
// is free and fast for 7,021 chunks.
//
// Merges with the JSONB || operator so existing keys (private_pay,
// payment_note, source_url, category, ...) are preserved.
// Re-runnable: re-classifying a chunk that already has a tier
// overwrites cost_tier with the same value.
//
// Usage: node backfill_cost_tiers.mjs [--check] [--limit N]
//   --check  classify + print counts only, write nothing
//   --limit N  backfill only the first N chunks (by id)
// Env: DATABASE_URL (.env.local)
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { classifyChunk, costMetadata } from './cost_tiers.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);
const checkOnly = process.argv.includes('--check');
const limitArg = process.argv.find((a) => a.startsWith('--limit='));
const limitSpace = process.argv[process.argv.indexOf('--limit') + 1];
const limit = limitArg
  ? Number(limitArg.split('=')[1])
  : limitSpace && /^\d+$/.test(limitSpace)
    ? Number(limitSpace)
    : null;

const rows = await sql.query(
  `SELECT c.id, c.text, c.metadata, d.category, d.title
   FROM chunks c JOIN documents d ON d.id = c.document_id
   ORDER BY c.id${limit ? ' LIMIT $1' : ''}`,
  limit ? [limit] : [],
);
console.log(`${rows.length} chunks to classify`);

const counts = {};
const updates = [];
for (const r of rows) {
  const cls = classifyChunk(r.text, r.category, r.metadata ?? {}, r.title);
  counts[cls.cost_tier] = (counts[cls.cost_tier] ?? 0) + 1;
  updates.push({ id: r.id, meta: costMetadata(cls), tier: cls.cost_tier, reason: cls.reason, title: r.title, text: r.text });
}

console.log('counts per tier (before writing):');
for (const t of ['free', 'low-cost', 'paid', 'private-pay', 'unknown']) {
  console.log(`  ${t}: ${counts[t] ?? 0}`);
}
const flagged = updates.filter((u) => u.meta.no_id_needed || u.meta.no_insurance_needed || u.meta.walk_in).length;
console.log(`  chunks with an access flag (no_id_needed / no_insurance_needed / walk_in): ${flagged}`);

if (checkOnly) {
  console.log('CHECK ONLY — nothing written.');
} else {
  // Individual updates, 20 at a time — the HTTP driver handles
  // these reliably; a batched unnest form is not needed at this size.
  let done = 0;
  for (let i = 0; i < updates.length; i += 20) {
    const batch = updates.slice(i, i + 20);
    await Promise.all(
      batch.map((u) =>
        sql.query('UPDATE chunks SET metadata = metadata || $2::jsonb WHERE id = $1', [
          u.id,
          JSON.stringify(u.meta),
        ]),
      ),
    );
    done += batch.length;
    if (done % 1000 === 0 || done === updates.length) console.log(`  updated ${done}/${updates.length}`);
  }
  const after = await sql.query("SELECT metadata->>'cost_tier' t, count(*) n FROM chunks GROUP BY 1 ORDER BY 2 DESC");
  console.log('counts per tier in DB after backfill:');
  for (const r of after) console.log(`  ${r.t ?? '(null)'}: ${r.n}`);
}

// Spot check: 2 random chunks per tier, with the deciding phrase.
console.log('\n--- spot check (2 per tier) ---');
for (const tier of ['free', 'low-cost', 'paid', 'private-pay', 'unknown']) {
  const pool = updates.filter((u) => u.tier === tier);
  if (!pool.length) {
    console.log(`\n[${tier}] none`);
    continue;
  }
  console.log(`\n[${tier}] n=${pool.length}`);
  const picked = [...pool].sort(() => Math.random() - 0.5).slice(0, 2);
  for (const u of picked) {
    console.log(`  id=${u.id} | ${u.title}`);
    console.log(`    tier=${u.tier} | decided by: ${u.reason}`);
    console.log(`    text: ${u.text.slice(0, 220).replace(/\s+/g, ' ')}…`);
  }
}
console.log('\nDONE');
