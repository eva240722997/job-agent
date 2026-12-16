/*
 * The Dice content script: it must ignore every message that isn't DICE_*
 * (so it never hijacks another listener's reply), fetch only search and
 * job-detail paths, and report anything that looks like a block.
 */
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function load(fetchImpl) {
  const listeners = [];
  const calls = [];
  const sb = {
    window: {}, location: { href: 'https://www.dice.com/jobs' }, console,
    fetch: async (path, init) => { calls.push({ path, init }); return fetchImpl(path, init); },
    chrome: { runtime: { onMessage: { addListener: (fn) => listeners.push(fn) } } },
  };
  runInNewContext(readFileSync(new URL('../extension/dice-agent.js', import.meta.url), 'utf8'), sb);
  const ask = (msg) => new Promise((resolve) => {
    let answered = false;
    const ret = listeners[0](msg, {}, (r) => { answered = true; resolve({ ret, r }); });
    if (ret !== true && !answered) setTimeout(() => resolve({ ret, r: undefined }), 10);
  });
  return { ask, calls, listeners };
}

const res = (status, ct, body, extra = {}) => ({
  status, ok: status >= 200 && status < 300, redirected: false, url: 'https://www.dice.com/x',
  headers: { get: (k) => (k.toLowerCase() === 'content-type' ? ct : null) }, text: async () => body, ...extra,
});

test('ignores messages that are not DICE_*', async () => {
  const { ask, calls } = load(() => res(200, 'text/x-component', 'x'));
  const out = await ask({ type: 'HARVEST_PING' });
  assert.equal(out.ret, undefined);
  assert.equal(out.r, undefined);
  assert.equal(calls.length, 0);
});

test('fetches search and job-detail pages as RSC, nothing else', async () => {
  const { ask, calls } = load(() => res(200, 'text/x-component; charset=utf-8', '0:{"data":[]}'));
  const a = await ask({ type: 'DICE_FETCH', path: '/jobs?q=sre&filters.postedDate=ONE' });
  assert.equal(a.ret, true);
  assert.deepEqual([a.r.ok, a.r.block, a.r.text], [true, false, '0:{"data":[]}']);
  assert.equal(calls[0].init.headers.RSC, '1');
  const b = await ask({ type: 'DICE_FETCH', path: '/job-detail/4c87540f-2736-4c11-9857-11a1104b8bd6' });
  assert.equal(b.r.ok, true);
  for (const bad of ['/dashboard', '/job-detail/../../profile', 'https://evil.example/jobs?x', '/recruiter-profile/abc']) {
    const c = await ask({ type: 'DICE_FETCH', path: bad });
    assert.equal(c.r.ok, false, bad);
  }
  assert.equal(calls.length, 2, 'disallowed paths are never fetched');
});

test('a challenge page, a 429 or a login redirect is a block', async () => {
  let next;
  const { ask } = load(() => next);
  next = res(200, 'text/html', '<html>verify you are human</html>');
  assert.deepEqual(((r) => [r.ok, r.block, r.text])((await ask({ type: 'DICE_FETCH', path: '/jobs?q=a' })).r), [false, true, '']);
  next = res(429, 'text/html', 'slow down');
  assert.equal((await ask({ type: 'DICE_FETCH', path: '/jobs?q=a' })).r.block, true);
  next = res(200, 'text/html', 'login', { redirected: true, url: 'https://www.dice.com/dashboard/login' });
  const r = (await ask({ type: 'DICE_FETCH', path: '/jobs?q=a' })).r;
  assert.equal(r.block, true);
  assert.match(r.error, /sign-in/);
  next = res(404, 'text/html', 'gone');
  const g = (await ask({ type: 'DICE_FETCH', path: '/job-detail/4c87540f-2736-4c11-9857-11a1104b8bd6' })).r;
  assert.deepEqual([g.ok, g.block, g.status], [false, false, 404], 'a removed job is not a block');
});
