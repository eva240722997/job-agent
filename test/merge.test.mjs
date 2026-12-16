/*
 * Regression test for the extension merge.
 *
 * autoskip.js and harvester.js both run in every jobright.ai tab, so Chrome
 * delivers every runtime message to BOTH listeners. If either one answers a
 * message it does not own — or returns true for it — it hijacks the reply
 * channel and the real handler's response is dropped. That is the single most
 * likely way this merge breaks, so it gets a test.
 */
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { strict as assert } from 'node:assert';

const timers = [];
function makeSandbox(listeners) {
  const el = () => ({
    style: {}, addEventListener() {}, append() {}, appendChild() {}, remove() {},
    isConnected: true, textContent: '', innerHTML: '',
    getBoundingClientRect: () => ({ width: 10, height: 10 }),
    querySelectorAll: () => [], querySelector: () => null, getAttribute: () => null,
  });
  const doc = {
    querySelectorAll: () => [], querySelector: () => null,
    createElement: el, documentElement: el(),
  };
  const sb = {
    window: {}, document: doc, location: { href: 'https://jobright.ai/jobs/applied', pathname: '/jobs/applied' },
    console: { log() {}, error() {}, warn() {} },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); timers.push(t); return t; },
    setInterval: (fn, ms) => { const t = setInterval(fn, ms); timers.push(t); return t; },
    clearInterval, clearTimeout, Date, Math, JSON, Array, Object, String, Number, Promise, Error, RegExp,
    fetch: async () => ({ ok: true, json: async () => ({ success: true, result: [] }) }),
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => listeners.push(fn) },
        sendMessage: async () => {},
        lastError: null,
      },
      storage: {
        sync: { get: (d, cb) => cb ? cb(d) : Promise.resolve(d), set: () => {} },
        local: { get: (d, cb) => cb ? cb(d) : Promise.resolve(d), set: () => {} },
        onChanged: { addListener: () => {} },
      },
    },
  };
  sb.globalThis = sb;
  return sb;
}

/** Mimic Chrome: deliver to every listener, first sendResponse wins. */
function dispatch(listeners, msg) {
  const answers = [];
  let claimedAsync = 0;
  for (const fn of listeners) {
    const ret = fn(msg, { tab: null }, (r) => answers.push(r));
    if (ret === true) claimedAsync++;
  }
  return { answers, claimedAsync };
}

const listeners = [];
const sandbox = makeSandbox(listeners);
runInNewContext(readFileSync('extension/autoskip.js', 'utf8'), sandbox, { filename: 'autoskip.js' });
runInNewContext(readFileSync('extension/harvester.js', 'utf8'), sandbox, { filename: 'harvester.js' });

assert.equal(listeners.length, 2, 'both content scripts should register a listener');

// 1. A SKIP_ message: only auto-skip may answer or claim the channel.
{
  const { answers, claimedAsync } = dispatch(listeners, { type: 'SKIP_PING' });
  assert.equal(answers.length, 1, `SKIP_PING got ${answers.length} responses, expected exactly 1`);
  assert.equal(answers[0].ok, true);
  assert.equal(claimedAsync, 0, 'harvester must not claim the channel for SKIP_ messages');
  console.log('  ✓ SKIP_PING answered once, harvester stayed out');
}

// 2. A HARVEST_ message: exactly one listener claims it and exactly one answers.
// (The handler replies before its first await, so the response is synchronous;
// what matters is that auto-skip neither answers nor claims.)
{
  const { answers, claimedAsync } = dispatch(listeners, { type: 'HARVEST_PING' });
  assert.equal(claimedAsync, 1, 'exactly one listener should keep the channel open for HARVEST_PING');
  assert.equal(answers.length, 1, `HARVEST_PING got ${answers.length} responses, expected exactly 1`);
  assert.equal(answers[0].ok, true);
  console.log('  ✓ HARVEST_PING claimed and answered once, auto-skip stayed out');
}

// 3. A foreign message: neither may answer or claim it.
{
  const { answers, claimedAsync } = dispatch(listeners, { type: 'SOMETHING_ELSE' });
  assert.equal(answers.length, 0, 'no listener should answer a foreign message');
  assert.equal(claimedAsync, 0, 'no listener should claim a foreign message');
  console.log('  ✓ foreign message ignored by both');
}

// 4. Malformed messages must not throw.
for (const bad of [null, undefined, {}, { type: 42 }, 'string']) {
  dispatch(listeners, bad);
}
console.log('  ✓ malformed messages handled without throwing');

timers.forEach(clearInterval);
timers.forEach(clearTimeout);
console.log('\nAll merge tests passed.');
process.exit(0);
