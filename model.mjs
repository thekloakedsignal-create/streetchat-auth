// model.mjs — the Featherless model client, shared by chat.mjs and journals.mjs.
//
// StreetChat's model is served on Featherless AI, which exposes an
// OpenAI-compatible API. We use LangChain's ChatOpenAI pointed at the
// Featherless base URL. The model ID and API key are NOT in this repo:
// they come from env (FEATHERLESS_MODEL, FEATHERLESS_API_KEY) and the
// caller must supply them. If either is missing, getFeatherlessModel()
// throws an error naming the missing variable — never a fake reply, never
// a hardcoded fallback model.
import { ChatOpenAI } from '@langchain/openai';
import { loadEnv } from './env.mjs';

export const FEATHERLESS_BASE_URL = 'https://api.featherless.ai/v1';

export function getEnv(overrides) {
  return { ...loadEnv(), ...(overrides ?? {}) };
}

/**
 * Build the LangChain chat model for StreetChat.
 * @throws Error naming FEATHERLESS_API_KEY or FEATHERLESS_MODEL when missing.
 */
export function getFeatherlessModel(envOverrides, opts = {}) {
  const env = getEnv(envOverrides);
  const apiKey = env.FEATHERLESS_API_KEY;
  const model = env.FEATHERLESS_MODEL;
  if (!apiKey) {
    throw new Error('Missing env var FEATHERLESS_API_KEY — set it in .env.local (ask Rose for the Featherless API key). No model call can be made without it.');
  }
  if (!model) {
    throw new Error('Missing env var FEATHERLESS_MODEL — set it in .env.local to the Featherless model ID for the fine-tuned Qwen 9B. No model call can be made without it.');
  }
  return new ChatOpenAI({
    apiKey,
    model,
    configuration: { baseURL: FEATHERLESS_BASE_URL },
    temperature: opts.temperature ?? 0.7,
    // 2048, not 1024: the model emits a hidden <think> block before the
    // answer, and the thinking eats tokens too. At 1024 the visible
    // answer was cut off mid-phone-number. The think block is stripped
    // by cleanReply() in chat.mjs, so only the answer reaches the user.
    // Raised to 8000 (Rose 2026-12-01): a reasoning model can eat the
    // whole 2048 budget on thinking and come back with an empty answer,
    // which the app turns into "Sorry, I couldn't get an answer."
    maxTokens: opts.maxTokens ?? 8000,
    // The fine-tuned model sometimes degenerates into repeating a
    // punctuation mark ("!!!!...") instead of stopping. A frequency
    // penalty suppresses that loop; see also cleanReply() in chat.mjs,
    // which collapses any degenerate run that still gets through.
    frequencyPenalty: opts.frequencyPenalty ?? 0.5,
    presencePenalty: opts.presencePenalty ?? 0.2,
  });
}

/** True when a live model call is possible (key + model ID both set). */
export function modelAvailable(envOverrides) {
  const env = getEnv(envOverrides);
  return Boolean(env.FEATHERLESS_API_KEY && env.FEATHERLESS_MODEL);
}

// --- Fallback model (OpenRouter, free, live — NOT a script) ---------------
// Rose, 2026-11-27: when Featherless fails three times, answer with a free
// OpenRouter model instead of a canned fallback. Featherless is ALWAYS
// tried first; this is a last resort only. The fallback is a LIVE model
// call — it generates the answer from the prompt, never a pre-written
// script. Default model is Ernie 5.5 free (Rose's pick, 2026-11-28 —
// it replaces the Nemotron fallback after the stereotyping problem);
// override with OPENROUTER_FALLBACK_MODEL. The free tier rotates, so
// if this model stops being free the env var is the fix.
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const DEFAULT_FALLBACK_MODEL = 'openrouter/free';

// --- Direct OpenRouter client (plain fetch, NO LangChain) -----------------
// Rose: LangChain was for Featherless only — OpenRouter is called directly
// at https://openrouter.ai/api/v1/chat/completions, never through LangChain.
// This wrapper mimics the one LangChain method the app uses —
// .invoke(messages) returning { content } — so chat(), decide() and the
// journal summarizer do not change. .stream() yields the whole reply once
// (chatStream is not used in the live path; this keeps it working without
// SSE parsing). Errors carry .status/.statusCode so invokeWithRetries
// retries 429s exactly as before. Featherless still uses LangChain
// (getFeatherlessModel) — only OpenRouter moves to direct fetch.
function toOpenAIMessage(msg) {
  let type = null;
  if (msg && typeof msg.getType === 'function') type = msg.getType();
  else if (msg && typeof msg._getType === 'function') type = msg._getType();
  else if (msg && typeof msg.role === 'string') type = msg.role;
  const role = type === 'human' || type === 'user' ? 'user'
    : type === 'ai' || type === 'assistant' ? 'assistant'
    : type === 'system' ? 'system'
    : 'user';
  let content = msg?.content;
  if (typeof content !== 'string' && !Array.isArray(content)) content = String(content ?? '');
  return { role, content };
}

export function createOpenRouterModel({ apiKey, model, temperature = 0.7, maxTokens = 2048, reasoning = { effort: 'low' }, responseFormat = null } = {}) {
  if (!apiKey) throw new Error('Missing env var OPENROUTER_API_KEY — set it in .env.local. No OpenRouter call can be made without it.');
  const invoke = async (messages) => {
    // A call that never answers must fail instead of hanging the turn
    // forever: 60 seconds is far past what a decider or a reply needs.
    const res = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(60000),
      // Rose 2026-12-07: reasoning low, and NO max_tokens cap. The cap
      // was the thing starving the answer — the model burned the whole
      // 8000-token budget thinking and returned nothing, twice in three
      // test calls. maxTokens is still accepted above and ignored here.
      body: JSON.stringify({
        model,
        messages: (Array.isArray(messages) ? messages : []).map(toOpenAIMessage),
        temperature,
        // reasoning is omitted entirely when null: the decider is a
        // JSON task, not a reasoning task, and making it think first
        // only slows it down and can tangle the JSON output.
        ...(reasoning ? { reasoning } : {}),
        // responseFormat is only set by callers that need JSON back
        // (the decider). The main model writes prose, so it never sets it.
        ...(responseFormat ? { response_format: responseFormat } : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`${res.status} ${body.slice(0, 300)}`);
      err.status = res.status;
      err.statusCode = res.status;
      throw err;
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    return { content: typeof content === 'string' ? content : '' };
  };
  return {
    model,
    invoke,
    async *stream(messages) {
      yield await invoke(messages);
    },
  };
}

/**
 * Build the LangChain chat model for the fallback (OpenRouter).
 * @throws Error naming OPENROUTER_API_KEY when missing.
 */
export function getFallbackModel(envOverrides, opts = {}) {
  const env = getEnv(envOverrides);
  const apiKey = env.OPENROUTER_API_KEY;
  const model = env.OPENROUTER_FALLBACK_MODEL || DEFAULT_FALLBACK_MODEL;
  if (!apiKey) {
    throw new Error('Missing env var OPENROUTER_API_KEY — set it in .env.local. No fallback model call can be made without it.');
  }
  return createOpenRouterModel({
    apiKey,
    model,
    temperature: opts.temperature ?? 0.7,
    // 8000 (Rose 2026-12-01): the main model is a reasoning model — its
    // thinking eats tokens before the answer is written, and at 2048 the
    // reply came back empty, which the app turns into "Sorry, I couldn't
    // get an answer." Same fix the decider got at 700 -> 8000.
    maxTokens: opts.maxTokens ?? 8000,
    // Rose 2026-12-07: no reasoning parameter. OpenRouter's docs say the
    // free router (openrouter/free) does not support the reasoning field,
    // so sending reasoning low to it is the mistake in the call. The
    // decider already sends none and is fast.
    reasoning: null,
  });
}

/** True when a fallback model call is possible (OpenRouter key set). */
export function fallbackAvailable(envOverrides) {
  const env = getEnv(envOverrides);
  return Boolean(env.OPENROUTER_API_KEY);
}

// --- Image model (OpenRouter, free, vision-capable) ----------------------
// Ernie (the temporary primary AND the fallback) rejects image input:
// OpenRouter answers 404 "No endpoints found that support image input"
// (verified live 2026-11-30 — every photo upload failed that way, and the
// person only ever saw the sorry message). So turns that carry a photo go
// to a vision-capable free model instead. Text-only turns are untouched.
// Default model is Nemotron 3.5 Super VL (verified live 2026-11-30: it
// read a test photo and described it); override with OPENROUTER_IMAGE_MODEL.
// If this model stops being free, the env var is the fix.
export const DEFAULT_IMAGE_MODEL = 'nvidia/nemotron-3.5-super-vl:free';

/**
 * Build the LangChain chat model for turns with a photo (OpenRouter).
 * @throws Error naming OPENROUTER_API_KEY when missing.
 */
export function getImageModel(envOverrides, opts = {}) {
  const env = getEnv(envOverrides);
  const apiKey = env.OPENROUTER_API_KEY;
  const model = env.OPENROUTER_IMAGE_MODEL || DEFAULT_IMAGE_MODEL;
  if (!apiKey) {
    throw new Error('Missing env var OPENROUTER_API_KEY — set it in .env.local. No image model call can be made without it.');
  }
  return createOpenRouterModel({
    apiKey,
    model,
    temperature: opts.temperature ?? 0.7,
    maxTokens: opts.maxTokens ?? 2048,
  });
}

// --- TEMPORARY primary-model bypass (Rose, 2026-11-29) --------------------
// While the main model is being trained, ALL chat traffic goes to Ernie
// (the OpenRouter fallback model). Featherless is bypassed, NOT removed:
// getFeatherlessModel() and the Featherless code stay exactly as they
// are. Flip ROUTE_ALL_TO_ERNIE to false to restore Featherless as the
// primary. Nothing else changes: the orchestrator already uses Ernie.
export const ROUTE_ALL_TO_ERNIE = true;

/**
 * The model that answers chat turns. Temporary: Ernie while the main
 * model trains (see ROUTE_ALL_TO_ERNIE above); Featherless when off.
 */
export function getPrimaryModel(envOverrides, opts = {}) {
  return ROUTE_ALL_TO_ERNIE
    ? getFallbackModel(envOverrides, opts)
    : getFeatherlessModel(envOverrides, opts);
}

// Featherless is often briefly at capacity (429 "temporarily at capacity").
// Rose: send the request up to 4 times to get a response. Retry ONLY
// rate-limit/capacity errors; anything else throws at once. Backoff is
// 1s, 2s, 4s between attempts (a 5th try would just wait longer, not help).
const RETRYABLE_MODEL_ERROR = /429|rate.?limit|temporarily at capacity|capacity/i;
export async function invokeWithRetries(model, messages, { maxAttempts = 4, sleepMs = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await model.invoke(messages);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message ?? err);
      const retryable = RETRYABLE_MODEL_ERROR.test(msg) || err?.status === 429 || err?.statusCode === 429;
      if (!retryable || attempt === maxAttempts) throw err;
      await sleepMs(1000 * 2 ** (attempt - 1));
    }
  }
  throw lastErr;
}
