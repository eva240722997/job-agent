/*
 * Extension auto-reload, the same idea as live-odds-scanner and the MyOdds
 * collector: the server watches extension/ and serves a version stamp at
 * GET /api/reload; the extension's service worker polls it and reloads itself
 * when the stamp moves past the one it loaded with.
 *
 * The stamp is the newest modification time (ms) of the extension's code
 * files and folders, so it moves when a file is saved, added or deleted, and
 * stays put across server restarts (no reload just because the server came
 * back). While manifest.json does not parse, there is no new stamp: reloading
 * an unpacked extension with a broken manifest would unload it.
 */
import { watch, readdirSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const CODE = /\.(js|mjs|html|css|json|png|svg)$/i;

function newest(dir) {
  let t = statSync(dir).mtimeMs;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) t = Math.max(t, newest(p));
    else if (CODE.test(e.name)) t = Math.max(t, statSync(p).mtimeMs);
  }
  return t;
}

/** The version stamp of an extension folder, or null while its manifest is missing or broken. */
export function codeVersion(dir) {
  try {
    JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    return Math.floor(newest(dir));
  } catch {
    return null;
  }
}

/**
 * Watch an extension folder. Returns { get(), bump() }: get() is the current
 * stamp (0 when the folder can't be read); bump() forces a new one (POST /api/reload).
 */
export function watchExtension(dir, { debounceMs = 400, log = () => {} } = {}) {
  let stamp = codeVersion(dir) || 0;
  let timer = null;
  try {
    watch(dir, { recursive: true }, (_event, name) => {
      if (name && !CODE.test(name) && name.includes('.')) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const v = codeVersion(dir);
        if (v === null) return log('extension/manifest.json does not parse: no reload until it does');
        if (v > stamp) { stamp = v; log(`extension changed (${name || 'a file'}): reload signal`); }
      }, debounceMs);
      timer.unref?.();
    }).unref?.();
  } catch (e) {
    log(`cannot watch ${dir}: ${e.message}`);
  }
  return {
    get: () => stamp,
    bump: () => { stamp = Math.max(Date.now(), stamp + 1); return stamp; },
  };
}
