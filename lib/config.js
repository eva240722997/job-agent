/**
 * targeting.json: the one config file every component reads.
 *
 * Your own copy, config/targeting.json, is git-ignored: it holds your name,
 * email, pitch and pay. Without it the agent runs on the committed
 * config/targeting.example.json. JOB_AGENT_CONFIG (absolute, or relative to
 * the project root) picks another file; `npm test` points it at the example.
 *
 * It is re-read when its mtime changes (checked by refreshConfig()), so a long-
 * running process — the MCP server lives as long as a Claude Code session —
 * picks up edits without a restart.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const OWN_PATH = resolve(ROOT, 'config/targeting.json');
export const EXAMPLE_PATH = resolve(ROOT, 'config/targeting.example.json');
/** The file in use right now: JOB_AGENT_CONFIG, else your own copy once it exists, else the example. */
export function activeConfigPath() {
  if (process.env.JOB_AGENT_CONFIG) return resolve(ROOT, process.env.JOB_AGENT_CONFIG);
  return existsSync(OWN_PATH) ? OWN_PATH : EXAMPLE_PATH;
}
export const CONFIG_PATH = activeConfigPath();

const REQUIRED = ['candidate', 'titles', 'locations', 'pay', 'exclude', 'caps'];

let cached = null;
let cachedMtime = 0;

export function loadConfig(path = CONFIG_PATH) {
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`Cannot read targeting config ${path}: ${e.message}`);
  }
  const missing = REQUIRED.filter((k) => cfg[k] == null);
  if (missing.length) throw new Error(`targeting config is missing: ${missing.join(', ')}`);
  if (!Array.isArray(cfg.exclude.companies)) throw new Error('exclude.companies must be an array');
  cfg._excludedCompact = cfg.exclude.companies.map(compact).filter(Boolean);
  cfg._noContactCompact = (cfg.exclude.no_contact_companies || []).map(compact).filter(Boolean);
  cfg._path = path;
  return cfg;
}

/** The current config, reloaded if the file changed since the last call. */
export function refreshConfig() {
  const path = activeConfigPath();   // the Settings page may have just created your own copy
  const m = statSync(path).mtimeMs;
  if (!cached || m !== cachedMtime || cached._path !== path) {
    cached = loadConfig(path);
    cachedMtime = m;
  }
  return cached;
}

export const getConfig = () => cached || refreshConfig();

/** Lowercase, letters and digits only: "Init-Tech, Inc." -> "inittechinc". */
export function compact(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Lowercase words separated by single spaces. */
export function normalize(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9/+#]+/g, ' ').trim();
}

/**
 * True when a company name belongs to the do-not-target list. Matching is on
 * the compacted name, so "Initech, Inc.", "Init Tech" and "Globex Corporation"
 * all match ("Initech", "Globex Corp"), while "Acme Computing" does not match
 * "Acme Software".
 */
export function isExcludedCompany(company, cfg = getConfig()) {
  const c = compact(company);
  if (!c) return false;
  return (cfg._excludedCompact || cfg.exclude.companies.map(compact)).some((p) => c.includes(p));
}

/**
 * True when nobody at the company may be contacted: the do-not-target list plus
 * exclude.no_contact_companies, where the jobs are fine but the people are not
 * (your current employer: applying there is your call, emailing colleagues is not).
 */
export function isNoContactCompany(company, cfg = getConfig()) {
  if (isExcludedCompany(company, cfg)) return true;
  const c = compact(company);
  if (!c) return false;
  return (cfg._noContactCompact || (cfg.exclude.no_contact_companies || []).map(compact)).some((p) => p && c.includes(p));
}

/** Whether a clearance requirement skips a job (exclude.skip_clearance, default true). */
export const skipsClearance = (cfg = getConfig()) => cfg.exclude?.skip_clearance !== false;

/**
 * Stable key for spotting one posting listed on several sites. Spelling
 * variants are folded ("Sr." = "Senior"), but levels are kept, so "SRE II" and
 * "Senior SRE" at the same company stay two jobs.
 */
export function dedupeKey(company, title) {
  const t = normalize(title)
    .replace(/\bsr\b/g, 'senior')
    .replace(/\bjr\b/g, 'junior')
    .replace(/\bsite reliability engineer(ing)?\b/g, 'sre')
    .replace(/\s+/g, ' ')
    .trim();
  return `${compact(company)}|${t}`;
}
