/*
 * Extension auto-reload stamp (lib/ext-reload.js): moves when a code file is
 * saved, not on a restart, and never while manifest.json is broken.
 */
import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync, utimesSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codeVersion, watchExtension } from '../lib/ext-reload.js';

const dir = mkdtempSync(join(tmpdir(), 'job-agent-ext-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Math.floor(Date.now() / 1000) * 1000;
const at = (file, secondsAgo) => { const t = new Date(T0 - secondsAgo * 1000); utimesSync(join(dir, file), t, t); };

writeFileSync(join(dir, 'manifest.json'), '{"manifest_version":3}');
writeFileSync(join(dir, 'background.js'), '// v1');
mkdirSync(join(dir, 'icons'));
for (const f of ['manifest.json', 'background.js', 'icons', '.']) at(f, 600);

test('the stamp is the newest code file, the same on every read (a server restart reloads nothing)', () => {
  const v = codeVersion(dir);
  assert.equal(v, T0 - 600_000);
  assert.equal(codeVersion(dir), v);
  writeFileSync(join(dir, 'notes.txt'), 'not code');
  at('notes.txt', 0); at('.', 600);
  assert.equal(codeVersion(dir), v, 'a non-code file does not count');
});

test('a broken manifest gives no stamp', () => {
  writeFileSync(join(dir, 'manifest.json'), '{"manifest_version":3,');
  assert.equal(codeVersion(dir), null);
  writeFileSync(join(dir, 'manifest.json'), '{"manifest_version":3}');
  at('manifest.json', 600); at('.', 600);
  assert.ok(codeVersion(dir) > 0);
});

test('the watcher moves the stamp when a file is saved; POST bumps it', async () => {
  const w = watchExtension(dir, { debounceMs: 50 });
  const before = w.get();
  assert.ok(before > 0);
  await sleep(100);
  writeFileSync(join(dir, 'background.js'), '// v2');
  for (let i = 0; i < 40 && w.get() === before; i++) await sleep(50);
  assert.ok(w.get() > before, 'saved file -> new stamp');
  const saved = w.get();
  assert.ok(w.bump() > saved);
  assert.ok(w.get() >= Date.now() - 1000);
});
