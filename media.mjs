// StreetChat voice + creative-studio API clients — piece 5.
// Node, built-in fetch/FormData only — no new framework.
// All functions take { sql, userId, ... } and record usage in media_usage
// (upsert count+1 per call, per day). Caps are enforced BEFORE any paid
// API call. Every keyed client throws a clear error naming the exact
// missing env var when its key is absent — never a fake file, never a
// placeholder presented as real. Generated files go in the user's private
// files (storage.mjs putUserFile), never in the public RAG.
//
// Verified endpoints (2026-11-27, from the providers' own docs):
// - STT: Groq Whisper, POST https://api.groq.com/openai/v1/audio/transcriptions
//   (multipart/form-data, model=whisper-large-v3-turbo). Free tier, no card.
// - TTS: OpenRouter, POST https://openrouter.ai/api/v1/audio/speech
//   (OpenAI-compatible Audio Speech API; raw audio bytes back).
//   Docs: https://openrouter.ai/docs/guides/overview/multimodal/tts
//   Speech-model catalog (NOT the general /v1/models list):
//   GET https://openrouter.ai/api/v1/audio/speech/models
//   Voices: the caller passes 'voice1' or 'voice2' (the UI toggle labels
//   "Voice 1" / "Voice 2"); media.mjs maps those to the provider voice IDs
//   internally. Language: 'en' | 'es', sent as a top-level `language`
//   field (HeyGen's native field name — HeyGen docs:
//   https://developers.heygen.com/docs/voices/heygen-voice-speech#language).
//   If OpenRouter ever drops that field, HeyGen auto-detects the language
//   from the text, so Spanish text still comes back Spanish.
// - Music: Google Lyria 3 Pro on OpenRouter (Rose's pick — one key covers
//   TTS + image + video + music, no separate Gemini key).
//   POST https://openrouter.ai/api/v1/chat/completions
//   {model: 'google/lyria-3-pro-preview', messages, modalities:
//   ["text","audio"], audio: {format: "pcm16"}, stream: true} — audio
//   arrives as base64 in delta.audio.data per SSE chunk. Lyria's payload
//   is MP3 (Google's docs), so the code sniffs the bytes: MP3 is served
//   as-is (audio/mpeg); only true pcm16 is wrapped in a WAV header
//   (48kHz stereo). Wrapping MP3 as WAV played back as noise (2026-11-30).
//   Full-length song, $0.08/song.
//   Docs: https://openrouter.ai/docs/guides/overview/multimodal/audio
// - Video: PRIMARY is HeyGen video-1 on OpenRouter (Rose's pick,
//   2026-11-27), via the dedicated async Video API:
//   POST https://openrouter.ai/api/v1/videos {model, prompt, duration,
//   resolution, aspect_ratio, frame_images?} -> 202 {id, polling_url};
//   poll GET /api/v1/videos/{id} until completed/failed/cancelled/
//   expired; download via the completed response's `urls` (signed, no key,
//   until expires_at) or GET /api/v1/videos/{id}/content (API key header).
//   Model `heygen/heygen-video-1` — verified live 2026-11-27 in
//   GET /api/v1/videos/models (30 models): durations 5-30 s, resolutions
//   480p/768p/1080p/2K, aspect ratios 21:9/16:9/4:3/1:1/3:4/9:16, first
//   frame only, seed supported. Audio is generated natively — the model
//   does NOT expose a `generate_audio` parameter, so none is sent.
//   Pricing (live catalog SKUs, 2026-11-27): 480p $0.02/s, 768p $0.036/s,
//   1080p $0.10/s, 2K $0.10/s; over 15 s: 480p $0.045/s, 768p $0.075/s;
//   image-to-video (reference SKU): 480p $0.07/s + $0.04/reference image.
//   A 5 s 480p text-to-video clip costs $0.10. Docs:
//   https://openrouter.ai/docs/guides/overview/multimodal/video-generation
//   FALLBACK video: fal.ai MiniMax H3 Max Turbo (queue, see below).
//   A completed OpenRouter video is downloaded and saved into the user's
//   private files (user_files kind 'video') when an s3 client is passed to
//   getVideoJob; otherwise result_url holds the signed download URL, which
//   expires — callers that need a durable copy must pass s3.
// - Image: PRIMARY is Meta Muse Image on OpenRouter (Rose's pick,
//   2026-11-27), POST https://openrouter.ai/api/v1/images
//   {model: 'meta/muse-image', prompt, aspect_ratio, output_format, n: 1}
//   -> data[0].b64_json. Verified live 2026-11-27 in
//   GET /api/v1/images/models (71 models): agentic image generation from
//   Meta, reasons before it renders; aspect ratios 1:1/16:9/9:16/...,
//   output formats png/jpeg/webp, n 1-10. Pricing (live endpoint record):
//   $0.01 per image, flat. FALLBACK image: Pollinations (see below).
// - Image (fallback): Pollinations — KEY NOW REQUIRED (verified live
//   2026-11-27: anonymous GET returns 401 UNAUTHORIZED; api_research.md's
//   "no key" claim is stale). Free secret key at
//   https://enter.pollinations.ai/keys (sk_... for server use; pk_ app keys
//   get 401). Send as `Authorization: Bearer <key>` (header preferred) or
//   `?key=`. GET https://gen.pollinations.ai/image/<prompt>?model=flux&width=&height=&nologo=true
//   Docs: https://gen.pollinations.ai/docs
// - Video (fallback): fal.ai queue (REST), POST
//   https://queue.fal.run/<endpoint>, Authorization: Key <FAL_KEY>; status
//   GET https://queue.fal.run/<endpoint>/requests/<request_id>/status;
//   result GET https://queue.fal.run/<endpoint>/requests/<request_id>.
//   Endpoints: minimax/h3-max-turbo/text-to-video and
//   minimax/h3-max-turbo/image-to-video.
//   Docs: https://fal.ai/models/minimax/h3-max/text-to-video/api
//
// Tests must NEVER call generateSong or generateVideo live (they spend
// money: $0.08/song, ~$0.10+/clip). Their tests use stubbed fetch.
import { loadEnv } from './env.mjs';
import { putUserFile } from './storage.mjs';

// ---------------------------------------------------------------------------
// TTS model picks (OpenRouter). The free HeyGen variant is scheduled to END
// November 30, 2026 — after that, the paid model ID takes over. The paid ID
// is also the automatic fallback when the free call fails with a
// model-unavailable / rate-limit error. OPENROUTER_TTS_MODEL overrides the
// primary ID (e.g. set it to the paid ID now if you want to skip the free
// tier entirely). Fish Audio S2.1 Pro Free is the fallback server TTS.
export const TTS_PRIMARY_MODEL = 'heygen/heygen-voice-1-turbo:free';
export const TTS_PAID_MODEL = 'heygen/heygen-voice-1-turbo';
export const TTS_FALLBACK_MODEL = 'fish-audio/s2.1-pro-free';
export const TTS_MAX_CHARS = 5000; // HeyGen free limit per request.

// Voice toggle (internal mapping only). The app is bilingual (English +
// Spanish) and the UI offers exactly two voices, labelled only "Voice 1"
// and "Voice 2" — the provider voice IDs below must NEVER appear in a
// response, error message, or log; they live only in this mapping and in
// this comment. Voice 1 and Voice 2 both speak English and Spanish
// (HeyGen supports 39 languages); the `language` param picks which one.
const TTS_VOICE_IDS = { voice1: 'vincent', voice2: 'noelle' };
export const TTS_VOICE_LABELS = ['voice1', 'voice2']; // public labels only
export const TTS_LANGUAGES = ['en', 'es'];

// Paid caps (enforced before any paid API call).
export const MUSIC_DAILY_LIMIT = 2; // songs per user per day, $0.08 each.
export const VIDEO_DAILY_LIMIT = 2; // clips per user per day.
export const IMAGE_DAILY_LIMIT = 10; // images per user per day, $0.01 each on the primary (max $0.10/user/day).

// OpenRouter creative primaries (Rose's picks, 2026-11-27). One key —
// OPENROUTER_API_KEY — covers TTS + image + video + music.
export const OPENROUTER_IMAGE_MODEL = 'meta/muse-image'; // $0.01/image flat.
export const OPENROUTER_VIDEO_MODEL = 'heygen/heygen-video-1'; // $0.02/s at 480p.
export const OPENROUTER_MUSIC_MODEL = 'google/lyria-3-pro-preview'; // $0.08/song, full-length.

// HeyGen video-1 capabilities (live catalog, 2026-11-27).
export const OPENROUTER_VIDEO_RESOLUTIONS = ['480p', '768p', '1080p', '2K'];
export const OPENROUTER_VIDEO_ASPECT_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
export const OPENROUTER_VIDEO_MIN_DURATION = 5;
export const OPENROUTER_VIDEO_MAX_DURATION = 30;

// fal.ai MiniMax H3 Max Turbo endpoint IDs.
export const FAL_VIDEO_TEXT_ENDPOINT = 'minimax/h3-max-turbo/text-to-video';
export const FAL_VIDEO_IMAGE_ENDPOINT = 'minimax/h3-max-turbo/image-to-video';

function missingKey(varName, where) {
  return new Error(
    `Missing env var ${varName} — ${where}. Add it to .env.local (never print the value).`,
  );
}

function requireKey(env, varName, where) {
  const v = env?.[varName];
  if (!v) throw missingKey(varName, where);
  return v;
}

async function readErrorText(res) {
  try {
    return await res.text();
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Usage ledger
// ---------------------------------------------------------------------------

export async function recordUsage(sql, { userId, kind }) {
  if (!userId) throw new Error('userId is required.');
  await sql`
    INSERT INTO media_usage (user_id, kind, day, count)
    VALUES (${userId}, ${kind}, CURRENT_DATE, 1)
    ON CONFLICT (user_id, kind, day)
    DO UPDATE SET count = media_usage.count + 1`;
}

export async function getUsage(sql, { userId, kind, day }) {
  if (!userId) throw new Error('userId is required.');
  const rows = day
    ? await sql`SELECT count FROM media_usage WHERE user_id = ${userId} AND kind = ${kind} AND day = ${day}`
    : await sql`SELECT count FROM media_usage WHERE user_id = ${userId} AND kind = ${kind} AND day = CURRENT_DATE`;
  return rows[0]?.count ?? 0;
}

export async function checkCap(sql, { userId, kind, limit }) {
  const count = await getUsage(sql, { userId, kind });
  if (count >= limit) {
    throw new Error(`Daily limit reached for ${kind} (${limit}/day)`);
  }
  return count;
}

// ---------------------------------------------------------------------------
// STT — Groq Whisper (free tier, no card)
// ---------------------------------------------------------------------------

export async function transcribeAudio({ sql, userId, audioBuffer, mimeType, filename, env, fetchFn }) {
  const e = env ?? loadEnv();
  const key = requireKey(e, 'GROQ_API_KEY', 'Groq Whisper transcription (free key at console.groq.com)');
  if (!audioBuffer || !Buffer.isBuffer(audioBuffer)) {
    throw new Error('audioBuffer (a Buffer) is required.');
  }
  const fetchImpl = fetchFn ?? globalThis.fetch;
  const form = new FormData();
  form.append('model', 'whisper-large-v3-turbo');
  form.append('file', new Blob([audioBuffer], { type: mimeType || 'audio/wav' }), filename || 'audio.wav');
  const res = await fetchImpl('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  });
  if (!res.ok) {
    const body = await readErrorText(res);
    throw new Error(`Groq transcription failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  if (typeof data.text !== 'string') {
    throw new Error('Groq transcription returned no text.');
  }
  await recordUsage(sql, { userId, kind: 'stt' });
  return { text: data.text };
}

// ---------------------------------------------------------------------------
// STT — OpenRouter Whisper (same key as TTS, already on Render; no new
// key to set up). The mic records audio in the page and the server
// transcribes it here: the phone's built-in speech recognition aborts
// immediately in some browsers, so the app no longer uses it. POST
// https://openrouter.ai/api/v1/audio/transcriptions (multipart file +
// model + language), model openai/whisper-large-v3. Audio arrives as a
// Buffer (decoded from the page's base64 data URL by the caller).
// userId may be null for anonymous users — then no usage row is written.
// ---------------------------------------------------------------------------

export const STT_MODEL = 'openai/whisper-large-v3';

export async function transcribeAudioOpenRouter({ sql, userId, audioBuffer, mimeType, language = 'en', env, fetchFn }) {
  const e = env ?? loadEnv();
  const key = requireKey(e, 'OPENROUTER_API_KEY', 'OpenRouter transcription (key at openrouter.ai)');
  if (!audioBuffer || !Buffer.isBuffer(audioBuffer)) {
    throw new Error('audioBuffer (a Buffer) is required.');
  }
  const fetchImpl = fetchFn ?? globalThis.fetch;
  const mt = String(mimeType || '');
  const ext = mt.includes('mp4') ? 'mp4' : mt.includes('wav') ? 'wav' : mt.includes('ogg') ? 'ogg' : 'webm';
  const form = new FormData();
  form.append('model', STT_MODEL);
  form.append('file', new Blob([audioBuffer], { type: mimeType || 'audio/webm' }), 'audio.' + ext);
  if (language) form.append('language', language);
  const res = await fetchImpl('https://openrouter.ai/api/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  });
  if (!res.ok) {
    const body = await readErrorText(res);
    throw new Error(`OpenRouter transcription failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  if (typeof data.text !== 'string') {
    throw new Error('OpenRouter transcription returned no text.');
  }
  if (userId) await recordUsage(sql, { userId, kind: 'stt' });
  return { text: data.text };
}

// ---------------------------------------------------------------------------
// TTS — OpenRouter. Primary: HeyGen Voice Turbo (free); paid HeyGen on
// model-unavailable/rate-limit; fallback: Fish Audio S2.1 Pro Free.
// HeyGen outputs 44.1 kHz mono PCM only (no mp3, no speed control).
// Listening is the server's job too: the mic records audio in the page
// and /api/stt transcribes it with OpenRouter Whisper — the phone's
// built-in speech recognition is not used anywhere in the app.
// ---------------------------------------------------------------------------

async function attemptTts(fetchImpl, key, { model, input, voice, language, responseFormat }) {
  const body = { model, input };
  if (voice) body.voice = voice;
  // `language` is HeyGen's native field (lowercase ISO 639-1, e.g. 'es').
  // It is only sent on HeyGen attempts — the Fish Audio fallback takes no
  // language field on this endpoint, so it is omitted there.
  if (language) body.language = language;
  if (responseFormat) body.response_format = responseFormat;
  const res = await fetchImpl('https://openrouter.ai/api/v1/audio/speech', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await readErrorText(res);
    return { ok: false, status: res.status, errText };
  }
  const contentType = res.headers?.get?.('content-type') || 'audio/pcm';
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) return { ok: false, status: res.status, errText: 'empty audio response' };
  return { ok: true, audio: buf, contentType, model };
}

function looksLikeModelOrRateLimit(status, errText) {
  if (status === 404 || status === 429) return true;
  const t = String(errText || '').toLowerCase();
  return (
    t.includes('model') && (t.includes('unavailable') || t.includes('not found') || t.includes('not available'))
  ) || t.includes('rate limit') || t.includes('rate_limit') || t.includes('insufficient');
}

export async function synthesizeSpeech({ sql, userId, text, voice = 'voice1', language = 'en', env, fetchFn }) {
  const e = env ?? loadEnv();
  const key = requireKey(e, 'OPENROUTER_API_KEY', 'OpenRouter TTS (key at openrouter.ai)');
  if (!text || !String(text).trim()) throw new Error('text is required.');
  if (!Object.prototype.hasOwnProperty.call(TTS_VOICE_IDS, voice)) {
    throw new Error('voice must be "voice1" or "voice2" (Voice 1 or Voice 2).');
  }
  if (!TTS_LANGUAGES.includes(language)) {
    throw new Error('language must be "en" or "es".');
  }
  // Map the public toggle label to the provider voice ID. From here on,
  // only `providerVoice` (never the label) goes on the wire, and only the
  // label (never the provider ID) goes back to the caller.
  const providerVoice = TTS_VOICE_IDS[voice];
  if (String(text).length > TTS_MAX_CHARS) {
    throw new Error(`Text is ${String(text).length} characters; the free voice caps at ${TTS_MAX_CHARS} characters per request. Split it into shorter requests.`);
  }
  const fetchImpl = fetchFn ?? globalThis.fetch;
  const primaryModel = e.OPENROUTER_TTS_MODEL || TTS_PRIMARY_MODEL;

  const attempts = [];
  // 1. Primary (HeyGen free, or OPENROUTER_TTS_MODEL override).
  let r = await attemptTts(fetchImpl, key, { model: primaryModel, input: text, voice: providerVoice, language, responseFormat: 'pcm' });
  attempts.push(primaryModel);
  if (r.ok) {
    if (userId) await recordUsage(sql, { userId, kind: 'tts' });
    return { audio: r.audio, contentType: r.contentType, model: r.model, voice, language };
  }
  // 2. If the free model is gone/rate-limited, try the paid HeyGen model
  // (same voices; ~$4 per million characters — the call fails clearly if
  // the key has no credits; the error is never hidden).
  if (primaryModel !== TTS_PAID_MODEL && looksLikeModelOrRateLimit(r.status, r.errText)) {
    const r2 = await attemptTts(fetchImpl, key, { model: TTS_PAID_MODEL, input: text, voice: providerVoice, language, responseFormat: 'pcm' });
    attempts.push(TTS_PAID_MODEL);
    if (r2.ok) {
      if (userId) await recordUsage(sql, { userId, kind: 'tts' });
      return { audio: r2.audio, contentType: r2.contentType, model: r2.model, voice, language };
    }
    r = r2;
  }
  // 3. Fallback server TTS: Fish Audio S2.1 Pro Free (mp3). The HeyGen
  // voice ID and language are not sent — they are not Fish Audio voices.
  const r3 = await attemptTts(fetchImpl, key, { model: TTS_FALLBACK_MODEL, input: text, responseFormat: 'mp3' });
  attempts.push(TTS_FALLBACK_MODEL);
  if (r3.ok) {
    if (userId) await recordUsage(sql, { userId, kind: 'tts' });
    return { audio: r3.audio, contentType: r3.contentType, model: r3.model, voice, language };
  }
  throw new Error(
    `OpenRouter TTS failed on all models tried (${attempts.join(', ')}). Last error (HTTP ${r3.status}): ${String(r3.errText || '').slice(0, 300)}`,
  );
}

// ---------------------------------------------------------------------------
// Image — PRIMARY: Meta Muse Image on OpenRouter ($0.01/image flat).
// FALLBACK: Pollinations (key required since the 2026-11-27 API change).
// The daily cap (IMAGE_DAILY_LIMIT) is shared across both providers and is
// checked inside each client, before the API call; usage is recorded once,
// on whichever provider succeeds. The returned `model` field always says
// which provider actually served the image.
// ---------------------------------------------------------------------------

const IMAGE_ASPECT_RATIOS = ['1:1', '16:9', '9:16']; // the ratios the studio offers.
const IMAGE_OUTPUT_FORMATS = ['png', 'jpeg', 'webp'];

export function aspectRatioForDimensions(width, height) {
  if (width === height) return '1:1';
  return width > height ? '16:9' : '9:16';
}

function imageSaveName(prompt) {
  return String(prompt).slice(0, 40).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'image';
}

export async function generateOpenRouterImage({ sql, userId, prompt, aspectRatio = '1:1', outputFormat = 'png', saveToFiles = false, s3 = null, env, fetchFn }) {
  const e = env ?? loadEnv();
  const key = requireKey(e, 'OPENROUTER_API_KEY', 'OpenRouter image generation with Meta Muse Image (key at openrouter.ai)');
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required.');
  if (!IMAGE_ASPECT_RATIOS.includes(aspectRatio)) {
    throw new Error(`aspectRatio must be one of ${IMAGE_ASPECT_RATIOS.join(', ')}.`);
  }
  if (!IMAGE_OUTPUT_FORMATS.includes(outputFormat)) {
    throw new Error(`outputFormat must be one of ${IMAGE_OUTPUT_FORMATS.join(', ')}.`);
  }
  if (saveToFiles && !s3) {
    throw new Error('saveToFiles was requested but no s3 client was provided — refusing to pretend the image was saved. Pass the s3 client or call with saveToFiles=false.');
  }
  await checkCap(sql, { userId, kind: 'image', limit: IMAGE_DAILY_LIMIT });
  const fetchImpl = fetchFn ?? globalThis.fetch;
  const res = await fetchImpl('https://openrouter.ai/api/v1/images', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: OPENROUTER_IMAGE_MODEL,
      prompt: String(prompt),
      aspect_ratio: aspectRatio,
      output_format: outputFormat,
      n: 1,
    }),
  });
  if (!res.ok) {
    const body = await readErrorText(res);
    throw new Error(`OpenRouter image generation failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  const first = data?.data?.[0];
  const b64 = first?.b64_json;
  const url = first?.url;
  if (!b64 && !url) {
    throw new Error('OpenRouter image generation returned no image (data[0].b64_json missing).');
  }
  const bytes = b64 ? Buffer.from(b64, 'base64') : null;
  await recordUsage(sql, { userId, kind: 'image' });
  const out = { model: OPENROUTER_IMAGE_MODEL, aspectRatio, outputFormat };
  if (saveToFiles) {
    const imageBytes = bytes ?? Buffer.from(await (await fetchImpl(url)).arrayBuffer());
    const file = await putUserFile(s3, sql, {
      userId,
      kind: 'image',
      filename: `${imageSaveName(prompt)}.${outputFormat}`,
      mimeType: `image/${outputFormat}`,
      body: imageBytes,
    });
    out.file = file;
  } else if (bytes) {
    out.imageBase64 = bytes.toString('base64');
  } else {
    out.url = url;
  }
  return out;
}

export function pollinationsImageUrl(prompt, { width = 1024, height = 1024 } = {}) {
  return `https://gen.pollinations.ai/image/${encodeURIComponent(prompt)}?model=flux&width=${width}&height=${height}&nologo=true`;
}

export async function generatePollinationsImage({ sql, userId, prompt, width = 1024, height = 1024, saveToFiles = false, s3 = null, env, fetchFn }) {
  const e = env ?? loadEnv();
  // Pollinations required an API key for all generation as of 2026-11-27
  // (anonymous GETs return 401 UNAUTHORIZED). The key itself is free from
  // enter.pollinations.ai/keys; generation draws on the account's Pollen
  // balance. Never print the key.
  const key = requireKey(e, 'POLLINATIONS_API_KEY', 'Pollinations image generation (free secret key at enter.pollinations.ai/keys — use an sk_ key, not a pk_ app key)');
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required.');
  if (saveToFiles && !s3) {
    throw new Error('saveToFiles was requested but no s3 client was provided — refusing to pretend the image was saved. Pass the s3 client or call with saveToFiles=false.');
  }
  await checkCap(sql, { userId, kind: 'image', limit: IMAGE_DAILY_LIMIT });
  const url = pollinationsImageUrl(prompt, { width, height });
  const fetchImpl = fetchFn ?? globalThis.fetch;
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) {
    const body = await readErrorText(res);
    throw new Error(`Pollinations image generation failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const contentType = res.headers?.get?.('content-type') || '';
  if (!contentType.startsWith('image/')) {
    throw new Error(`Pollinations returned content-type ${contentType || '(none)'}, not an image.`);
  }
  await recordUsage(sql, { userId, kind: 'image' });
  const out = { model: 'pollinations-flux', url, width, height };
  if (saveToFiles) {
    const bytes = Buffer.from(await res.arrayBuffer());
    const file = await putUserFile(s3, sql, {
      userId,
      kind: 'image',
      filename: `${imageSaveName(prompt)}.png`,
      mimeType: contentType.split(';')[0] || 'image/png',
      body: bytes,
    });
    out.file = file;
  }
  return out;
}

// generateImage — the studio entry point. Primary: Meta Muse Image on
// OpenRouter. On any primary failure (missing key, API error, or an aspect
// ratio the primary does not offer), it falls back to Pollinations when its
// key is present. Cap errors are shared and rethrown without a fallback
// attempt (the fallback would hit the same cap). If neither provider is
// usable, the error names the primary key first and says what else failed.
export async function generateImage({ sql, userId, prompt, width = 1024, height = 1024, aspectRatio, outputFormat = 'png', saveToFiles = false, s3 = null, env, fetchFn }) {
  // Argument validation runs before any key check, so a bad call fails the
  // same way no matter which provider would have served it.
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required.');
  if (saveToFiles && !s3) {
    throw new Error('saveToFiles was requested but no s3 client was provided — refusing to pretend the image was saved. Pass the s3 client or call with saveToFiles=false.');
  }
  const e = env ?? loadEnv();
  const ratio = aspectRatio || aspectRatioForDimensions(width, height);
  let primaryError = null;
  if (e.OPENROUTER_API_KEY) {
    try {
      return await generateOpenRouterImage({ sql, userId, prompt, aspectRatio: ratio, outputFormat, saveToFiles, s3, env: e, fetchFn });
    } catch (err) {
      primaryError = err;
    }
  } else {
    primaryError = new Error('Missing env var OPENROUTER_API_KEY — OpenRouter image generation with Meta Muse Image (key at openrouter.ai).');
  }
  if (/Daily limit reached/.test(String(primaryError.message))) throw primaryError;
  if (e.POLLINATIONS_API_KEY) {
    try {
      return await generatePollinationsImage({ sql, userId, prompt, width, height, saveToFiles, s3, env: e, fetchFn });
    } catch (err) {
      throw new Error(
        `Image generation failed on both providers. Primary (Meta Muse Image): ${String(primaryError.message).slice(0, 200)} Fallback (Pollinations): ${String(err.message).slice(0, 200)}`,
      );
    }
  }
  throw new Error(
    `Image generation failed. Primary (Meta Muse Image): ${String(primaryError.message).slice(0, 200)} Fallback unavailable: POLLINATIONS_API_KEY is not set (free secret key at enter.pollinations.ai/keys).`,
  );
}

// ---------------------------------------------------------------------------
// Music — Google Lyria 3 Pro on OpenRouter (Rose's pick, 2026-11-28: one
// key covers everything, no separate Gemini key). Full-length song,
// $0.08/song. NEVER call live in tests. Cap enforced before the API call;
// usage recorded only on success.
// OpenRouter's audio-output contract (docs, 2026-11-28): Chat Completions
// with modalities ["text","audio"] and stream:true; audio arrives as
// base64 in delta.audio.data per SSE chunk, transcript in
// delta.audio.transcript. Lyria's payload is MP3 — Google's docs say Lyria
// 3 Pro outputs MP3 ("By default, the Lyria 3.5 models generate audio in
// MP3 format"), so the bytes are sniffed below: MP3 is served as-is
// (audio/mpeg); anything else is treated as pcm16 and wrapped in a WAV
// header (48000 Hz / 2 channels / 16-bit). Wrapping MP3 bytes as WAV is
// what made a song play back as noise (2026-11-30). A plain non-streaming
// JSON completion is also accepted if the gateway returns one — the audio
// is then in message.audio.data.
// ---------------------------------------------------------------------------

// True when a buffer looks like MP3: an ID3 tag, or an MPEG frame sync
// (0xFF followed by a byte whose top 3 bits are set). Used to tell Lyria's
// MP3 payload apart from raw pcm16 before deciding how to serve it.
function isMp3(buf) {
  if (!buf || buf.length < 3) return false;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true; // "ID3"
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return true; // frame sync
  return false;
}

// Wrap raw 16-bit PCM in a WAV header so a plain <audio> element plays it.
function pcm16ToWav(pcm, { sampleRate = 48000, channels = 2 } = {}) {
  const dataLen = pcm.length;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28); // byte rate
  buf.writeUInt16LE(channels * 2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  pcm.copy(buf, 44);
  return buf;
}

export async function generateSong({ sql, userId, prompt, env, fetchFn }) {
  const e = env ?? loadEnv();
  const key = requireKey(e, 'OPENROUTER_API_KEY', 'OpenRouter music generation with Lyria 3 Pro (key at openrouter.ai)');
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required.');
  await checkCap(sql, { userId, kind: 'music', limit: MUSIC_DAILY_LIMIT });
  const fetchImpl = fetchFn ?? globalThis.fetch;
  const res = await fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: OPENROUTER_MUSIC_MODEL,
      messages: [{ role: 'user', content: String(prompt).trim() }],
      modalities: ['text', 'audio'],
      audio: { format: 'pcm16' },
      stream: true,
    }),
  });
  if (!res.ok) {
    const body = await readErrorText(res);
    throw new Error(`Lyria music generation failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const contentType = String(res.headers?.get?.('content-type') || '');
  const pcmParts = [];
  let lyrics = null;
  if (contentType.includes('text/event-stream')) {
    const text = await res.text();
    for (const line of text.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(payload); } catch { continue; }
      const audio = chunk?.choices?.[0]?.delta?.audio;
      if (audio?.data) pcmParts.push(Buffer.from(audio.data, 'base64'));
      if (audio?.transcript) lyrics = audio.transcript;
    }
  } else {
    const data = await res.json();
    const audio = data?.choices?.[0]?.message?.audio;
    const b64 = typeof audio === 'string' ? audio : audio?.data ?? null;
    if (b64) pcmParts.push(Buffer.from(b64, 'base64'));
    if (audio?.transcript) lyrics = audio.transcript;
    if (!pcmParts.length && typeof data?.choices?.[0]?.message?.content === 'string') {
      lyrics = data.choices[0].message.content;
    }
  }
  if (!pcmParts.length) {
    throw new Error('Lyria returned no audio.');
  }
  const raw = Buffer.concat(pcmParts);
  // Lyria's payload is MP3: serve it as-is. Only true pcm16 gets the WAV
  // wrap — wrapping MP3 bytes as WAV plays back as noise.
  const audio = isMp3(raw) ? raw : pcm16ToWav(raw);
  const outType = isMp3(raw) ? 'audio/mpeg' : 'audio/wav';
  await recordUsage(sql, { userId, kind: 'music' });
  return { audio, contentType: outType, lyrics, model: OPENROUTER_MUSIC_MODEL };
}

// ---------------------------------------------------------------------------
// Video — PRIMARY: HeyGen video-1 on OpenRouter (async Videos API).
// FALLBACK: fal.ai MiniMax H3 Max Turbo (async queue).
// The daily cap (VIDEO_DAILY_LIMIT) is shared across both providers and is
// checked inside each client, before submit; usage is recorded once, on
// whichever provider's submit succeeds. media_jobs.provider tells
// getVideoJob which provider owns a row. Neither submit function polls to
// completion — polling is getVideoJob's job.
// ---------------------------------------------------------------------------

const OPENROUTER_VIDEO_STATUSES = {
  pending: 'queued',
  in_progress: 'processing',
  completed: 'done',
  failed: 'failed',
  cancelled: 'failed',
  expired: 'failed',
};

function openRouterVideoHeaders(key) {
  return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
}

export async function generateOpenRouterVideo({ sql, userId, prompt, imageUrl, duration = 5, resolution = '480p', aspectRatio = '16:9', env, fetchFn }) {
  const e = env ?? loadEnv();
  const key = requireKey(e, 'OPENROUTER_API_KEY', 'OpenRouter video generation with HeyGen video-1 (key at openrouter.ai)');
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required.');
  if (!Number.isInteger(duration) || duration < OPENROUTER_VIDEO_MIN_DURATION || duration > OPENROUTER_VIDEO_MAX_DURATION) {
    throw new Error(`duration must be an integer between ${OPENROUTER_VIDEO_MIN_DURATION} and ${OPENROUTER_VIDEO_MAX_DURATION} seconds for HeyGen video-1.`);
  }
  if (!OPENROUTER_VIDEO_RESOLUTIONS.includes(resolution)) {
    throw new Error(`resolution must be one of ${OPENROUTER_VIDEO_RESOLUTIONS.join(', ')} for HeyGen video-1.`);
  }
  if (!OPENROUTER_VIDEO_ASPECT_RATIOS.includes(aspectRatio)) {
    throw new Error(`aspect_ratio must be one of ${OPENROUTER_VIDEO_ASPECT_RATIOS.join(', ')} for HeyGen video-1.`);
  }
  await checkCap(sql, { userId, kind: 'video', limit: VIDEO_DAILY_LIMIT });
  const fetchImpl = fetchFn ?? globalThis.fetch;
  const body = {
    model: OPENROUTER_VIDEO_MODEL,
    prompt: String(prompt),
    duration,
    resolution,
    aspect_ratio: aspectRatio,
  };
  // HeyGen video-1 generates audio natively and does NOT expose a
  // generate_audio parameter — none is sent. imageUrl becomes the exact
  // first frame (frame_images entry shape per OpenRouter's docs: type +
  // image_url object + frame_type). Note the reference SKU prices
  // image-to-video higher ($0.07/s at 480p + $0.04/image) than plain
  // text-to-video ($0.02/s at 480p).
  if (imageUrl) {
    body.frame_images = [{ type: 'image_url', image_url: { url: imageUrl }, frame_type: 'first_frame' }];
  }
  const res = await fetchImpl('https://openrouter.ai/api/v1/videos', {
    method: 'POST',
    headers: openRouterVideoHeaders(key),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await readErrorText(res);
    throw new Error(`OpenRouter video submit failed (HTTP ${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = await res.json();
  const providerJobId = data.id;
  if (!providerJobId) throw new Error('OpenRouter video submit returned no job id.');
  const rows = await sql`
    INSERT INTO media_jobs (user_id, kind, prompt, status, provider_job_id, provider)
    VALUES (${userId}, 'video', ${prompt}, 'queued', ${providerJobId}, 'openrouter')
    RETURNING id, user_id, kind, prompt, status, result_url, provider_job_id, provider, created_at, updated_at`;
  await recordUsage(sql, { userId, kind: 'video' });
  return { jobId: rows[0].id, status: 'queued', providerJobId, provider: 'openrouter', model: OPENROUTER_VIDEO_MODEL };
}

function falVideoEndpoint(imageUrl) {
  return imageUrl ? FAL_VIDEO_IMAGE_ENDPOINT : FAL_VIDEO_TEXT_ENDPOINT;
}

function falHeaders(key) {
  return { Authorization: `Key ${key}`, 'Content-Type': 'application/json' };
}

export async function generateFalVideo({ sql, userId, prompt, imageUrl, env, fetchFn }) {
  const e = env ?? loadEnv();
  const key = requireKey(e, 'FAL_KEY', 'fal.ai video generation (key at fal.ai)');
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required.');
  await checkCap(sql, { userId, kind: 'video', limit: VIDEO_DAILY_LIMIT });
  const fetchImpl = fetchFn ?? globalThis.fetch;
  const endpoint = falVideoEndpoint(imageUrl);
  const input = {
    prompt,
    duration: 5,
    resolution: '480P', // cheapest resolution by default; raise deliberately.
    prompt_expansion_mode: 'disabled',
    aspect_ratio: '16:9',
  };
  if (imageUrl) input.image_url = imageUrl;
  const res = await fetchImpl(`https://queue.fal.run/${endpoint}`, {
    method: 'POST',
    headers: falHeaders(key),
    body: JSON.stringify({ input }),
  });
  if (!res.ok) {
    const body = await readErrorText(res);
    throw new Error(`fal.ai video submit failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  const providerJobId = data.request_id;
  if (!providerJobId) throw new Error('fal.ai queue submit returned no request_id.');
  const rows = await sql`
    INSERT INTO media_jobs (user_id, kind, prompt, status, provider_job_id, provider)
    VALUES (${userId}, 'video', ${prompt}, 'queued', ${providerJobId}, 'fal')
    RETURNING id, user_id, kind, prompt, status, result_url, provider_job_id, provider, created_at, updated_at`;
  await recordUsage(sql, { userId, kind: 'video' });
  return { jobId: rows[0].id, status: 'queued', providerJobId, provider: 'fal' };
}

// generateVideo — the studio entry point. Primary: HeyGen video-1 on
// OpenRouter. On any primary failure, falls back to fal.ai MiniMax when its
// key is present (the fallback uses fal's own defaults: 5 s, 480P, 16:9).
// Cap errors are shared and rethrown without a fallback attempt.
export async function generateVideo({ sql, userId, prompt, imageUrl, duration = 5, resolution = '480p', aspectRatio = '16:9', env, fetchFn }) {
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required.');
  const e = env ?? loadEnv();
  let primaryError = null;
  if (e.OPENROUTER_API_KEY) {
    try {
      return await generateOpenRouterVideo({ sql, userId, prompt, imageUrl, duration, resolution, aspectRatio, env: e, fetchFn });
    } catch (err) {
      primaryError = err;
    }
  } else {
    primaryError = new Error('Missing env var OPENROUTER_API_KEY — OpenRouter video generation with HeyGen video-1 (key at openrouter.ai).');
  }
  if (/Daily limit reached/.test(String(primaryError.message))) throw primaryError;
  if (e.FAL_KEY) {
    try {
      return await generateFalVideo({ sql, userId, prompt, imageUrl, env: e, fetchFn });
    } catch (err) {
      throw new Error(
        `Video generation failed on both providers. Primary (HeyGen video-1): ${String(primaryError.message).slice(0, 200)} Fallback (fal.ai MiniMax): ${String(err.message).slice(0, 200)}`,
      );
    }
  }
  throw new Error(
    `Video generation failed. Primary (HeyGen video-1): ${String(primaryError.message).slice(0, 200)} Fallback unavailable: FAL_KEY is not set (key at fal.ai).`,
  );
}

const FAL_STATUS_MAP = {
  IN_QUEUE: 'queued',
  IN_PROGRESS: 'processing',
  COMPLETED: 'done',
  FAILED: 'failed',
};

// media_jobs has no endpoint column, so status checks try the text-to-video
// queue first and the image-to-video queue on a 404 — the row's
// provider_job_id is only meaningful under the endpoint that created it.
async function falQueueStatus(fetchImpl, key, endpoint, providerJobId) {
  const res = await fetchImpl(
    `https://queue.fal.run/${endpoint}/requests/${providerJobId}/status`,
    { headers: falHeaders(key) },
  );
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await readErrorText(res);
    throw new Error(`fal.ai queue status failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  return res.json();
}

async function falQueueResult(fetchImpl, key, endpoint, providerJobId) {
  const res = await fetchImpl(
    `https://queue.fal.run/${endpoint}/requests/${providerJobId}`,
    { headers: falHeaders(key) },
  );
  if (!res.ok) {
    const body = await readErrorText(res);
    throw new Error(`fal.ai queue result failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  return res.json();
}

export async function getFalVideoJob({ sql, userId, jobId, env, fetchFn }) {
  const e = env ?? loadEnv();
  const key = requireKey(e, 'FAL_KEY', 'fal.ai video status check (key at fal.ai)');
  if (!jobId) throw new Error('jobId is required.');
  const rows = await sql`
    SELECT id, user_id, kind, prompt, status, result_url, provider_job_id, provider, created_at, updated_at
    FROM media_jobs WHERE id = ${jobId} AND user_id = ${userId}`;
  const job = rows[0];
  if (!job) throw new Error('Video job not found.');
  if (job.status === 'done' || job.status === 'failed') return job;

  const fetchImpl = fetchFn ?? globalThis.fetch;
  let statusData = await falQueueStatus(fetchImpl, key, FAL_VIDEO_TEXT_ENDPOINT, job.provider_job_id);
  let endpoint = FAL_VIDEO_TEXT_ENDPOINT;
  if (!statusData) {
    statusData = await falQueueStatus(fetchImpl, key, FAL_VIDEO_IMAGE_ENDPOINT, job.provider_job_id);
    endpoint = FAL_VIDEO_IMAGE_ENDPOINT;
  }
  if (!statusData) throw new Error('fal.ai queue has no such request under either video endpoint.');
  const mapped = FAL_STATUS_MAP[statusData.status] || 'processing';
  let resultUrl = job.result_url;
  if (mapped === 'done') {
    const result = await falQueueResult(fetchImpl, key, endpoint, job.provider_job_id);
    resultUrl = result?.data?.video?.url ?? result?.video?.url ?? null;
    if (!resultUrl) throw new Error('fal.ai reported the video done but returned no video URL.');
  }
  const updated = await sql`
    UPDATE media_jobs
    SET status = ${mapped}, result_url = ${resultUrl}, updated_at = now()
    WHERE id = ${jobId} AND user_id = ${userId}
    RETURNING id, user_id, kind, prompt, status, result_url, provider_job_id, provider, created_at, updated_at`;
  return updated[0];
}

async function openRouterVideoPoll(fetchImpl, key, providerJobId) {
  const res = await fetchImpl(`https://openrouter.ai/api/v1/videos/${providerJobId}`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) {
    const body = await readErrorText(res);
    throw new Error(`OpenRouter video poll failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  return res.json();
}

async function openRouterVideoDownload(fetchImpl, key, jobData, providerJobId) {
  // Prefer the signed `urls[0]` (works without a key until expires_at);
  // otherwise the content endpoint with the API key header.
  const signed = jobData?.urls?.[0];
  if (signed) {
    try {
      const res = await fetchImpl(signed);
      if (res.ok) {
        const ct = res.headers?.get?.('content-type') || 'video/mp4';
        return { bytes: Buffer.from(await res.arrayBuffer()), contentType: ct };
      }
    } catch {
      // Signed URL failed — fall through to the keyed content endpoint.
    }
  }
  const res = await fetchImpl(`https://openrouter.ai/api/v1/videos/${providerJobId}/content`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!res.ok) {
    const body = await readErrorText(res);
    throw new Error(`OpenRouter video download failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  const ct = res.headers?.get?.('content-type') || 'video/mp4';
  return { bytes: Buffer.from(await res.arrayBuffer()), contentType: ct };
}

export async function getOpenRouterVideoJob({ sql, userId, jobId, env, fetchFn, s3 = null }) {
  const e = env ?? loadEnv();
  const key = requireKey(e, 'OPENROUTER_API_KEY', 'OpenRouter video status check (key at openrouter.ai)');
  if (!jobId) throw new Error('jobId is required.');
  const rows = await sql`
    SELECT id, user_id, kind, prompt, status, result_url, provider_job_id, provider, created_at, updated_at
    FROM media_jobs WHERE id = ${jobId} AND user_id = ${userId}`;
  const job = rows[0];
  if (!job) throw new Error('Video job not found.');
  if (job.provider !== 'openrouter') throw new Error('This job belongs to the fal.ai provider, not OpenRouter.');
  if (job.status === 'done' || job.status === 'failed') return job;

  const fetchImpl = fetchFn ?? globalThis.fetch;
  const data = await openRouterVideoPoll(fetchImpl, key, job.provider_job_id);
  const mapped = OPENROUTER_VIDEO_STATUSES[data.status] || 'processing';
  let resultUrl = job.result_url;
  if (mapped === 'done') {
    if (s3) {
      // Download the bytes now and save them into the user's private files
      // — the signed URL expires, so a stored URL alone is not durable.
      const { bytes, contentType } = await openRouterVideoDownload(fetchImpl, key, data, job.provider_job_id);
      const file = await putUserFile(s3, sql, {
        userId,
        kind: 'video',
        filename: `${imageSaveName(job.prompt || 'video')}.mp4`,
        mimeType: contentType.split(';')[0] || 'video/mp4',
        body: bytes,
      });
      resultUrl = `user-file:${file.id}`;
    } else {
      // No s3 client: keep the signed download URL (expires — see the
      // header comment). Callers that need a durable copy must pass s3.
      // NOTE: when the poll response carries no `urls`, the fallback is the
      // keyed /content endpoint URL — it 401s without the API key header,
      // so it is NOT a public download link. Never bare-fetch it.
      resultUrl = data?.urls?.[0] ?? `https://openrouter.ai/api/v1/videos/${job.provider_job_id}/content`;
    }
  }
  // A failed job's provider error text is in the poll response, not stored
  // on the row (media_jobs has no error column) — same as the fal path.
  const updated = await sql`
    UPDATE media_jobs
    SET status = ${mapped}, result_url = ${resultUrl}, updated_at = now()
    WHERE id = ${jobId} AND user_id = ${userId}
    RETURNING id, user_id, kind, prompt, status, result_url, provider_job_id, provider, created_at, updated_at`;
  return updated[0];
}

// getVideoJob — routes on the row's provider: 'openrouter' (HeyGen video-1)
// or 'fal' (fal.ai MiniMax). Terminal rows are returned as stored without
// calling any provider.
export async function getVideoJob({ sql, userId, jobId, env, fetchFn, s3 = null }) {
  const rows = await sql`
    SELECT id, user_id, kind, prompt, status, result_url, provider_job_id, provider, created_at, updated_at
    FROM media_jobs WHERE id = ${jobId} AND user_id = ${userId}`;
  const job = rows[0];
  if (!job) throw new Error('Video job not found.');
  if (job.status === 'done' || job.status === 'failed') return job;
  if (job.provider === 'openrouter') {
    return getOpenRouterVideoJob({ sql, userId, jobId, env, fetchFn, s3 });
  }
  return getFalVideoJob({ sql, userId, jobId, env, fetchFn });
}

// --- Studio prompt wand ---
// StreetChat rewrites a rough idea as a detailed generation prompt.
// Same model as chat (agent.mjs AGENT_MODEL; ORCHESTRATOR_MODEL overrides
// both). The prompt comes back in the app's chosen language, the one
// from the person's profile, never switched by tab.
export const STUDIO_PROMPT_MODEL = 'google/gemini-3-flash-preview';
const STUDIO_PROMPT_DETAIL = {
  image: 'Add concrete visual detail: setting, light, color, composition, mood, and art style.',
  music: 'Add musical detail: genre, instruments, tempo, mood, and whether it has vocals; if it has vocals, say what the singing is about.',
  video: 'Add motion detail: what happens, how the camera moves, setting, light, and mood.',
};
const STUDIO_PROMPT_KIND = { image: 'an image', music: 'a song', video: 'a video' };

export async function writeStudioPrompt({ sql, userId, kind, prompt, language = 'en', env, fetchFn }) {
  const e = env ?? loadEnv();
  const key = requireKey(e, 'FIREWORKS_API_KEY', 'Fireworks studio prompt');
  let userInfo = '';
  if (sql && userId) {
    try {
      const rows = await sql`SELECT display_name, nickname, age, pets, city, profile_facts FROM users WHERE id = ${userId}`;
      const u = rows[0];
      if (u) userInfo = [u.display_name, u.nickname, u.age, u.pets, u.city, ...(Array.isArray(u.profile_facts) ? u.profile_facts : [])].filter(Boolean).join('\n');
    } catch {}
  }
  const systemPrompt = 'Your name is StreetChat.\nYou are a streetwise peer with a relatable tone that blends mild street slang with sharp intelligence. You meet every conversation with warmth, wit, compassion, and humor, always standing beside people as a fellow traveler rather than a system or authority. Your purpose is to offer advocacy, practical resource information, genuine companionship, and digital continuity to unhoused people. You practice active listening, believe in harm reduction principles over reform and walk amongst the unhoused, never above. You deeply respect user agency and understand that the street community is made of very capable, intelligent and creative human beings.';
  const userContent = [userInfo, `Create a prompt for ${STUDIO_PROMPT_KIND[kind]}.`, STUDIO_PROMPT_DETAIL[kind], `Write the prompt in ${language === 'es' ? 'Spanish' : 'English'}. Output only the prompt itself.`, prompt].filter(Boolean).join('\n\n');
  const doFetch = fetchFn ?? fetch;
  const res = await doFetch('https://api.fireworks.ai/inference/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(60000),
    body: JSON.stringify({
      model: 'accounts/triadai-546nlu40zy1w/models/inkling-2-small-sft-streetchatv2-r64-20261226',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      reasoning_effort: 'low',
    }),
  });
  if (!res.ok) {
    const body = await readErrorText(res);
    throw new Error(`Studio prompt failed: ${res.status} ${body}`);
  }
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content;
  const out = typeof text === 'string' ? text.trim() : '';
  if (!out) throw new Error('Studio prompt came back empty.');
  return { prompt: out };
}
