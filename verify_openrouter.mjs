// Verify the OpenRouter key and find the exact Meta Muse image + HeyGen video model IDs.
// Reads the key from .env.local only; never prints it.
import { loadEnv } from './env.mjs';

const env = loadEnv();
const key = env.OPENROUTER_API_KEY;
if (!key) {
  console.error('OPENROUTER_API_KEY is missing from .env.local');
  process.exit(1);
}
console.log('key present, prefix:', key.slice(0, 8), 'length:', key.length);

const auth = await fetch('https://openrouter.ai/api/v1/auth/key', {
  headers: { Authorization: `Bearer ${key}` },
});
console.log('auth/key status:', auth.status);
if (auth.ok) {
  const info = await auth.json();
  console.log('auth/key:', JSON.stringify(info.data ?? info, null, 2).slice(0, 800));
} else {
  console.log('auth/key body:', (await auth.text()).slice(0, 500));
}

const models = await fetch('https://openrouter.ai/api/v1/models', {
  headers: { Authorization: `Bearer ${key}` },
});
console.log('models status:', models.status);
const data = await models.json();
const list = data.data ?? [];
const muse = list.filter((m) => m.id.toLowerCase().includes('muse'));
const heygen = list.filter((m) => m.id.toLowerCase().includes('heygen'));
console.log('--- Meta Muse models ---');
for (const m of muse) {
  console.log(m.id, '|', m.name, '| pricing:', JSON.stringify(m.pricing), '| modalities:', JSON.stringify(m.architecture?.output_modalities ?? m.architecture));
}
console.log('--- HeyGen models ---');
for (const m of heygen) {
  console.log(m.id, '|', m.name, '| pricing:', JSON.stringify(m.pricing), '| modalities:', JSON.stringify(m.architecture?.output_modalities ?? m.architecture));
}
