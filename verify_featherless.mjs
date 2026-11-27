// Read-only check: does FEATHERLESS_API_KEY work for RoseG/StreetChat?
// Never prints the key. Usage: node verify_featherless.mjs
//
// NOTE: do NOT judge the key by GET /v1/models — Featherless returns
// 404 "Gone" on that endpoint even for a good key (verified 2026-11-26).
// The working check is a tiny POST /v1/chat/completions, which is what
// this script does.
import { loadEnv } from './env.mjs';

const env = loadEnv();
const key = env.FEATHERLESS_API_KEY;
const model = env.FEATHERLESS_MODEL || 'RoseG/StreetChat';
if (!key) {
  console.log('NO KEY: FEATHERLESS_API_KEY is not in .env.local');
  process.exit(1);
}

const res = await fetch('https://api.featherless.ai/v1/chat/completions', {
  method: 'POST',
  headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model,
    messages: [{ role: 'user', content: 'Say hi in five words or fewer.' }],
    max_tokens: 20,
  }),
});
console.log('POST /v1/chat/completions status:', res.status);
const data = await res.json();
if (!res.ok) {
  console.log('error:', JSON.stringify(data).slice(0, 500));
  process.exit(1);
}
console.log('model served:', data.model);
console.log('reply:', data.choices?.[0]?.message?.content);
console.log('usage:', JSON.stringify(data.usage || {}));
console.log('KEY OK: the Featherless key works for', model);
