// Find the Meta image model(s) in OpenRouter's image catalogs.
// Reads OPENROUTER_API_KEY from .env.local only; never prints it.
import { loadEnv } from './env.mjs';

const env = loadEnv();
const key = env.OPENROUTER_API_KEY;
if (!key) { console.error('OPENROUTER_API_KEY missing'); process.exit(1); }
const headers = { Authorization: `Bearer ${key}` };

// 1. Dedicated image API catalog.
const img = await fetch('https://openrouter.ai/api/v1/images/models', { headers });
console.log('GET /api/v1/images/models status:', img.status);
if (img.ok) {
  const data = await img.json();
  const list = data.data ?? data.models ?? [];
  console.log('image models total:', list.length);
  const meta = list.filter((m) => String(m.id || '').toLowerCase().includes('meta'));
  console.log('--- Meta entries in /images/models ---');
  for (const m of meta) console.log(JSON.stringify(m, null, 2).slice(0, 2000));
  console.log('--- All image model ids ---');
  for (const m of list) console.log(m.id, '|', m.name || '');
} else {
  console.log('body:', (await img.text()).slice(0, 400));
}

// 2. General models list filtered to image output.
const gen = await fetch('https://openrouter.ai/api/v1/models?output_modalities=image', { headers });
console.log('\nGET /api/v1/models?output_modalities=image status:', gen.status);
if (gen.ok) {
  const data = await gen.json();
  const list = data.data ?? [];
  console.log('models total:', list.length);
  const meta = list.filter((m) => String(m.id || '').toLowerCase().includes('meta'));
  console.log('--- Meta entries in general list (image modality) ---');
  for (const m of meta) {
    console.log(m.id, '|', m.name, '| pricing:', JSON.stringify(m.pricing), '| arch:', JSON.stringify(m.architecture));
  }
} else {
  console.log('body:', (await gen.text()).slice(0, 400));
}

// 3. Single-model lookup for the video model (also confirms it exists + pricing).
const vid = await fetch('https://openrouter.ai/api/v1/model/heygen/heygen-video-1', { headers });
console.log('\nGET /api/v1/model/heygen/heygen-video-1 status:', vid.status);
if (vid.ok) {
  const d = await vid.json();
  console.log(JSON.stringify(d.data ?? d, null, 2).slice(0, 3000));
} else {
  console.log('body:', (await vid.text()).slice(0, 400));
}
