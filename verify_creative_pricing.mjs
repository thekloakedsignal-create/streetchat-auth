// Pricing + capabilities for meta/muse-image and heygen/heygen-video-1.
// Reads OPENROUTER_API_KEY from .env.local only; never prints it.
import { loadEnv } from './env.mjs';

const env = loadEnv();
const key = env.OPENROUTER_API_KEY;
if (!key) { console.error('OPENROUTER_API_KEY missing'); process.exit(1); }
const headers = { Authorization: `Bearer ${key}` };

async function getJson(url) {
  const res = await fetch(url, { headers });
  const text = await res.text();
  console.log(`\nGET ${url} -> ${res.status}`);
  if (!res.ok) { console.log(text.slice(0, 500)); return null; }
  try { return JSON.parse(text); } catch { console.log(text.slice(0, 500)); return null; }
}

// 1. muse-image per-endpoint records (definitive pricing).
const imgEp = await getJson('https://openrouter.ai/api/v1/images/models/meta/muse-image/endpoints');
if (imgEp) console.log(JSON.stringify(imgEp, null, 2).slice(0, 4000));

// 2. Video models catalog.
const vidModels = await getJson('https://openrouter.ai/api/v1/videos/models');
if (vidModels) {
  const list = vidModels.data ?? [];
  console.log('video models total:', list.length);
  const hey = list.filter((m) => String(m.id || '').toLowerCase().includes('heygen'));
  for (const m of hey) console.log(JSON.stringify(m, null, 2).slice(0, 4000));
}

// 3. Single-model lookup for heygen-video-1 in the general catalog.
const vid = await getJson('https://openrouter.ai/api/v1/model/heygen/heygen-video-1');
if (vid) console.log(JSON.stringify(vid.data ?? vid, null, 2).slice(0, 3000));
