/**
 * The Settings page's back end: read every editable setting, validate an
 * update, and write it into targeting.json, plus the Gmail client upload.
 *
 * - Writes go to your own config/targeting.json. If you only have the
 *   example, the first save creates your copy from it; the example is never
 *   written.
 * - Writes are all-or-nothing: one bad field and nothing is saved. Key order and
 *   keys the page doesn't know (_notes, _readme, caps…) are kept.
 * - Each save first copies the old file to data/config-backups/ (last 20
 *   kept), then writes a temp file and renames it over the real one.
 * - Nothing here returns the OAuth client secret or the Gmail token.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, copyFileSync, chmodSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { ROOT, activeConfigPath, EXAMPLE_PATH, OWN_PATH, refreshConfig, loadConfig } from './config.js';

const KEEP_BACKUPS = 20;

/* ----------------------------------------------------------------- schema */

const str = (max = 300, extra = {}) => ({ type: 'string', max, ...extra });
const strs = (extra = {}) => ({ type: 'strings', ...extra });
const int = (min, max) => ({ type: 'int', min, max });
const range = (min, max) => ({ type: 'range', min, max });
const SEARCH_KEYS = { name: 'string', query: 'string', location: 'string', radius: 'number', enabled: 'boolean' };
const EXTRA_KEYS = { name: 'string', location: 'string', posted: 'string', fromage: 'number', max_pages: 'number', radius: 'number' };

/** Every setting the page edits: dot path → rule. */
export const SCHEMA = {
  'candidate.name': str(100, { required: true }),
  'candidate.email': { type: 'email', required: true },
  'candidate.linkedin': { type: 'url' },
  'candidate.resume': str(400, { required: true }),
  'candidate.answers': str(400),

  'titles.include': strs({ min: 1 }),
  'titles.exclude': strs(),
  'titles.loose_domains': strs(),
  'titles.open_companies': strs(),
  'locations.metros': strs(),
  'locations.relocation_states': strs({ pattern: /^[A-Z]{2}$/, patternText: 'two-letter state codes like WA' }),
  'pay.salary_floor': int(0, 10_000_000),
  'pay.salary_target': int(0, 10_000_000),
  'pay.hourly_floor': int(0, 2000),
  'pay.hourly_target': int(0, 2000),
  'exclude.companies': strs(),
  'exclude.clearance_keywords': strs(),
  'exclude.no_contact_companies': strs(),
  'exclude.skip_clearance': { type: 'bool' },
  'exclude.clearance_min_score': int(0, 100),
  'exclude.max_age_days': int(1, 365),
  'skills': strs(),
  'boost.keywords': strs(),
  'shortlist.per_day': int(0, 500),
  'shortlist.min_fit_score': int(0, 100),

  'dice.searches': { type: 'objects', keys: SEARCH_KEYS, need: ['name', 'query'] },
  'dice.extra_locations': { type: 'objects', keys: EXTRA_KEYS, need: ['name', 'location'] },
  'dice.radius': int(1, 500),
  'dice.posted': { type: 'enum', values: ['ONE', 'THREE', 'SEVEN'] },
  'dice.max_pages': int(1, 20),
  'dice.poll_minutes': int(5, 1440),
  'dice.jitter_minutes': int(0, 120),
  'dice.active_hours': range(0, 24),
  'dice.detail_delay_ms': range(500, 120000),
  'dice.max_details_per_tick': int(0, 200),

  'linkedin_jobs.enabled': { type: 'bool' },
  'linkedin_jobs.easy_apply_only': { type: 'bool' },
  'linkedin_jobs.posted_hours': int(1, 720),
  'linkedin_jobs.max_pages': int(1, 10),
  'linkedin_jobs.searches_per_run': int(1, 50),
  'linkedin_jobs.poll_minutes': int(20, 1440),
  'linkedin_jobs.max_details_per_run': int(0, 50),
  'linkedin_jobs.rate_limit_wait_minutes': int(10, 1440),

  'jobright.enabled': { type: 'bool' },
  'jobright.poll_minutes': int(10, 1440),
  'jobright.jitter_minutes': int(0, 120),
  'jobright.max_pages': int(1, 50),
  'jobright.page_delay_ms': range(500, 120000),

  'indeed.enabled': { type: 'bool' },
  'indeed.searches': { type: 'objects', keys: SEARCH_KEYS, need: ['name', 'query'] },
  'indeed.location': str(120, { required: true }),
  'indeed.radius': int(0, 500),
  'indeed.extra_locations': { type: 'objects', keys: EXTRA_KEYS, need: ['name', 'location'] },
  'indeed.fromage': int(1, 30),
  'indeed.max_age_hours': int(1, 720),
  'indeed.max_pages': int(1, 10),
  'indeed.searches_per_run': int(1, 100),
  'indeed.poll_minutes': int(15, 1440),
  'indeed.jitter_minutes': int(0, 120),
  'indeed.rate_limit_wait_minutes': int(10, 1440),
  'indeed.page_delay_ms': range(1000, 120000),
  'indeed.detail_delay_ms': range(1000, 120000),
  'indeed.max_details_per_tick': int(0, 100),

  'mail.hard_max': int(1, 100),
  'mail.daily_cap': int(0, 100),
  'mail.send_days': { type: 'ints', min: 0, max: 6 },
  'mail.send_hours': range(0, 24),
  'mail.timezone': { type: 'timezone' },
  'mail.spacing_minutes': range(1, 240),
  'mail.recruiter_cooldown_days': int(0, 365),
  'mail.auto_min_score': int(0, 100),
  'mail.auto_max_age_days': int(1, 60),
  'mail.auto_email_kinds': { type: 'enums', values: ['person', 'ats', 'shared'] },
  'mail.exclude_posters': strs(),
  'mail.resume_filename': str(120, { pattern: /^[\w .()-]+\.pdf$/i, patternText: 'a file name ending in .pdf' }),
  'mail.signature': strs(),
  'mail.claim_skills': strs(),
  'mail.reply_check_minutes': int(2, 240),
  'mail.pitch.role': str(80),
  'mail.pitch.intro': str(600),
  'mail.pitch.intro_short': str(600),
  'mail.pitch.credential': str(200),
  'mail.pitch.default_skills': str(400),
  'mail.pitch.status': str(200),
  'mail.pitch.status_short': str(200),
  'mail.pitch.notice': str(80),
};

/* ------------------------------------------------------------- validation */

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const getPath = (o, path) => path.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);
function setPath(o, path, v) {
  const ks = path.split('.');
  let cur = o;
  for (const k of ks.slice(0, -1)) { if (!isObj(cur[k])) cur[k] = {}; cur = cur[k]; }
  cur[ks[ks.length - 1]] = v;   // an existing key keeps its place; a new one goes last
}
const toNum = (v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v);

/** One value against its rule: { value } (normalised) or { error }. */
export function checkValue(path, raw) {
  const r = SCHEMA[path];
  if (!r) return { error: 'not a setting this page can change' };
  let v = raw;
  switch (r.type) {
    case 'string': case 'email': case 'url': {
      if (v == null) v = '';
      if (typeof v !== 'string') return { error: 'must be text' };
      v = v.trim();
      if (r.required && !v) return { error: 'required' };
      if (r.max && v.length > r.max) return { error: `at most ${r.max} characters` };
      if (r.type === 'email' && v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return { error: 'not an email address' };
      if (r.type === 'url' && v && !/^https:\/\/\S+$/.test(v)) return { error: 'must start with https://' };
      if (r.pattern && v && !r.pattern.test(v)) return { error: `must be ${r.patternText}` };
      return { value: v };
    }
    case 'strings': {
      if (typeof v === 'string') v = v.split('\n');
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return { error: 'must be a list of text lines' };
      v = [...new Set(v.map((x) => x.trim()).filter(Boolean))];
      if (r.min && v.length < r.min) return { error: `needs at least ${r.min}` };
      if (v.some((x) => x.length > 200)) return { error: 'a line is longer than 200 characters' };
      if (r.pattern) { const bad = v.find((x) => !r.pattern.test(x)); if (bad) return { error: `"${bad}": use ${r.patternText}` }; }
      return { value: v };
    }
    case 'int': {
      v = toNum(v);
      if (!Number.isInteger(v)) return { error: 'must be a whole number' };
      if (v < r.min || v > r.max) return { error: `must be ${r.min}–${r.max}` };
      return { value: v };
    }
    case 'range': {
      if (!Array.isArray(v) || v.length !== 2) return { error: 'must be two numbers: from, to' };
      v = v.map(toNum);
      if (!v.every(Number.isFinite)) return { error: 'must be two numbers' };
      if (v[0] < r.min || v[1] > r.max) return { error: `must be within ${r.min}–${r.max}` };
      if (v[0] > v[1]) return { error: 'the first number must not be above the second' };
      if (path.endsWith('_hours') && v[0] === v[1]) return { error: 'from and to are the same hour' };
      return { value: v };
    }
    case 'ints': {
      if (!Array.isArray(v)) return { error: 'must be a list' };
      v = [...new Set(v.map(toNum))].sort((a, b) => a - b);
      if (!v.every((x) => Number.isInteger(x) && x >= r.min && x <= r.max)) return { error: `each must be ${r.min}–${r.max}` };
      return { value: v };
    }
    case 'bool':
      if (typeof v !== 'boolean') return { error: 'must be on or off' };
      return { value: v };
    case 'enum':
      if (!r.values.includes(v)) return { error: `must be one of ${r.values.join(', ')}` };
      return { value: v };
    case 'enums':
      if (!Array.isArray(v) || !v.every((x) => r.values.includes(x))) return { error: `each must be one of ${r.values.join(', ')}` };
      return { value: [...new Set(v)] };
    case 'timezone':
      try { new Intl.DateTimeFormat('en-US', { timeZone: String(v) }); } catch { return { error: 'not a time zone (e.g. America/Los_Angeles)' }; }
      if (typeof v !== 'string' || !v.includes('/')) return { error: 'use a region/city name like America/Los_Angeles' };
      return { value: v };
    case 'objects': {
      if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { return { error: `not valid JSON: ${e.message}` }; } }
      if (!Array.isArray(v)) return { error: 'must be a JSON list: [ {…}, {…} ]' };
      for (let i = 0; i < v.length; i++) {
        const o = v[i];
        if (!isObj(o)) return { error: `item ${i + 1} must be an object` };
        for (const k of r.need) if (typeof o[k] !== 'string' || !o[k].trim()) return { error: `item ${i + 1} needs "${k}"` };
        for (const [k, val] of Object.entries(o)) {
          const t = r.keys[k];
          if (!t) return { error: `item ${i + 1}: unknown key "${k}" (allowed: ${Object.keys(r.keys).join(', ')})` };
          if (typeof val !== t) return { error: `item ${i + 1}: "${k}" must be a ${t}` };
        }
        if (o.posted && !['ONE', 'THREE', 'SEVEN'].includes(o.posted)) return { error: `item ${i + 1}: posted must be ONE, THREE or SEVEN` };
      }
      const names = v.map((o) => o.name.trim());
      const dup = names.find((n, i) => names.indexOf(n) !== i);
      if (dup) return { error: `two items are named "${dup}"` };
      return { value: v };
    }
    default:
      return { error: 'unknown rule' };
  }
}

/** Turn {path: value} and/or nested section objects into {path: value}. */
export function flatten(body, prefix = '', out = {}, unknown = []) {
  for (const [k, v] of Object.entries(body || {})) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (SCHEMA[path]) out[path] = v;
    else if (isObj(v) && Object.keys(SCHEMA).some((p) => p.startsWith(`${path}.`))) flatten(v, path, out, unknown);
    else unknown.push(path);
  }
  return { updates: out, unknown };
}

/** Rules that span fields, checked on the merged result. */
function crossChecks(cfg) {
  const e = {};
  const m = cfg.mail || {};
  if (Number.isInteger(m.daily_cap) && Number.isInteger(m.hard_max) && m.daily_cap > m.hard_max) e['mail.daily_cap'] = `can't be above the hard max (${m.hard_max})`;
  const p = cfg.pay || {};
  if (p.salary_target < p.salary_floor) e['pay.salary_target'] = 'is below the salary floor';
  if (p.hourly_target < p.hourly_floor) e['pay.hourly_target'] = 'is below the hourly floor';
  return e;
}

/* ---------------------------------------------------------------- read */

const rel = (p) => (p.startsWith(`${ROOT}/`) ? p.slice(ROOT.length + 1) : p);

/** Where a save goes: your own file (created from the example on first save) or JOB_AGENT_CONFIG. */
export function writablePath() {
  const p = activeConfigPath();
  return p === EXAMPLE_PATH && !process.env.JOB_AGENT_CONFIG ? OWN_PATH : p;
}

export function readSettings({ gmail, mailer } = {}) {
  const cfg = refreshConfig();
  const values = {};
  for (const path of Object.keys(SCHEMA)) values[path] = getPath(cfg, path) ?? null;
  const resumeAbs = resolve(ROOT, cfg.candidate?.resume || 'resume.pdf');
  const answersAbs = cfg.candidate?.answers ? resolve(ROOT, cfg.candidate.answers) : null;
  return {
    file: rel(cfg._path),
    isExample: cfg._path === EXAMPLE_PATH,
    savesTo: rel(writablePath()),
    values,
    rules: Object.fromEntries(Object.entries(SCHEMA).map(([k, r]) => [k, {
      type: r.type, min: r.min, max: r.max, values: r.values, required: !!r.required,
    }])),
    files: {
      resume: { path: cfg.candidate?.resume || '', found: existsSync(resumeAbs) },
      answers: { path: cfg.candidate?.answers || '', found: answersAbs ? existsSync(answersAbs) : false },
    },
    gmail: gmail ? gmailStatus(gmail, mailer, cfg) : null,
    backups: listBackups().length,
  };
}

/* ---------------------------------------------------------------- write */

export function backupDir() {
  return process.env.JOB_AGENT_BACKUP_DIR || resolve(ROOT, 'data/config-backups');
}

export function listBackups() {
  const d = backupDir();
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => /^targeting-.*\.json$/.test(f)).sort();
}

function backup(file) {
  if (!existsSync(file)) return null;
  const d = backupDir();
  mkdirSync(d, { recursive: true });
  const name = `targeting-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  copyFileSync(file, resolve(d, name));
  const all = listBackups();
  for (const f of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) unlinkSync(resolve(d, f));
  return name;
}

function writeAtomic(file, text, mode) {
  const tmp = resolve(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
  writeFileSync(tmp, text, mode ? { mode } : undefined);
  renameSync(tmp, file);
}

/**
 * Apply an update. Body: {"mail.daily_cap": 25, …} and/or {mail: {daily_cap: 25}}.
 * Returns {ok:true, changed:[…], backup} or {ok:false, errors:{path: message}}.
 */
export function saveSettings(body) {
  const { updates, unknown } = flatten(body);
  const errors = {};
  for (const u of unknown) errors[u] = 'not a setting this page can change';
  const clean = {};
  for (const [path, v] of Object.entries(updates)) {
    const r = checkValue(path, v);
    if (r.error) errors[path] = r.error; else clean[path] = r.value;
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  if (!Object.keys(clean).length) return { ok: false, errors: { _: 'nothing to save' } };

  const source = activeConfigPath();
  const target = writablePath();
  const cfg = JSON.parse(readFileSync(source, 'utf8'));
  const changed = [];
  for (const [path, v] of Object.entries(clean)) {
    if (JSON.stringify(getPath(cfg, path)) !== JSON.stringify(v)) { setPath(cfg, path, v); changed.push(path); }
  }
  Object.assign(errors, crossChecks(cfg));
  if (Object.keys(errors).length) return { ok: false, errors };
  if (!changed.length) return { ok: true, changed, backup: null, file: rel(target) };

  const text = `${JSON.stringify(cfg, null, 2)}\n`;
  const tmpCheck = resolve(dirname(target), `.${basename(target)}.check.tmp`);
  writeFileSync(tmpCheck, text);
  try { loadConfig(tmpCheck); } catch (e) { unlinkSync(tmpCheck); return { ok: false, errors: { _: e.message } }; }
  unlinkSync(tmpCheck);

  const saved = backup(target);
  writeAtomic(target, text);
  refreshConfig();
  return { ok: true, changed, backup: saved, file: rel(target), created: source !== target };
}

/* ------------------------------------------------------- Gmail client */

/**
 * Check a downloaded OAuth client JSON. It must be a "Desktop app" client:
 * {"installed": {client_id, client_secret, …}}.
 */
export function checkGmailClient(raw) {
  let j = raw;
  if (typeof j === 'string') { try { j = JSON.parse(j); } catch { return { error: 'That file is not JSON. Download the client JSON from Google Cloud again.' }; } }
  if (!isObj(j)) return { error: 'That file is not an OAuth client.' };
  if (j.web) return { error: 'This is a "Web application" client. Job Agent needs a "Desktop app" client: create one (Clients → Create client → Application type: Desktop app) and upload that JSON.' };
  if (j.type === 'service_account') return { error: 'This is a service-account key, not an OAuth client. Create a "Desktop app" OAuth client instead.' };
  const c = j.installed;
  if (!isObj(c)) return { error: 'Not a Desktop-app OAuth client: the file has no "installed" section.' };
  if (typeof c.client_id !== 'string' || !/\.apps\.googleusercontent\.com$/.test(c.client_id)) return { error: 'The client_id is missing or not a Google OAuth client id.' };
  if (typeof c.client_secret !== 'string' || !c.client_secret) return { error: 'The client_secret is missing. Download the JSON again from the client\'s page.' };
  return { value: { installed: c } };
}

export function saveGmailClient(raw, clientPath) {
  const r = checkGmailClient(raw);
  if (r.error) return { ok: false, error: r.error };
  mkdirSync(dirname(clientPath), { recursive: true });
  writeAtomic(clientPath, `${JSON.stringify(r.value, null, 2)}\n`, 0o600);
  chmodSync(clientPath, 0o600);
  return { ok: true, clientId: maskId(r.value.installed.client_id), projectId: r.value.installed.project_id || null };
}

const maskId = (id) => (id ? `${String(id).slice(0, 8)}…${String(id).slice(-27)}` : null);

/** What the page shows about Gmail. Never the secret or the token. */
export function gmailStatus(gmail, mailer, cfg = refreshConfig()) {
  let client = null;
  if (gmail.hasClient()) {
    try {
      const raw = JSON.parse(readFileSync(gmail.CLIENT_PATH, 'utf8'));
      client = { ok: !!raw.installed, kind: raw.installed ? 'desktop' : raw.web ? 'web' : 'unknown', clientId: maskId((raw.installed || raw.web || raw).client_id) };
    } catch { client = { ok: false, kind: 'unreadable', clientId: null }; }
  }
  const st = mailer ? mailer.mailStatus() : {};
  const expected = cfg.candidate?.email || '';
  const account = st.account || null;
  const latest = mailer ? mailer.latestDraftId() : null;
  return {
    clientFile: rel(gmail.CLIENT_PATH),
    client,
    connected: !!st.connected,
    account,
    expectedAccount: expected,
    accountMatches: !!account && account.toLowerCase() === expected.toLowerCase(),
    mode: st.mode, paused: st.paused, pauseReason: st.pauseReason, lastError: st.lastError,
    sentToday: st.sentToday, cap: st.cap, drafted: st.drafted, queued: st.queued,
    testDraftId: latest,
  };
}

/* ------------------------------------------------------------ preview */

/** Both Dice templates for a sample job, from the saved config plus unsaved form values. */
export function previewEmails(overrides, { composeDice, me }) {
  const cfg = structuredClone(refreshConfig());
  const errors = {};
  const { updates } = flatten(overrides || {});
  for (const [path, v] of Object.entries(updates)) {
    if (!/^(candidate\.(name|email)|mail\.(signature|claim_skills|pitch\..+))$/.test(path)) continue;
    const r = checkValue(path, v);
    if (r.error) errors[path] = r.error; else setPath(cfg, path, r.value);
  }
  const who = me(cfg);
  const base = { title: 'Senior Site Reliability Engineer - Remote', w2: 'yes', matchedSkills: ['terraform', 'kubernetes', 'aws', 'python'] };
  const person = composeDice({ ...base, recruiter: 'Jordan Lee', emailKind: 'person', endClient: 'Contoso' }, who);
  const ats = composeDice({ ...base, emailKind: 'ats', location: 'Remote', workplace: 'Remote', w2: 'unknown' }, who);
  const move = composeDice({ ...base, recruiter: 'Sam Park', emailKind: 'person', location: 'Portland, OR', relocation: 'Portland, OR', matchedSkills: [] }, who);
  return { ok: true, errors, person, ats, relocation: move };
}
