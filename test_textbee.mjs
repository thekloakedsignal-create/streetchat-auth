// Read-only check of the TextBee gateway: verifies the API key from .env.local
// and lists paired devices. Never prints the key.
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

function get(path) {
  return new Promise((resolve, reject) => {
    const req = https.get(`https://api.textbee.dev${path}`, { headers: { 'x-api-key': key } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
  });
}

const stats = await get('/api/v1/gateway/stats');
console.log('stats:', stats.status, stats.body.slice(0, 400));
const devices = await get('/api/v1/gateway/devices');
console.log('devices:', devices.status);
if (devices.status === 200) {
  const list = JSON.parse(devices.body).data ?? [];
  console.log('device count:', list.length);
  for (const d of list) {
    console.log(JSON.stringify({
      id: d._id, name: d.name, brand: d.brand, model: d.model,
      enabled: d.enabled, isDefault: d.isDefault,
      lastHeartbeat: d.lastHeartbeat,
      battery: d.batteryInfo?.percentage, charging: d.batteryInfo?.isCharging,
      network: d.networkInfo?.networkType,
      sent: d.sentSMSCount, received: d.receivedSMSCount,
      sims: d.simInfo?.sims?.length ?? 0,
      receiveSMSEnabled: d.receiveSMSEnabled,
    }));
  }
} else {
  console.log(devices.body.slice(0, 400));
}
