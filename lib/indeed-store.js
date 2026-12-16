/**
 * Indeed <-> database. The extension fetches Indeed search and job pages in
 * your signed-in tab and posts the HTML here (lib/indeed.js parses it).
 * Search cards get the cheap filters; the ones that pass wait for their job
 * page, which gives the description to filter and score on (lib/leads.js).
 * job_id is `indeed:<jobkey>`. Indeed has no recruiter or apply-to email, so
 * these jobs are for applying, not for the email flow.
 */
import { db, nowIso } from './db.js';
import { refreshConfig, dedupeKey } from './config.js';
import * as dice from './dice.js';
import * as indeed from './indeed.js';
import { judge } from './leads.js';
import { bump, recordPollRun, pollRuns } from './dice-store.js';

const SITE = 'indeed';
export const indeedJobId = (jk) => `indeed:${jk}`;
const json = (v) => (v == null ? null : JSON.stringify(v));

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

/**
 * The configured searches (Seattle area), each followed by the same query in
 * every indeed.extra_locations entry: "Cloud Engineer · Remote" (nationwide),
 * "Cloud Engineer · CA" (statewide, no radius).
 */
export function searchesOf(cfg = refreshConfig()) {
  const i = cfg.indeed || {};
  const out = [];
  for (const s of (i.searches || []).filter((x) => x && x.query)) {
    out.push(s);
    for (const x of (i.extra_locations || []).filter((e) => e && e.location && e.enabled !== false)) {
      out.push({ name: `${s.name || s.query} · ${x.name || x.location}`, query: s.query, location: x.location, radius: x.radius ?? null, fromage: x.fromage, maxPages: x.max_pages });
    }
  }
  return out;
}

/**
 * The searches for the next run. Indeed answers a burst of ~30 pages with
 * HTTP 429 (2026-12-14), so each run takes the next `searches_per_run` of
 * them in turn: with 15 searches and 5 a run, each one comes round every 3 runs.
 * The turn is the number of Indeed runs recorded so far.
 */
export function nextBatch(cfg = refreshConfig()) {
  const all = searchesOf(cfg);
  const per = Math.max(1, cfg.indeed?.searches_per_run || all.length);
  const batches = Math.max(1, Math.ceil(all.length / per));
  const done = db.prepare(`SELECT COUNT(*) AS n FROM poll_runs WHERE site = ?`).get(SITE).n;
  const b = done % batches;
  return { searches: all.slice(b * per, b * per + per), batch: b + 1, batches };
}

export function pollSettings(cfg = refreshConfig()) {
  const i = cfg.indeed || {};
  const next = nextBatch(cfg);
  return {
    enabled: i.enabled !== false,
    searches: next.searches.map((s) => ({ name: s.name || s.query, path: indeed.searchPath(s, cfg) })),
    batch: `${next.batch}/${next.batches}`,
    rateLimitWaitMinutes: i.rate_limit_wait_minutes ?? 120,
    pollMinutes: i.poll_minutes ?? 60,
    jitterMinutes: i.jitter_minutes ?? 10,
    activeHours: i.active_hours ?? cfg.dice?.active_hours ?? [7, 21],
    pageDelayMs: i.page_delay_ms ?? [3000, 6000],
    detailDelayMs: i.detail_delay_ms ?? [3000, 6000],
    maxDetailsPerTick: i.max_details_per_tick ?? 15,
  };
}

const findJob = db.prepare(`SELECT job_id FROM jobs WHERE job_id = ?`);
const touchJob = db.prepare(`UPDATE jobs SET last_seen = ? WHERE job_id = ?`);
const touchSource = db.prepare(`UPDATE job_sources SET last_seen = ? WHERE source = 'indeed' AND external_id = ?`);
const insertJob = db.prepare(`
INSERT INTO jobs (job_id, title, company, location, work_model, employment, salary, posted_at, original_url, apply_url,
                  apply_type, easy_apply, source_list, first_seen, last_seen, status, status_at, fit_flags, dedupe_key,
                  source, pay_min, pay_max, pay_unit, search_name)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'indeed',?,?,?,?)`);
const insertSource = db.prepare(`
INSERT OR IGNORE INTO job_sources (source, external_id, job_id, url, list, source_score, first_seen, last_seen)
VALUES ('indeed', ?, ?, ?, ?, NULL, ?, ?)`);

/**
 * Store one search page. Returns what was found and, when there is a next
 * page and `page` < max_pages, the path to fetch next.
 * A page without job data, or one Indeed marks as a bot, is a block.
 */
export function ingestSearch({ search, page = 1, html } = {}) {
  const cfg = refreshConfig();
  const parsed = indeed.parseSearch(String(html || ''));
  if (!parsed) return { ok: false, block: true, error: 'Indeed sent a page without job results (a check page, sign-in, or a format change). Open Indeed in this tab, make sure search works, then press Run.' };
  if (parsed.bot) return { ok: false, block: true, error: 'Indeed marked the search as automated. Stopped; open Indeed and search by hand for a while before pressing Run.' };
  const out = { ok: true, found: 0, new: 0, passed: 0, old: 0, total: parsed.total, nextPath: null };
  // No matches still renders a few old filler cards.
  if (parsed.total === 0) return out;

  const s = searchesOf(cfg).find((x) => (x.name || x.query) === search) || { name: search || 'manual', query: '' };
  const maxAge = (cfg.indeed?.max_age_hours ?? 72) * 3600e3;
  const ts = nowIso();
  tx(() => {
    for (const j of parsed.jobs) {
      out.found++;
      const id = indeedJobId(j.jk);
      if (findJob.get(id)) { touchJob.run(ts, id); touchSource.run(ts, j.jk); continue; }
      if (j.expired || (j.postedAt && Date.now() - Date.parse(j.postedAt) > maxAge)) { out.old++; continue; }
      const why = dice.prefilter({ title: j.title, company: j.company, location: j.location, isRemote: j.isRemote, workplaceTypes: (j.workModel || '').split(', ').filter(Boolean), salary: j.salary }, cfg);
      insertJob.run(
        id, j.title, j.company, j.location, j.workModel, j.employment, j.salary, j.postedAt, j.url, j.url,
        j.indeedApply ? 'INDEED_APPLY' : null, j.indeedApply ? 1 : 0, `indeed:${s.name || s.query}`, ts, ts,
        why.length ? 'skipped' : 'discovered', ts, why.length ? json(why) : null, dedupeKey(j.company, j.title),
        j.pay.min, j.pay.max, j.pay.unit, s.name || s.query,
      );
      insertSource.run(j.jk, id, j.url, s.name || s.query, ts, ts);
      out.new++;
      if (!why.length) out.passed++;
    }
  });
  if (out.new) bump('indeed_jobs_new', out.new);
  const maxPages = s.maxPages ?? cfg.indeed?.max_pages ?? 2;
  if (parsed.nextStart && page < maxPages && s.query) out.nextPath = indeed.searchPath(s, cfg, parsed.nextStart);
  return out;
}

/** Jobs that passed the cheap filters and still need their job page, newest first. */
export function pendingDetails(limit = 15) {
  return db.prepare(`
SELECT job_id FROM jobs WHERE source = 'indeed' AND status = 'discovered' AND detail_at IS NULL
 ORDER BY first_seen DESC LIMIT ?`).all(limit).map((r) => r.job_id.slice(SITE.length + 1));
}

const updateDetail = db.prepare(`
UPDATE jobs SET description = ?, employment = COALESCE(employment, ?), work_model = COALESCE(work_model, ?),
  pay_min = COALESCE(pay_min, ?), pay_max = COALESCE(pay_max, ?), pay_unit = COALESCE(pay_unit, ?),
  apply_type = COALESCE(?, apply_type), easy_apply = CASE WHEN ? = 'INDEED_APPLY' THEN 1 ELSE easy_apply END,
  agency = ?, w2 = ?, matched_skills = ?, fit_score = ?, fit_why = ?, fit_flags = ?, status = ?, status_at = ?, detail_at = ?
WHERE job_id = ?`);

/** Store one job page: description, apply type, then filter and score. A taken-down job (empty html) is set aside. */
export function ingestDetail({ jk, html } = {}) {
  const id = indeedJobId(String(jk || '').toLowerCase());
  const row = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(id);
  if (!row) return { ok: false, error: `unknown job ${id}` };
  const ts = nowIso();
  const d = indeed.parseDetail(String(html || ''));
  if (!d) {
    db.prepare(`UPDATE jobs SET detail_at = ?, status = 'skipped', status_at = ?, fit_flags = ? WHERE job_id = ?`)
      .run(ts, ts, json([html ? 'detail_unparsed' : 'gone']), id);
    return { ok: false, error: html ? 'Indeed job page not recognized' : 'job taken down' };
  }
  const cfg = refreshConfig();
  const pay = row.pay_max != null ? { min: row.pay_min, max: row.pay_max, unit: row.pay_unit } : d.pay;
  const workModel = row.work_model || (d.isRemote ? 'Remote' : d.remoteWorkModel && /hybrid/i.test(d.remoteWorkModel) ? 'Hybrid' : null);
  const p = {
    title: row.title, company: row.company || d.company, employment: row.employment || d.employment, salary: row.salary, pay,
    location: row.location || d.location, isRemote: d.isRemote || /remote/i.test(row.work_model || ''), workModel,
    descriptionText: d.descriptionText, skills: [],
  };
  const { why, sc, status, agency } = judge(p, cfg, id);
  updateDetail.run(
    d.descriptionText.slice(0, 20000), d.employment, workModel, pay.min, pay.max, pay.unit, d.applyType, d.applyType,
    agency, sc.w2, json(sc.skills), sc.score, json(sc.why), why.length ? json(why) : null, status, ts, ts, id,
  );
  bump('indeed_details');
  if (status === 'shortlisted') bump('indeed_matched');
  return { ok: true, jobId: id, status, score: sc.score, applyType: d.applyType };
}

export const recordRun = (r) => recordPollRun({ ...r, site: SITE });
export const runs = (limit = 50) => pollRuns(limit, SITE);
