// Send one test SMS via TextBee. Usage: node send_textbee_test.mjs <recipient> <message...>
// Reads TEXTBEE_API_KEY from .env.local. Never prints the key.
// After sending, polls the batch status until delivered/failed (up to ~60s).
import { readFileSync } from 'node:fs';
import https from 'node:https';

const env = Object.fromEntries(
  readFileSync(new URL('./.env.local', import.meta.url), 'utf8')
    .split('\n')
    .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; })
);
const key = env.TEXTBEE_API_KEY;
if (!key) { console.error('TEXTBEE_API_KEY missing from .env.local'); process.exit(1); }

const [recipient, ...msgParts] = process.argv.slice(2);
const message = msgParts.join(' ');
if (!recipient || !message) { console.error('usage: node send_textbee_test.mjs <recipient> <message>'); process.exit(1); }

function req(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = https.request(`https://api.textbee.dev${path}`, {
      method,
      headers: { 'x-api-key': key, 'Content-Type': 'application/json', ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    r.on('error', reject);
    r.setTimeout(20000, () => r.destroy(new Error('timeout')));
    if (data) r.write(data);
    r.end();
  });
}

const send = await req('POST', '/api/v1/gateway/send-sms', { message, recipients: [recipient] });
console.log('send:', send.status, send.body.slice(0, 500));
if (send.status !== 200) process.exit(0);
const batch = JSON.parse(send.body).data;
const batchId = batch?.smsBatchId;
const deviceId = '6b08d28696bbd64a70f31d14';
if (!batchId) { console.log('no batch id returned'); process.exit(0); }
console.log('batch:', batchId);

// Poll batch status for up to ~60s.
for (let i = 0; i < 12; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  const st = await req('GET', `/api/v1/gateway/devices/${deviceId}/sms-batch/${batchId}`);
  console.log(`status check ${i + 1}:`, st.status, st.body.slice(0, 600));
  try {
    const d = JSON.parse(st.body).data;
    const statuses = (d?.messages ?? d?.recipients ?? []).map((m) => m.status).join(',');
    if (statuses && !statuses.includes('pending') && !statuses.includes('dispatched')) break;
  } catch { /* keep polling */ }
}
