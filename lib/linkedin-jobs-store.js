/**
 * LinkedIn jobs <-> database, and the server-side poller that reads them.
 *
 * The server fetches LinkedIn's public guest pages itself, without cookies, so
 * no LinkedIn account is involved (lib/linkedin-jobs.js). LinkedIn answers a
 * quick run of job pages with a bot-check page (2026-12-15: the third detail in
 * ten seconds), so the poller is slow on purpose: a few searches per run, job
 * pages one at a time with long gaps, and at the first check page or HTTP
 * 429/999 it stops and waits (rate_limit_wait_minutes). It never tries to get
 * past a check.
 *
 * Search cards get the cheap filters; the ones that pass wait for their job
 * page, which gives the description to filter and score on (lib/leads.js).
 * job_id is `linkedin:<id>`. By default only Easy Apply searches are read
 * (f_AL): Dice, Indeed and JobRight already bring the company-site jobs.
 */
import { db, nowIso } from './db.js';
import { refreshConfig, dedupeKey } from './config.js';
import * as dice from './dice.js';
import * as li from './linkedin-jobs.js';
import { judge } from './leads.js';
import { bump, recordPollRun, pollRuns } from './dice-store.js';

const SITE = 'linkedin';
export const liJobId = (id) => `${SITE}:${id}`;
const json = (v) => (v == null ? null : JSON.stringify(v));

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

/** linkedin_jobs settings with their defaults. Off unless enabled: true. */
export function settings(cfg = refreshConfig()) {
  const l = cfg.linkedin_jobs || {};
  return {
    enabled: l.enabled === true,
    searches: (l.searches || cfg.indeed?.searches || cfg.dice?.searches || []).filter((s) => s && s.query),
    places: l.places || [
      { name: 'Seattle', location: 'Seattle, Washington, United States', distance: 50 },
      { name: 'Remote', location: 'United States', workplace: 'remote' },
    ],
    easyApplyOnly: l.easy_apply_only !== false,
    postedHours: l.posted_hours ?? 24,
    maxPages: l.max_pages ?? 2,
    perRun: l.searches_per_run ?? 4,
    pollMinutes: l.poll_minutes ?? 60,
    jitterMinutes: l.jitter_minutes ?? 10,
    activeHours: l.active_hours ?? cfg.dice?.active_hours ?? [7, 21],
    pageDelayMs: l.page_delay_ms ?? [6000, 12000],
    detailDelayMs: l.detail_delay_ms ?? [40000, 80000],
    maxDetailsPerRun: l.max_details_per_run ?? 6,
    waitMinutes: l.rate_limit_wait_minutes ?? 120,
    maxAgeHours: l.max_age_hours ?? 72,
  };
}

/** Every search at every place: "SRE · Remote". */
export function searchesOf(cfg = refreshConfig()) {
  const st = settings(cfg);
  const out = [];
  for (const s of st.searches) {
    for (const p of st.places.filter((x) => x && x.location && x.enabled !== false)) {
      out.push({
        name: `${s.name || s.query} · ${p.name || p.location}`, query: s.query, location: p.location,
        distance: p.distance ?? null, workplace: p.workplace ?? null, postedHours: p.posted_hours ?? st.postedHours,
        easyApplyOnly: st.easyApplyOnly, maxPages: p.max_pages ?? st.maxPages,
      });
    }
  }
  return out;
}

/** The searches for the next run, in turn (the turn is the number of LinkedIn runs recorded). */
export function nextBatch(cfg = refreshConfig()) {
  const all = searchesOf(cfg);
  const per = Math.max(1, settings(cfg).perRun);
  const batches = Math.max(1, Math.ceil(all.length / per));
  const done = db.prepare(`SELECT COUNT(*) AS n FROM poll_runs WHERE site = ?`).get(SITE).n;
  const b = done % batches;
  return { searches: all.slice(b * per, b * per + per), batch: b + 1, batches };
}

const findJob = db.prepare(`SELECT job_id FROM jobs WHERE job_id = ?`);
const touchJob = db.prepare(`UPDATE jobs SET last_seen = ? WHERE job_id = ?`);
const touchSource = db.prepare(`UPDATE job_sources SET last_seen = ? WHERE source = 'linkedin' AND external_id = ?`);
const insertJob = db.prepare(`
INSERT INTO jobs (job_id, title, company, location, work_model, salary, posted_at, original_url, apply_url,
                  apply_type, easy_apply, source_list, first_seen, last_seen, status, status_at, fit_flags, dedupe_key,
                  source, pay_min, pay_max, pay_unit, search_name)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'linkedin',?,?,?,?)`);
const insertSource = db.prepare(`
INSERT OR IGNORE INTO job_sources (source, external_id, job_id, url, list, source_score, first_seen, last_seen)
VALUES ('linkedin', ?, ?, ?, ?, NULL, ?, ?)`);

/**
 * Store one search page. `search` is the name from searchesOf() (or a search
 * object). Returns { ok, found, new, passed, old, more } or { ok: false, block }.
 */
export function ingestSearch({ search, html } = {}) {
  const cfg = refreshConfig();
  const parsed = li.parseSearch(html);
  if (!parsed) return { ok: false, block: true, error: 'LinkedIn sent a page without job cards (a check page or a format change).' };
  const s = typeof search === 'object' && search
    ? search
    : searchesOf(cfg).find((x) => x.name === search) || { name: search || 'manual', query: '', workplace: null, easyApplyOnly: false };
  const out = { ok: true, found: 0, new: 0, passed: 0, old: 0, more: parsed.count >= 10 };
  const maxAge = settings(cfg).maxAgeHours * 3600e3;
  const ts = nowIso();
  const remoteSearch = /remote/i.test(s.workplace || '');
  const workModel = remoteSearch && !/hybrid|onsite/i.test(s.workplace || '') ? 'Remote' : /hybrid/i.test(s.workplace || '') ? 'Hybrid' : null;
  tx(() => {
    for (const j of parsed.jobs) {
      out.found++;
      const id = liJobId(j.id);
      if (findJob.get(id)) { touchJob.run(ts, id); touchSource.run(ts, j.id); continue; }
      if (j.postedAt && Date.now() - Date.parse(j.postedAt) > maxAge + 864e5) { out.old++; continue; }
      const wm = workModel || (j.isRemote ? 'Remote' : null);
      const why = dice.prefilter({
        title: j.title, company: j.company, location: j.location, isRemote: wm === 'Remote',
        workplaceTypes: wm ? [wm] : [], salary: j.salary,
      }, cfg);
      const easy = s.easyApplyOnly || j.easyApply ? 1 : null;
      insertJob.run(
        id, j.title, j.company, j.location, wm, j.salary, j.postedAt, j.url, j.url,
        easy ? 'LINKEDIN_EASY_APPLY' : null, easy, `linkedin:${s.name}`, ts, ts,
        why.length ? 'skipped' : 'discovered', ts, why.length ? json(why) : null, dedupeKey(j.company, j.title),
        j.pay.min, j.pay.max, j.pay.unit, s.name,
      );
      insertSource.run(j.id, id, j.url, s.name, ts, ts);
      out.new++;
      if (!why.length) out.passed++;
    }
  });
  if (out.new) bump('linkedin_jobs_new', out.new);
  return out;
}

/** Jobs that passed the cheap filters and still need their job page, newest first. */
export function pendingDetails(limit = 6) {
  return db.prepare(`
SELECT job_id FROM jobs WHERE source = 'linkedin' AND status = 'discovered' AND detail_at IS NULL
 ORDER BY first_seen DESC LIMIT ?`).all(limit).map((r) => r.job_id.slice(SITE.length + 1));
}

const updateDetail = db.prepare(`
UPDATE jobs SET description = ?, employment = COALESCE(employment, ?), seniority = COALESCE(seniority, ?),
  salary = COALESCE(salary, ?), pay_min = COALESCE(pay_min, ?), pay_max = COALESCE(pay_max, ?), pay_unit = COALESCE(pay_unit, ?),
  apply_type = ?, easy_apply = ?, apply_url = COALESCE(?, apply_url),
  agency = ?, w2 = ?, matched_skills = ?, fit_score = ?, fit_why = ?, fit_flags = ?, status = ?, status_at = ?, detail_at = ?
WHERE job_id = ?`);

/** A check page instead of a job page: LinkedIn's script-and-refresh bot check. */
export const isCheckPage = (html) => /http-equiv="refresh"[^>]*linkedin\.com/i.test(String(html || '')) && !/top-card-layout/.test(String(html || ''));

/**
 * Store one job page: description and apply type, then filter and score.
 * A check page is a block (nothing is changed); a closed job is set aside.
 */
export function ingestDetail({ id, html } = {}) {
  const jobId = liJobId(String(id || ''));
  const row = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
  if (!row) return { ok: false, error: `unknown job ${jobId}` };
  if (isCheckPage(html)) return { ok: false, block: true, error: 'LinkedIn sent a bot-check page' };
  const ts = nowIso();
  const d = li.parseDetail(html);
  if (!d || d.closed) {
    db.prepare(`UPDATE jobs SET detail_at = ?, status = 'skipped', status_at = ?, fit_flags = ? WHERE job_id = ?`)
      .run(ts, ts, json([d ? 'closed' : html ? 'detail_unparsed' : 'gone']), jobId);
    return { ok: false, error: d ? 'job closed' : 'job page not recognized' };
  }
  const cfg = refreshConfig();
  const pay = row.pay_max != null ? { min: row.pay_min, max: row.pay_max, unit: row.pay_unit } : d.pay;
  const p = {
    title: row.title, company: row.company || d.company, employment: d.employment, salary: row.salary || d.salary, pay,
    location: row.location || d.location, isRemote: /remote/i.test(row.work_model || '') || d.isRemote,
    workModel: row.work_model, descriptionText: d.descriptionText, skills: [],
  };
  const { why, sc, status, agency } = judge(p, cfg, jobId);
  const easy = d.easyApply === true || (d.easyApply == null && row.easy_apply === 1);
  updateDetail.run(
    d.descriptionText.slice(0, 20000), d.employment, d.seniority, d.salary, pay.min, pay.max, pay.unit,
    easy ? 'LINKEDIN_EASY_APPLY' : d.easyApply === false ? 'COMPANY_SITE' : row.apply_type, easy ? 1 : 0, d.applyUrl,
    agency, sc.w2, json(sc.skills), sc.score, json(sc.why), why.length ? json(why) : null, status, ts, ts, jobId,
  );
  bump('linkedin_details');
  if (status === 'shortlisted') bump('linkedin_matched');
  return { ok: true, jobId, status, score: sc.score, easyApply: easy };
}

export const recordRun = (r) => recordPollRun({ ...r, site: SITE });
export const runs = (limit = 50) => pollRuns(limit, SITE);

/* ---------------------------------------------------------------- poller */

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const between = ([a, b]) => a + Math.random() * Math.max(0, b - a);
let pausedUntil = 0;
let running = false;

export const state = () => ({ running, pausedUntil: pausedUntil ? new Date(pausedUntil).toISOString() : null });

/**
 * One run: the next batch of searches, then a few job pages. Stops at the
 * first block and pauses the poller. fetchImpl and sleep are for tests.
 */
export async function runOnce({ trigger = 'timer', fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), force = false } = {}) {
  const cfg = refreshConfig();
  const st = settings(cfg);
  if (running) return { ok: false, error: 'already running' };
  if (!force && Date.now() < pausedUntil) return { ok: false, paused: true, until: new Date(pausedUntil).toISOString() };
  running = true;
  const startedAt = nowIso();
  const r = { pages: 0, found: 0, newJobs: 0, details: 0, matched: 0, error: null };
  const get = async (url) => {
    const res = await fetchImpl(url, { headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9', accept: 'text/html' }, redirect: 'manual' });
    const body = res.status === 200 ? await res.text() : '';
    return { status: res.status, body };
  };
  const block = (why) => { r.error = `blocked: ${why}`; pausedUntil = Date.now() + st.waitMinutes * 60e3; };
  const batch = nextBatch(cfg);
  try {
    outer: for (const s of batch.searches) {
      for (let page = 0; page < s.maxPages; page++) {
        if (r.pages) await sleep(between(st.pageDelayMs));
        const { status, body } = await get(li.searchUrl(s, page * 10));
        r.pages++;
        if (status !== 200) { block(`HTTP ${status} on search`); break outer; }
        const out = ingestSearch({ search: s, html: body });
        if (!out.ok) { block(out.error); break outer; }
        r.found += out.found; r.newJobs += out.new;
        if (!out.more) break;
      }
    }
    if (!r.error) {
      for (const id of pendingDetails(st.maxDetailsPerRun)) {
        await sleep(between(st.detailDelayMs));
        const { status, body } = await get(li.detailUrl(id));
        if (status === 404 || status === 410) { ingestDetail({ id, html: '' }); continue; }
        if (status !== 200) { block(`HTTP ${status} on job page`); break; }
        const out = ingestDetail({ id, html: body });
        if (out.block) { block(out.error); break; }
        r.details++;
        if (out.status === 'shortlisted') r.matched++;
      }
    }
  } catch (e) {
    r.error = String(e && e.message || e).slice(0, 300);
  } finally {
    running = false;
  }
  recordRun({ trigger, startedAt, finishedAt: nowIso(), searches: batch.searches.length, ...r });
  return { ok: !r.error, batch: `${batch.batch}/${batch.batches}`, ...r, pausedUntil: state().pausedUntil };
}

let timer = null;
/** Start the timer: one run every poll_minutes (± jitter) within active_hours, while enabled. */
export function startPoller({ log = console.log } = {}) {
  if (timer) return;
  const tick = async () => {
    let next = 60 * 60e3;
    try {
      const cfg = refreshConfig();
      const st = settings(cfg);
      next = (st.pollMinutes + (Math.random() * 2 - 1) * st.jitterMinutes) * 60e3;
      const h = new Date().getHours();
      const [from, to] = st.activeHours;
      if (st.enabled && h >= from && h < to) {
        const out = await runOnce({ trigger: 'timer' });
        log(`[linkedin-jobs] ${JSON.stringify(out)}`);
      }
    } catch (e) {
      log(`[linkedin-jobs] ${e.message}`);
    }
    timer = setTimeout(tick, Math.max(5 * 60e3, next));
    timer.unref?.();
  };
  timer = setTimeout(tick, 90e3);   // first run 1.5 min after start
  timer.unref?.();
}
