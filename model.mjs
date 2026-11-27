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
    maxTokens: opts.maxTokens ?? 2048,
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
