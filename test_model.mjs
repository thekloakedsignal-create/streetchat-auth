// Unit tests for invokeWithRetries (model.mjs): Featherless is often briefly
// at capacity (429); the chat retries up to 4 times. Fake models only —
// no live calls, no network.
import { invokeWithRetries } from './model.mjs';

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name, extra); }
}

const noSleep = () => Promise.resolve();
function capacityError() {
  return Object.assign(
    new Error('429 RoseG/StreetChat is temporarily at capacity. Please try again shortly.'),
    { status: 429 },
  );
}

// 1. Succeeds on the 3rd try (Rose: sometimes 3, sometimes 4).
let calls = 0;
const flaky = {
  invoke: async () => {
    calls++;
    if (calls <= 2) throw capacityError();
    return { content: 'ok' };
  },
};
const out = await invokeWithRetries(flaky, [{ role: 'user', content: 'hi' }], { sleepMs: noSleep });
check('retries a 429 and succeeds on the 3rd try', out.content === 'ok' && calls === 3, `calls=${calls}`);

// 2. Always at capacity -> throws after 4 attempts.
calls = 0;
const alwaysBusy = {
  invoke: async () => { calls++; throw capacityError(); },
};
let threw = false;
try { await invokeWithRetries(alwaysBusy, [], { sleepMs: noSleep }); } catch (e) { threw = true; }
check('gives up after 4 attempts when always at capacity', threw && calls === 4, `calls=${calls} threw=${threw}`);

// 3. A non-retryable error throws at once (1 attempt).
calls = 0;
const bad = {
  invoke: async () => { calls++; throw new Error('400 bad request'); },
};
threw = false;
try { await invokeWithRetries(bad, [], { sleepMs: noSleep }); } catch (e) { threw = true; }
check('a non-429 error throws immediately (1 attempt)', threw && calls === 1, `calls=${calls}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
