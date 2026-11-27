// Send due SMS appointment reminders, once. Usage: node send_reminders.mjs --once
//
// One-shot runner (no always-on process, no setInterval) — the coordinator
// schedules this (e.g. a cron every few minutes). Loads env from .env.local,
// builds the TextBee client, sends whatever is due, prints { sent, skipped }.
// Never prints credentials.
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { createTextbeeClient } from './sms.mjs';
import { sendDueReminders } from './reminders.mjs';

if (!process.argv.includes('--once')) {
  console.error('usage: node send_reminders.mjs --once');
  process.exit(1);
}

const env = loadEnv();
if (!env.DATABASE_URL) {
  console.error('DATABASE_URL missing from .env.local');
  process.exit(1);
}
if (!env.TEXTBEE_API_KEY) {
  console.error('TEXTBEE_API_KEY missing from .env.local');
  process.exit(1);
}

const client = createTextbeeClient({
  apiKey: env.TEXTBEE_API_KEY,
  deviceId: env.TEXTBEE_DEVICE_ID ?? null,
});
const sql = neon(env.DATABASE_URL);

const result = await sendDueReminders(sql, (phone, message) => client.sendSms(phone, message));
console.log(JSON.stringify(result));
