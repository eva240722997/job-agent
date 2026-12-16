/**
 * JobRight <-> database. The extension reads your Recommended list in a
 * jobright.ai tab and posts each page here (lib/jobright.js parses it).
 *
 * - A job whose apply link is a Dice post becomes a Dice lead: the Dice agent
 *   reads that post next tick, which gives the recruiter and the apply-to email.
 * - Every other job is filtered and scored with the Dice rules (title, excluded
 *   companies, location, pay floor, clearance, C2C-only) and lands in the side
 *   panel and the roles sheet with the employer's own apply link.
 * job_id is JobRight's id, the same id the Applied-list sync uses, so a job you
 * applied to through JobRight is one row.
 */
import { db, nowIso } from './db.js';
import { refreshConfig, dedupeKey } from './config.js';
import { parseItem } from './jobright.js';
import { judge } from './leads.js';
import { addLead, bump, recordPollRun, pollRuns } from './dice-store.js';

const SITE = 'jobright';
const json = (v) => (v == null ? null : JSON.stringify(v));

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function pollSettings(cfg = refreshConfig()) {
  const j = cfg.jobright || {};
  return {
    enabled: j.enabled !== false,
    pollMinutes: j.poll_minutes ?? 60,
    jitterMinutes: j.jitter_minutes ?? 10,
    activeHours: j.active_hours ?? cfg.dice?.active_hours ?? [7, 21],
    maxPages: j.max_pages ?? 20,
    pageDelayMs: j.page_delay_ms ?? [1500, 3000],
  };
}

const findJob = db.prepare(`SELECT job_id, status, detail_at FROM jobs WHERE job_id = ?`);
const touch = db.prepare(`UPDATE jobs SET last_seen = ?, score = COALESCE(?, score) WHERE job_id = ?`);
const upsertSource = db.prepare(`
INSERT INTO job_sources (source, external_id, job_id, url, list, source_score, first_seen, last_seen)
VALUES ('jobright', ?, ?, ?, 'recommend', ?, ?, ?)
ON CONFLICT(source, external_id) DO UPDATE SET source_score = excluded.source_score, last_seen = excluded.last_seen`);

const COLS = `title, company, company_id, location, work_model, employment, salary, seniority, summary,
  posted_at, original_url, jobright_url, apply_url, apply_type, score, fit_score, fit_why, fit_flags,
  dedupe_key, agency, w2, pay_min, pay_max, pay_unit, skills, matched_skills, description, detail_at, search_name`;
const NCOLS = COLS.split(',').length;
const insertJob = db.prepare(`
INSERT INTO jobs (job_id, source, source_list, first_seen, last_seen, status, status_at, ${COLS})
VALUES (?, 'jobright', 'recommend', ?, ?, ?, ?, ${Array(NCOLS).fill('?').join(',')})`);
// A job first seen on the Applied list: fill in the details, keep its status.
const enrichJob = db.prepare(`
UPDATE jobs SET ${COLS.split(',').map((c) => `${c.trim()} = ?`).join(', ')}, last_seen = ?, source = 'jobright'
 WHERE job_id = ?`);

/** Store one page of the Recommended list. */
export function ingestRecommend({ items } = {}) {
  if (!Array.isArray(items)) return { ok: false, error: 'items must be the jobList array' };
  const cfg = refreshConfig();
  const ts = nowIso();
  const out = { ok: true, found: 0, new: 0, known: 0, matched: 0, diceNew: 0, diceKnown: 0, skippedDeleted: 0 };
  for (const it of items) {
    const p = parseItem(it);
    if (!p || !p.title) continue;
    out.found++;
    if (p.deleted) { out.skippedDeleted++; continue; }

    if (p.diceGuid) {
      const lead = addLead(p, { via: 'JobRight', cfg });
      upsertSource.run(p.jobId, lead.jobId, p.url, p.jobrightScore, ts, ts);
      if (lead.isNew) out.diceNew++; else out.diceKnown++;
      continue;
    }

    const row = findJob.get(p.jobId);
    if (row && row.detail_at) {
      touch.run(ts, p.jobrightScore, p.jobId);
      upsertSource.run(p.jobId, p.jobId, p.url, p.jobrightScore, ts, ts);
      out.known++;
      continue;
    }

    const { why, sc, status, agency } = judge(p, cfg);
    const vals = [
      p.title, p.company, p.companyId, p.location, p.workModel, p.employment, p.salary, p.seniority, p.summary,
      p.postedAt, p.applyUrl, p.url, p.applyUrl, 'APPLY_TO_URL', p.jobrightScore, sc.score, json(sc.why),
      why.length ? json(why) : null, dedupeKey(p.company, p.title), agency, sc.w2,
      p.pay.min, p.pay.max, p.pay.unit, json(p.skills), json(sc.skills), p.descriptionText.slice(0, 20000), ts, 'JobRight',
    ];
    tx(() => {
      if (row) enrichJob.run(...vals, ts, p.jobId);
      else insertJob.run(p.jobId, ts, ts, status, ts, ...vals);
      upsertSource.run(p.jobId, p.jobId, p.url, p.jobrightScore, ts, ts);
    });
    if (row) { out.known++; continue; }
    out.new++;
    if (status === 'shortlisted') out.matched++;
  }
  if (out.new) bump('jobright_jobs_new', out.new);
  if (out.matched) bump('jobright_matched', out.matched);
  return out;
}

export const recordRun = (r) => recordPollRun({ ...r, site: SITE });
export const runs = (limit = 50) => pollRuns(limit, SITE);
