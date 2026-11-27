// Tests for piece 5 (media.mjs) against the real Neon DB.
// - (a) Missing-key errors name the exact env var, for all keyed clients
//       (Groq, OpenRouter TTS/image/video, Gemini, fal, Pollinations).
// - (b) Music + video + image caps: seeded usage rows -> cap error, stubbed
//       fetch must NOT be called.
// - (c) Pollinations: a REAL GET to the image URL, only if
//       POLLINATIONS_API_KEY is present; otherwise SKIP (not FAIL).
// - (d) media_jobs row creation + status read-back with a stubbed fal submit.
// - (e) Groq + OpenRouter live tests ONLY if their keys are present in env;
//       otherwise SKIP, not FAIL.
// - (f) OpenRouter primaries, stubbed: Meta Muse Image request shape +
//       b64 decode + save-to-user-files; HeyGen video-1 submit shape,
//       poll transitions, completion download + save; dispatcher fallbacks
//       (primary 402 -> Pollinations/fal; no keys -> names OPENROUTER_API_KEY).
// - (g) LIVE (only if OPENROUTER_API_KEY is present): ONE real Muse image
//       ($0.01) and ONE real 5 s 480p HeyGen video-1 clip ($0.10), polled
//       up to 5 minutes. The video is saved to the user's private files
//       via the real S3 client, read back and checked for MP4 bytes, then
//       deleted — a bare fetch of result_url is NOT the check, because the
//       no-s3 fallback URL is the keyed /content endpoint (401 without a key).
// NEVER calls generateSong live (it spends money: $0.08/song).
// Never prints a secret. Cleanup deletes all test rows + the test user and
// verifies 0 remain.
import { neon } from '@neondatabase/serverless';
import { loadEnv } from './env.mjs';
import { registerUser } from './auth.mjs';
import {
  transcribeAudio,
  synthesizeSpeech,
  generateImage,
  generateOpenRouterImage,
  generatePollinationsImage,
  generateSong,
  generateVideo,
  generateOpenRouterVideo,
  getVideoJob,
  getUsage,
  pollinationsImageUrl,
  OPENROUTER_IMAGE_MODEL,
  OPENROUTER_VIDEO_MODEL,
  IMAGE_DAILY_LIMIT,
} from './media.mjs';
import { createS3Client } from './s3client.mjs';
import { getUserFile, deleteUserFile } from './storage.mjs';

const env = loadEnv();
const sql = neon(env.DATABASE_URL);

let pass = 0;
let fail = 0;
let skip = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}
function skipped(name, why) {
  skip++;
  console.log('SKIP', name, '-', why);
}

// Minimal valid WAV: 0.25s of silence, 16kHz mono 16-bit PCM.
function silentWav() {
  const samples = 4000;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
}

const EMPTY_ENV = {}; // no keys at all — missing-key tests use this.
const FAKE_KEY_ENV = (name) => ({ [name]: 'test-fake-key-never-real' });

let userId = null;
try {
  // Clean slate, then one test user.
  await sql`DELETE FROM media_usage WHERE user_id IN (SELECT id FROM users WHERE username LIKE 'test media%')`;
  await sql`DELETE FROM media_jobs WHERE user_id IN (SELECT id FROM users WHERE username LIKE 'test media%')`;
  await sql`DELETE FROM users WHERE username LIKE 'test media%'`;
  const r = await registerUser(sql, { firstName: 'Test', lastName: 'Media', phrase: 'media test phrase', termsAccepted: true });
  if (!r.ok) throw new Error(`could not create test user: ${r.error}`);
  userId = r.user.id;
  console.log('test user:', r.user.username, userId);

  // --- (a) Missing-key errors name the exact env var ---------------------
  async function expectMissingKey(name, varName, fn) {
    try {
      await fn();
      check(name, false, 'no error thrown');
    } catch (e) {
      check(name, String(e.message).includes(varName), `error was: ${String(e.message).slice(0, 160)}`);
    }
  }
  await expectMissingKey('groq missing key names GROQ_API_KEY', 'GROQ_API_KEY', () =>
    transcribeAudio({ sql, userId, audioBuffer: silentWav(), mimeType: 'audio/wav', filename: 't.wav', env: EMPTY_ENV }));
  await expectMissingKey('openrouter missing key names OPENROUTER_API_KEY', 'OPENROUTER_API_KEY', () =>
    synthesizeSpeech({ sql, userId, text: 'hello', env: EMPTY_ENV }));
  await expectMissingKey('gemini missing key names GEMINI_API_KEY', 'GEMINI_API_KEY', () =>
    generateSong({ sql, userId, prompt: 'a test song', env: EMPTY_ENV }));
  await expectMissingKey('fal missing key names FAL_KEY', 'FAL_KEY', () =>
    generateVideo({ sql, userId, prompt: 'a test clip', env: EMPTY_ENV }));
  // Pollinations is a keyed client since its 2026-11-27 API change:
  // anonymous generation now returns 401 UNAUTHORIZED.
  await expectMissingKey('pollinations missing key names POLLINATIONS_API_KEY', 'POLLINATIONS_API_KEY', () =>
    generatePollinationsImage({ sql, userId, prompt: 'a test image', env: EMPTY_ENV }));
  // OpenRouter primaries name the same key (it covers TTS + image + video).
  await expectMissingKey('muse image missing key names OPENROUTER_API_KEY', 'OPENROUTER_API_KEY', () =>
    generateOpenRouterImage({ sql, userId, prompt: 'a test image', env: EMPTY_ENV }));
  await expectMissingKey('heygen video missing key names OPENROUTER_API_KEY', 'OPENROUTER_API_KEY', () =>
    generateOpenRouterVideo({ sql, userId, prompt: 'a test clip', env: EMPTY_ENV }));
  // The dispatchers name the primary key when no provider key is present.
  await expectMissingKey('generateImage with no keys names OPENROUTER_API_KEY', 'OPENROUTER_API_KEY', () =>
    generateImage({ sql, userId, prompt: 'a test image', env: EMPTY_ENV }));
  await expectMissingKey('generateVideo with no keys names OPENROUTER_API_KEY', 'OPENROUTER_API_KEY', () =>
    generateVideo({ sql, userId, prompt: 'a test clip', env: EMPTY_ENV }));

  // --- Voice 1 / Voice 2 + language (stubbed OpenRouter) ------------------
  // NOTE: the provider voice IDs asserted here are internal-only. They must
  // never appear in a response, error, or log — only in media.mjs's mapping
  // (and this test, which verifies that mapping). The caller and the UI only
  // ever see "voice1"/"voice2" and "en"/"es".
  const fakeTtsAudio = Buffer.from([0, 1, 2, 3, 4, 5]);
  const ttsRequests = [];
  const stubTtsFetch = async (url, opts = {}) => {
    const body = JSON.parse(opts.body);
    ttsRequests.push(body);
    return {
      ok: true, status: 200,
      headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/pcm' : null) },
      arrayBuffer: async () => fakeTtsAudio,
      text: async () => '',
    };
  };
  const ttsEnv = FAKE_KEY_ENV('OPENROUTER_API_KEY');
  const ttsBefore = await getUsage(sql, { userId, kind: 'tts' });
  const s1 = await synthesizeSpeech({ sql, userId, text: 'Hello.', env: ttsEnv, fetchFn: stubTtsFetch });
  check('tts default is Voice 1, English, primary model',
    ttsRequests[0]?.model === 'heygen/heygen-voice-1-turbo:free' && ttsRequests[0]?.voice === 'vincent' && ttsRequests[0]?.language === 'en',
    JSON.stringify(ttsRequests[0]));
  check('tts return uses public labels only',
    s1.voice === 'voice1' && s1.language === 'en' && s1.audio.equals(fakeTtsAudio)
    && !JSON.stringify(s1).toLowerCase().includes('vincent') && !JSON.stringify(s1).toLowerCase().includes('noelle'),
    JSON.stringify({ voice: s1.voice, language: s1.language, model: s1.model }));
  const s2 = await synthesizeSpeech({ sql, userId, text: 'Hola, ¿cómo estás?', voice: 'voice2', language: 'es', env: ttsEnv, fetchFn: stubTtsFetch });
  check('tts Voice 2 + Spanish sends second voice id + language es',
    ttsRequests[1]?.voice === 'noelle' && ttsRequests[1]?.language === 'es' && s2.voice === 'voice2' && s2.language === 'es',
    JSON.stringify(ttsRequests[1]));
  check('tts voice toggle and language work together (voice differs, language differs)',
    ttsRequests[0]?.voice !== ttsRequests[1]?.voice && ttsRequests[0]?.language !== ttsRequests[1]?.language);
  check('tts usage recorded per successful call',
    (await getUsage(sql, { userId, kind: 'tts' })) === ttsBefore + 2);
  try {
    await synthesizeSpeech({ sql, userId, text: 'Hello.', voice: 'voice3', env: ttsEnv, fetchFn: stubTtsFetch });
    check('tts invalid voice throws', false, 'no error thrown');
  } catch (e) {
    check('tts invalid voice throws naming only Voice 1 / Voice 2',
      /voice1/.test(e.message) && !e.message.toLowerCase().includes('vincent') && !e.message.toLowerCase().includes('noelle'),
      e.message);
  }
  try {
    await synthesizeSpeech({ sql, userId, text: 'Hello.', language: 'fr', env: ttsEnv, fetchFn: stubTtsFetch });
    check('tts invalid language throws', false, 'no error thrown');
  } catch (e) {
    check('tts invalid language throws (en/es only)', /"en" or "es"/.test(e.message), e.message);
  }
  // Fallback path: HeyGen free 404 -> paid 404 -> Fish Audio succeeds.
  // The Fish request must NOT carry the HeyGen voice id or language.
  const fallbackRequests = [];
  const stubFallbackFetch = async (url, opts = {}) => {
    const body = JSON.parse(opts.body);
    fallbackRequests.push(body);
    if (body.model === 'fish-audio/s2.1-pro-free') {
      return {
        ok: true, status: 200,
        headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : null) },
        arrayBuffer: async () => fakeTtsAudio, text: async () => '',
      };
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'model not found' } }), arrayBuffer: async () => Buffer.alloc(0) };
  };
  const s3 = await synthesizeSpeech({ sql, userId, text: 'Hello.', voice: 'voice2', language: 'es', env: ttsEnv, fetchFn: stubFallbackFetch });
  check('tts falls back to Fish Audio after HeyGen unavailable',
    s3.model === 'fish-audio/s2.1-pro-free' && fallbackRequests.length === 3, JSON.stringify(fallbackRequests.map((b) => b.model)));
  check('tts Fish fallback request carries no HeyGen voice id or language',
    !('voice' in (fallbackRequests[2] || {})) && !('language' in (fallbackRequests[2] || {})),
    JSON.stringify(fallbackRequests[2]));
  check('tts fallback return still uses public labels',
    s3.voice === 'voice2' && s3.language === 'es' && !JSON.stringify(s3).toLowerCase().includes('noelle'));

  // --- (f) OpenRouter Muse Image, stubbed ---------------------------------
  // 1x1 transparent PNG bytes (base64) — the stub returns them as b64_json.
  const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const tinyPng = Buffer.from(tinyPngB64, 'base64');
  const museRequests = [];
  const stubMuseFetch = async (url, opts = {}) => {
    const body = JSON.parse(opts.body);
    museRequests.push({ url, body });
    return {
      ok: true, status: 200,
      json: async () => ({ data: [{ b64_json: tinyPngB64 }], usage: { cost: 0.01 } }),
      text: async () => '',
    };
  };
  const orEnv = FAKE_KEY_ENV('OPENROUTER_API_KEY');
  const imgBefore = await getUsage(sql, { userId, kind: 'image' });
  const museImg = await generateOpenRouterImage({ sql, userId, prompt: 'a small red door', env: orEnv, fetchFn: stubMuseFetch });
  check('muse image posts to /api/v1/images with meta/muse-image + aspect_ratio + output_format + n=1',
    museRequests[0]?.url === 'https://openrouter.ai/api/v1/images'
    && museRequests[0]?.body?.model === 'meta/muse-image'
    && museRequests[0]?.body?.aspect_ratio === '1:1'
    && museRequests[0]?.body?.output_format === 'png'
    && museRequests[0]?.body?.n === 1
    && museRequests[0]?.body?.prompt === 'a small red door',
    JSON.stringify(museRequests[0]));
  check('muse image model id is meta/muse-image',
    OPENROUTER_IMAGE_MODEL === 'meta/muse-image' && museImg.model === 'meta/muse-image');
  check('muse image returns decodable PNG bytes',
    Buffer.from(museImg.imageBase64, 'base64').equals(tinyPng)
    && tinyPng[0] === 0x89 && tinyPng[1] === 0x50 && tinyPng[2] === 0x4e && tinyPng[3] === 0x47,
    `bytes=${Buffer.from(museImg.imageBase64 || '', 'base64').length}`);
  check('muse image usage recorded', (await getUsage(sql, { userId, kind: 'image' })) === imgBefore + 1);
  try {
    await generateOpenRouterImage({ sql, userId, prompt: 'x', aspectRatio: '3:2', env: orEnv, fetchFn: stubMuseFetch });
    check('muse image rejects unsupported aspect ratio', false, 'no error thrown');
  } catch (e) {
    check('muse image rejects unsupported aspect ratio', /aspectRatio must be one of/.test(e.message), e.message);
  }
  // saveToFiles with a stub s3 client: the file row lands in user_files.
  const stubS3 = {
    putObject: async () => {},
    deleteObject: async () => {},
    getObject: async () => null,
  };
  const savedImg = await generateOpenRouterImage({ sql, userId, prompt: 'a small red door', saveToFiles: true, s3: stubS3, env: orEnv, fetchFn: stubMuseFetch });
  check('muse image saveToFiles returns a user_files row',
    !!savedImg.file?.id && savedImg.file.kind === 'image', JSON.stringify(savedImg.file));
  const savedRows = await sql`SELECT kind, filename FROM user_files WHERE id = ${savedImg.file.id} AND user_id = ${userId}`;
  check('muse image file row is in user_files as kind image',
    savedRows[0]?.kind === 'image', JSON.stringify(savedRows[0]));
  // Dispatcher fallback: primary 402 -> Pollinations stub succeeds.
  const stubFallbackImageFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u === 'https://openrouter.ai/api/v1/images') {
      return { ok: false, status: 402, text: async () => JSON.stringify({ error: { message: 'insufficient credits' } }), arrayBuffer: async () => Buffer.alloc(0) };
    }
    if (u.startsWith('https://gen.pollinations.ai/image/')) {
      return {
        ok: true, status: 200,
        headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'image/png' : null) },
        arrayBuffer: async () => tinyPng, text: async () => '',
      };
    }
    throw new Error(`unexpected stub fetch: ${u}`);
  };
  const bothKeysEnv = { OPENROUTER_API_KEY: 'test-fake-key-never-real', POLLINATIONS_API_KEY: 'test-fake-key-never-real' };
  const fbImg = await generateImage({ sql, userId, prompt: 'a blue bicycle', width: 512, height: 512, env: bothKeysEnv, fetchFn: stubFallbackImageFetch });
  check('generateImage falls back to Pollinations after primary 402',
    fbImg.model === 'pollinations-flux' && typeof fbImg.url === 'string' && fbImg.url.startsWith('https://gen.pollinations.ai/image/'),
    JSON.stringify(fbImg).slice(0, 200));
  // Dispatcher with only the Pollinations key goes straight to the fallback.
  const polOnly = await generateImage({ sql, userId, prompt: 'a blue bicycle', width: 512, height: 512, env: FAKE_KEY_ENV('POLLINATIONS_API_KEY'), fetchFn: stubFallbackImageFetch });
  check('generateImage with only POLLINATIONS_API_KEY uses Pollinations',
    polOnly.model === 'pollinations-flux', JSON.stringify(polOnly).slice(0, 160));

  // --- (b) Caps: music + video + image, stubbed fetch must never be called -
  async function expectCap(name, kind, fn, limit = 2) {
    let fetchCalled = false;
    const throwingFetch = async () => { fetchCalled = true; throw new Error('FETCH_CALLED — cap did not stop the call'); };
    try {
      await fn(throwingFetch);
      check(name, false, 'no error thrown');
    } catch (e) {
      check(name, String(e.message).includes(`Daily limit reached for ${kind} (${limit}/day)`) && !fetchCalled,
        `error: ${String(e.message).slice(0, 160)}; fetchCalled=${fetchCalled}`);
    }
  }
  // Seed 2 usage rows for today.
  await sql`INSERT INTO media_usage (user_id, kind, day, count) VALUES (${userId}, 'music', CURRENT_DATE, 2)`;
  await sql`INSERT INTO media_usage (user_id, kind, day, count) VALUES (${userId}, 'video', CURRENT_DATE, 2)`;
  check('seeded music usage reads back as 2', (await getUsage(sql, { userId, kind: 'music' })) === 2);
  check('seeded video usage reads back as 2', (await getUsage(sql, { userId, kind: 'video' })) === 2);
  await expectCap('music cap blocks 3rd song, no fetch', 'music', (f) =>
    generateSong({ sql, userId, prompt: 'a test song', env: FAKE_KEY_ENV('GEMINI_API_KEY'), fetchFn: f }));
  await expectCap('video cap blocks 3rd clip, no fetch', 'video', (f) =>
    generateVideo({ sql, userId, prompt: 'a test clip', env: FAKE_KEY_ENV('FAL_KEY'), fetchFn: f }));
  // Image cap is 10/day (IMAGE_DAILY_LIMIT) — shared across both providers.
  await sql`INSERT INTO media_usage (user_id, kind, day, count) VALUES (${userId}, 'image', CURRENT_DATE, 10) ON CONFLICT (user_id, kind, day) DO UPDATE SET count = 10`;
  check('seeded image usage reads back as 10', (await getUsage(sql, { userId, kind: 'image' })) === 10);
  await expectCap('image cap blocks 11th image on the primary, no fetch', 'image', (f) =>
    generateOpenRouterImage({ sql, userId, prompt: 'a test image', env: FAKE_KEY_ENV('OPENROUTER_API_KEY'), fetchFn: f }), IMAGE_DAILY_LIMIT);
  await expectCap('image cap blocks 11th image on the fallback too, no fetch', 'image', (f) =>
    generatePollinationsImage({ sql, userId, prompt: 'a test image', env: FAKE_KEY_ENV('POLLINATIONS_API_KEY'), fetchFn: f }), IMAGE_DAILY_LIMIT);
  // Clear the seeded image usage so later image tests can proceed.
  await sql`DELETE FROM media_usage WHERE user_id = ${userId} AND kind = 'image'`;

  // --- (d) media_jobs row creation + status read-back (stubbed fal) -------
  // Clear the seeded video usage so the submit can proceed.
  await sql`DELETE FROM media_usage WHERE user_id = ${userId} AND kind = 'video'`;
  const stubFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://queue.fal.run/') && opts.method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ request_id: 'stub-request-123' }) };
    }
    if (u.includes('/status')) {
      return { ok: true, status: 200, json: async () => ({ status: 'COMPLETED' }) };
    }
    if (u.startsWith('https://queue.fal.run/')) {
      return { ok: true, status: 200, json: async () => ({ data: { video: { url: 'https://example.com/clip.mp4' } } }) };
    }
    throw new Error(`unexpected stub fetch: ${u}`);
  };
  const submitted = await generateVideo({
    sql, userId, prompt: 'a stubbed test clip', env: FAKE_KEY_ENV('FAL_KEY'), fetchFn: stubFetch,
  });
  check('generateVideo returns queued job', submitted.status === 'queued' && !!submitted.jobId && submitted.providerJobId === 'stub-request-123',
    JSON.stringify(submitted));
  const jobRows = await sql`SELECT status, provider_job_id FROM media_jobs WHERE id = ${submitted.jobId}`;
  check('media_jobs row created queued with provider id',
    jobRows[0]?.status === 'queued' && jobRows[0]?.provider_job_id === 'stub-request-123',
    JSON.stringify(jobRows[0]));
  check('video usage recorded only on submit', (await getUsage(sql, { userId, kind: 'video' })) === 1);
  const done = await getVideoJob({ sql, userId, jobId: submitted.jobId, env: FAKE_KEY_ENV('FAL_KEY'), fetchFn: stubFetch });
  check('getVideoJob reads back done with result URL',
    done.status === 'done' && done.result_url === 'https://example.com/clip.mp4', JSON.stringify(done));
  const doneAgain = await getVideoJob({ sql, userId, jobId: submitted.jobId, env: FAKE_KEY_ENV('FAL_KEY'), fetchFn: stubFetch });
  check('getVideoJob returns stored done row without re-calling fal',
    doneAgain.status === 'done' && doneAgain.result_url === 'https://example.com/clip.mp4');

  // --- (f) HeyGen video-1 on OpenRouter, stubbed ---------------------------
  // Minimal fake MP4: 4-byte size + 'ftyp' box marker.
  const fakeMp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(64, 0)]);
  let orSubmitBody = null;
  function makeOrVideoStub() {
    let polls = 0;
    return async (url, opts = {}) => {
      const u = String(url);
      if (u === 'https://openrouter.ai/api/v1/videos' && opts.method === 'POST') {
        orSubmitBody = JSON.parse(opts.body);
        return { ok: true, status: 202, json: async () => ({ id: 'or-job-1', polling_url: 'https://openrouter.ai/api/v1/videos/or-job-1', status: 'pending' }), text: async () => '' };
      }
      if (u === 'https://openrouter.ai/api/v1/videos/or-job-1') {
        polls++;
        if (polls === 1) return { ok: true, status: 200, json: async () => ({ id: 'or-job-1', status: 'in_progress' }), text: async () => '' };
        return { ok: true, status: 200, json: async () => ({ id: 'or-job-1', status: 'completed', urls: ['https://example.com/signed-video.mp4'], expires_at: '2099-01-01T00:00:00Z' }), text: async () => '' };
      }
      if (u === 'https://example.com/signed-video.mp4') {
        return { ok: true, status: 200, headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'video/mp4' : null) }, arrayBuffer: async () => fakeMp4, text: async () => '' };
      }
      throw new Error(`unexpected stub fetch: ${u}`);
    };
  }
  // Video usage is capped at 2/day and earlier tests already recorded some;
  // reset it before each submit test below so the cap never masks the test.
  async function resetVideoUsage() {
    await sql`DELETE FROM media_usage WHERE user_id = ${userId} AND kind = 'video'`;
  }
  try {
    await generateOpenRouterVideo({ sql, userId, prompt: 'x', duration: 3, env: orEnv, fetchFn: makeOrVideoStub() });
    check('heygen video rejects duration below 5s', false, 'no error thrown');
  } catch (e) {
    check('heygen video rejects duration below 5s', /between 5 and 30/.test(e.message), e.message);
  }
  try {
    await generateOpenRouterVideo({ sql, userId, prompt: 'x', resolution: '720p', env: orEnv, fetchFn: makeOrVideoStub() });
    check('heygen video rejects unsupported resolution', false, 'no error thrown');
  } catch (e) {
    check('heygen video rejects unsupported resolution', /resolution must be one of/.test(e.message), e.message);
  }
  await resetVideoUsage();
  const orStub1 = makeOrVideoStub();
  const orSubmitted = await generateOpenRouterVideo({ sql, userId, prompt: 'a slow push-in on a neon sign', env: orEnv, fetchFn: orStub1 });
  check('heygen video posts to /api/v1/videos with the right shape',
    orSubmitBody?.model === 'heygen/heygen-video-1'
    && orSubmitBody?.prompt === 'a slow push-in on a neon sign'
    && orSubmitBody?.duration === 5
    && orSubmitBody?.resolution === '480p'
    && orSubmitBody?.aspect_ratio === '16:9'
    && !('generate_audio' in (orSubmitBody || {})),
    JSON.stringify(orSubmitBody));
  check('heygen video model id is heygen/heygen-video-1',
    OPENROUTER_VIDEO_MODEL === 'heygen/heygen-video-1' && orSubmitted.model === 'heygen/heygen-video-1');
  check('heygen video submit returns queued openrouter job',
    orSubmitted.status === 'queued' && orSubmitted.provider === 'openrouter' && orSubmitted.providerJobId === 'or-job-1' && !!orSubmitted.jobId,
    JSON.stringify(orSubmitted));
  const orRow = await sql`SELECT status, provider, provider_job_id FROM media_jobs WHERE id = ${orSubmitted.jobId}`;
  check('media_jobs row is openrouter + queued',
    orRow[0]?.status === 'queued' && orRow[0]?.provider === 'openrouter' && orRow[0]?.provider_job_id === 'or-job-1',
    JSON.stringify(orRow[0]));
  check('heygen video usage recorded on submit', (await getUsage(sql, { userId, kind: 'video' })) === 1);
  const orPoll1 = await getVideoJob({ sql, userId, jobId: orSubmitted.jobId, env: orEnv, fetchFn: orStub1 });
  check('getVideoJob routes openrouter job: in_progress -> processing',
    orPoll1.status === 'processing' && orPoll1.provider === 'openrouter', JSON.stringify(orPoll1));
  const orDone = await getVideoJob({ sql, userId, jobId: orSubmitted.jobId, env: orEnv, fetchFn: orStub1 });
  check('getVideoJob without s3 keeps the signed download URL on completion',
    orDone.status === 'done' && orDone.result_url === 'https://example.com/signed-video.mp4', JSON.stringify(orDone));
  const orDoneAgain = await getVideoJob({ sql, userId, jobId: orSubmitted.jobId, env: orEnv, fetchFn: async () => { throw new Error('FETCH_CALLED — done row must not re-poll'); } });
  check('getVideoJob returns stored done row without re-polling',
    orDoneAgain.status === 'done' && orDoneAgain.result_url === 'https://example.com/signed-video.mp4');
  // Second job: completion WITH an s3 client saves the bytes to user files.
  await resetVideoUsage();
  const orStub2 = makeOrVideoStub();
  const orSubmitted2 = await generateOpenRouterVideo({ sql, userId, prompt: 'rain on a window at night', env: orEnv, fetchFn: orStub2 });
  await getVideoJob({ sql, userId, jobId: orSubmitted2.jobId, env: orEnv, fetchFn: orStub2 });
  const orDone2 = await getVideoJob({ sql, userId, jobId: orSubmitted2.jobId, env: orEnv, fetchFn: orStub2, s3: stubS3 });
  check('getVideoJob with s3 saves the completed video to user files',
    orDone2.status === 'done' && typeof orDone2.result_url === 'string' && orDone2.result_url.startsWith('user-file:'),
    JSON.stringify(orDone2));
  const videoFileId = orDone2.result_url.slice('user-file:'.length);
  const videoRows = await sql`SELECT kind, filename, mime_type FROM user_files WHERE id = ${videoFileId} AND user_id = ${userId}`;
  check('saved video row is in user_files as kind video',
    videoRows[0]?.kind === 'video' && videoRows[0]?.mime_type === 'video/mp4', JSON.stringify(videoRows[0]));
  // Dispatcher fallback: primary 402 -> fal stub succeeds.
  await resetVideoUsage();
  const stubVideoFallbackFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u === 'https://openrouter.ai/api/v1/videos') {
      return { ok: false, status: 402, text: async () => JSON.stringify({ error: { message: 'insufficient credits' } }), arrayBuffer: async () => Buffer.alloc(0) };
    }
    if (u.startsWith('https://queue.fal.run/') && opts.method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ request_id: 'stub-fallback-456' }) };
    }
    throw new Error(`unexpected stub fetch: ${u}`);
  };
  const fbVideo = await generateVideo({ sql, userId, prompt: 'a fallback clip', env: { OPENROUTER_API_KEY: 'test-fake-key-never-real', FAL_KEY: 'test-fake-key-never-real' }, fetchFn: stubVideoFallbackFetch });
  check('generateVideo falls back to fal.ai after primary 402',
    fbVideo.provider === 'fal' && fbVideo.providerJobId === 'stub-fallback-456', JSON.stringify(fbVideo));

  // saveToFiles without an s3 client must fail clearly, not pretend to save.
  try {
    await generateImage({ sql, userId, prompt: 'a red door', width: 256, height: 256, saveToFiles: true, s3: null, env: FAKE_KEY_ENV('POLLINATIONS_API_KEY') });
    check('saveToFiles without s3 throws', false, 'no error thrown');
  } catch (e) {
    check('saveToFiles without s3 throws', /no s3 client/i.test(String(e.message)), String(e.message).slice(0, 160));
  }

  // --- (c) Pollinations: REAL GET, only if a key is present ---------------
  // Verified live 2026-11-27: anonymous GETs now return 401 UNAUTHORIZED
  // ("A valid API key is required. Get one at enter.pollinations.ai/keys"),
  // so without POLLINATIONS_API_KEY the live check is a SKIP, not a FAIL.
  if (env.POLLINATIONS_API_KEY) {
    try {
      const url = pollinationsImageUrl('a small red door in a garden wall', { width: 256, height: 256 });
      const res = await fetch(url, { headers: { Authorization: `Bearer ${env.POLLINATIONS_API_KEY}` } });
      const ct = res.headers.get('content-type') || '';
      check('pollinations real GET returns 200 + image/*', res.status === 200 && ct.startsWith('image/'),
        `status=${res.status} content-type=${ct}`);
      if (res.status === 200 && ct.startsWith('image/')) {
        await res.arrayBuffer(); // drain so the connection closes cleanly.
        const img = await generatePollinationsImage({ sql, userId, prompt: 'a small red door in a garden wall', width: 256, height: 256 });
        check('generatePollinationsImage returns pollinations url', img.url === url && img.width === 256 && img.height === 256,
          JSON.stringify(img).slice(0, 200));
        check('pollinations usage recorded', (await getUsage(sql, { userId, kind: 'image' })) === 1);
      }
    } catch (e) {
      check('pollinations real GET returns 200 + image/*', false, String(e.message).slice(0, 200));
    }
  } else {
    skipped('pollinations live image GET', 'POLLINATIONS_API_KEY not in .env.local — Pollinations now requires a key (anonymous GET returns 401 UNAUTHORIZED, verified live 2026-11-27)');
  }

  // --- (e) Live Groq + OpenRouter tests ONLY if keys are present ----------
  if (env.GROQ_API_KEY) {
    try {
      const t = await transcribeAudio({ sql, userId, audioBuffer: silentWav(), mimeType: 'audio/wav', filename: 'silence.wav' });
      check('groq live transcription returns text', typeof t.text === 'string', JSON.stringify(t).slice(0, 120));
    } catch (e) {
      check('groq live transcription returns text', false, String(e.message).slice(0, 200));
    }
  } else {
    skipped('groq live transcription', 'GROQ_API_KEY not in .env.local');
  }
  if (env.OPENROUTER_API_KEY) {
    try {
      const s = await synthesizeSpeech({ sql, userId, text: 'Hello from StreetChat.' });
      check('openrouter live TTS returns audio', Buffer.isBuffer(s.audio) && s.audio.length > 0 && !!s.model,
        `model=${s.model} bytes=${s.audio?.length} contentType=${s.contentType}`);
    } catch (e) {
      check('openrouter live TTS returns audio', false, String(e.message).slice(0, 200));
    }
  } else {
    skipped('openrouter live TTS', 'OPENROUTER_API_KEY not in .env.local');
  }

  // --- (g) LIVE OpenRouter primaries (only if OPENROUTER_API_KEY present) --
  // ONE real Muse image ($0.01) and ONE real 5 s 480p HeyGen video-1 clip
  // ($0.10). The video is polled up to 5 minutes; if it has not finished
  // by then the test SKIPs with the job id logged (submit + poll verified,
  // completion not observed in the budget) instead of failing.
  if (env.OPENROUTER_API_KEY) {
    try {
      const imgBefore = await getUsage(sql, { userId, kind: 'image' });
      const liveImg = await generateOpenRouterImage({ sql, userId, prompt: 'a small red door in a garden wall', aspectRatio: '1:1', outputFormat: 'png' });
      const liveBytes = Buffer.from(liveImg.imageBase64, 'base64');
      check('openrouter live Muse image returns PNG bytes',
        liveImg.model === 'meta/muse-image' && liveBytes.length > 1000
        && liveBytes[0] === 0x89 && liveBytes[1] === 0x50 && liveBytes[2] === 0x4e && liveBytes[3] === 0x47,
        `model=${liveImg.model} bytes=${liveBytes.length}`);
      check('live muse image usage recorded', (await getUsage(sql, { userId, kind: 'image' })) === imgBefore + 1);
    } catch (e) {
      check('openrouter live Muse image returns PNG bytes', false, String(e.message).slice(0, 300));
    }
    // Reset video usage so the 2/day cap cannot mask the live submit.
    await sql`DELETE FROM media_usage WHERE user_id = ${userId} AND kind = 'video'`;
    let liveJobId = null;
    try {
      const liveVideo = await generateOpenRouterVideo({ sql, userId, prompt: 'a slow push-in on a glowing neon sign in a shop window on a rainy night', duration: 5, resolution: '480p', aspectRatio: '16:9' });
      liveJobId = liveVideo.jobId;
      check('openrouter live video submit returns queued openrouter job',
        liveVideo.status === 'queued' && liveVideo.provider === 'openrouter' && !!liveVideo.providerJobId,
        JSON.stringify(liveVideo));
      // Poll every 20 s, up to 5 minutes, with the REAL S3 client so the
      // completed clip is downloaded server-side (authenticated) and saved
      // to the user's private files — the production path.
      const liveS3 = createS3Client();
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      let job = null;
      let lastStatus = 'queued';
      for (let i = 0; i < 15; i++) {
        await sleep(20000);
        job = await getVideoJob({ sql, userId, jobId: liveJobId, s3: liveS3 });
        lastStatus = job.status;
        console.log(`  live video poll ${i + 1}: ${job.status}`);
        if (job.status === 'done' || job.status === 'failed') break;
      }
      if (job?.status === 'done') {
        const fileId = String(job.result_url ?? '').startsWith('user-file:')
          ? String(job.result_url).slice('user-file:'.length) : null;
        const saved = fileId ? await getUserFile(liveS3, sql, { userId, fileId }) : null;
        const videoBytes = saved?.body ? Buffer.from(saved.body) : Buffer.alloc(0);
        check('openrouter live video downloads MP4 bytes',
          !!saved && videoBytes.length > 10000
          && videoBytes[4] === 0x66 && videoBytes[5] === 0x74 && videoBytes[6] === 0x79 && videoBytes[7] === 0x70,
          `result_url=${job.result_url} bytes=${videoBytes.length} kind=${saved?.kind}`);
        if (fileId) await deleteUserFile(liveS3, sql, { userId, fileId });
      } else if (job?.status === 'failed') {
        check('openrouter live video completes', false, `job ended failed (provider job ${liveVideo.providerJobId})`);
      } else {
        skipped('openrouter live video completes', `job ${liveJobId} (provider ${liveVideo.providerJobId}) still ${lastStatus} after 5 min of polling — submit + poll verified, completion not observed; re-check with getVideoJob later`);
      }
    } catch (e) {
      check('openrouter live video submit returns queued openrouter job', false, String(e.message).slice(0, 300));
    }
  } else {
    skipped('openrouter live Muse image', 'OPENROUTER_API_KEY not in .env.local');
    skipped('openrouter live HeyGen video', 'OPENROUTER_API_KEY not in .env.local');
  }
} catch (e) {
  fail++;
  console.log('FAIL unexpected top-level error', String(e && e.stack || e).slice(0, 500));
} finally {
  // Cleanup: delete all test rows + test user, verify 0 remain.
  if (userId) {
    await sql`DELETE FROM media_usage WHERE user_id = ${userId}`;
    await sql`DELETE FROM media_jobs WHERE user_id = ${userId}`;
    await sql`DELETE FROM user_files WHERE user_id = ${userId}`;
    await sql`DELETE FROM users WHERE id = ${userId}`;
    const leftUsage = await sql`SELECT count(*)::int AS n FROM media_usage WHERE user_id = ${userId}`;
    const leftJobs = await sql`SELECT count(*)::int AS n FROM media_jobs WHERE user_id = ${userId}`;
    const leftFiles = await sql`SELECT count(*)::int AS n FROM user_files WHERE user_id = ${userId}`;
    const leftUser = await sql`SELECT count(*)::int AS n FROM users WHERE id = ${userId}`;
    check('cleanup: 0 media_usage rows remain', leftUsage[0]?.n === 0, `n=${leftUsage[0]?.n}`);
    check('cleanup: 0 media_jobs rows remain', leftJobs[0]?.n === 0, `n=${leftJobs[0]?.n}`);
    check('cleanup: 0 user_files rows remain', leftFiles[0]?.n === 0, `n=${leftFiles[0]?.n}`);
    check('cleanup: test user deleted', leftUser[0]?.n === 0, `n=${leftUser[0]?.n}`);
  }
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed, ${skip} skipped`);
process.exit(fail ? 1 : 0);
