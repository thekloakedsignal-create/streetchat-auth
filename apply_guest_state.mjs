// One-off: allow 'guest' state in sms_conversations (SMS guest mode, 2026-11-29).
// The table's CHECK only allowed the two login steps; a guest row marks a
// number chatting without an account, with updated_at marking the 30-minute
// window after which the first-text intro is shown again.
// Finds the actual state CHECK by its definition (never assumes the name),
// drops it, and adds the widened one. Never prints credentials.
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);

const cons = await sql`
  SELECT conname, pg_get_constraintdef(oid) AS def
  FROM pg_constraint
  WHERE conrelid = 'sms_conversations'::regclass AND contype = 'c'`;
console.log('current CHECK constraints:', JSON.stringify(cons, null, 2));
const stateCheck = cons.find((c) => String(c.def).includes('awaiting_username'));
if (!stateCheck) throw new Error('state CHECK not found');
if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(stateCheck.conname)) {
  throw new Error(`unexpected constraint name: ${stateCheck.conname}`);
}
await sql.query(
  `ALTER TABLE sms_conversations DROP CONSTRAINT ${stateCheck.conname}`,
  [],
);
console.log(`dropped ${stateCheck.conname}`);
await sql.query(
  `ALTER TABLE sms_conversations ADD CONSTRAINT sms_conversations_state_check CHECK (state IN ('awaiting_username', 'awaiting_phrase', 'guest'))`,
  [],
);
console.log('added widened CHECK');
const after = await sql`
  SELECT conname, pg_get_constraintdef(oid) AS def
  FROM pg_constraint
  WHERE conrelid = 'sms_conversations'::regclass AND contype = 'c'`;
console.log('after:', JSON.stringify(after, null, 2));
