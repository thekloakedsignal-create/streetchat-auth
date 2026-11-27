// Verify TAVILY_API_KEY end to end through live.mjs: one tiny basic search (1 credit).
// tavilySearch returns an array of {title, url, content, score}. Reads the key from
// .env.local only; never prints it.
import { loadEnv } from './env.mjs';
import { tavilySearch } from './live.mjs';

const env = loadEnv();
const key = env.TAVILY_API_KEY;
if (!key) {
  console.error('TAVILY_API_KEY is missing from .env.local');
  process.exit(1);
}
console.log('key present, prefix:', key.slice(0, 9), 'length:', key.length);

const results = await tavilySearch('free naloxone Orange County California', { apiKey: key, maxResults: 3 });
console.log('results:', results.length);
for (const r of results) {
  console.log('-', r.title, '|', r.url);
}
