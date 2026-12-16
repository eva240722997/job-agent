/**
 * What the Dice, JobRight and Indeed adapters share: which jobs the panel and
 * sheet list, and how a job with its full text is filtered and scored.
 */
import { db } from './db.js';
import { refreshConfig, dedupeKey, skipsClearance } from './config.js';
import * as dice from './dice.js';

/**
 * The roles the panel and sheet list: every Dice and Indeed job, and the
 * JobRight jobs read from the Recommended list (detail_at set). The 140-odd
 * jobs only known from JobRight's Applied list stay out.
 */
export const LEAD = (a = '') => `(${a}source IN ('dice','indeed','linkedin') OR (${a}source = 'jobright' AND ${a}detail_at IS NOT NULL))`;

/**
 * A live role with the same company + title from the last 14 days, or one you
 * applied to. Only scored copies count, so the first copy read keeps its place.
 */
export function duplicateOf(id, key) {
  const applied = db.prepare(`SELECT job_id FROM jobs WHERE dedupe_key = ? AND job_id != ? AND (status = 'applied' OR applied_at IS NOT NULL) LIMIT 1`).get(key, id);
  if (applied) return { reason: 'applied_before', jobId: applied.job_id };
  const since = new Date(Date.now() - 14 * 864e5).toISOString();
  const twin = db.prepare(`
SELECT job_id FROM jobs
 WHERE dedupe_key = ? AND job_id != ? AND first_seen >= ? AND status NOT IN ('skipped','discovered') AND ${LEAD()}
 ORDER BY first_seen LIMIT 1`).get(key, id, since);
  return twin ? { reason: 'duplicate', jobId: twin.job_id } : null;
}

/**
 * Filter and score one job whose text we have (JobRight list item, Indeed job page).
 * p: { title, company, employment, salary, pay, location, locations[], isRemote,
 *      workModel ("Remote, Hybrid"), descriptionText, skills[], clearance }
 */
export function judge(p, cfg = refreshConfig(), id = p.jobId) {
  const workplaceTypes = String(p.workModel || '').split(', ').filter(Boolean);
  const j = {
    title: p.title, company: p.company, employmentType: p.employment, salary: p.salary, pay: p.pay,
    location: (p.locations || []).join(' | ') || p.location, isRemote: p.isRemote, workplaceTypes,
  };
  const d = { descriptionText: p.descriptionText || '', skills: p.skills || [], contractTypes: [] };
  const why = [...dice.prefilter(j, cfg), ...dice.postfilter(j, d, cfg)];
  if (p.clearance && skipsClearance(cfg) && !why.some((w) => w.startsWith('clearance'))) why.push('clearance:flag');
  const dup = duplicateOf(id, dedupeKey(p.company, p.title));
  if (dup) why.push(dup.reason);
  const sc = dice.scoreJob(j, d, cfg);
  const status = why.length ? 'skipped' : dice.shortlistStatus(sc.score, { clearance: dice.needsClearance(d.descriptionText, cfg, !!p.clearance), boardScore: p.jobrightScore ?? null }, cfg);
  return { why: [...new Set(why)], sc, status, agency: dice.isAgency({ company: p.company, text: d.descriptionText }) ? 1 : 0 };
}

let rejudgedFor = null;
const parseJ = (s, d = null) => { try { return s == null ? d : JSON.parse(s); } catch { return d; } };

/**
 * Re-check skipped jobs against the current targeting.json, so a change there
 * (titles, excluded companies, the clearance switch, pay floor) also reaches
 * jobs already seen. Jobs with their text are filtered and scored again; jobs
 * skipped on the card alone (Indeed, JobRight) go back to 'discovered' for
 * their detail. Dice jobs without detail are dice-store refilter()'s. Your own
 * skips ("manual"), duplicates and jobs you applied to before stay as they are.
 * Runs once per config load unless forced.
 */
export function rejudge(cfg = refreshConfig(), { force = false } = {}) {
  if (!force && rejudgedFor === cfg) return { checked: 0, reopened: [], reflagged: 0 };
  rejudgedFor = cfg;
  const KEEP = ['manual', 'duplicate', 'applied_before', 'detail_unparsed'];
  const rows = db.prepare(`
SELECT * FROM jobs WHERE status = 'skipped' AND ${LEAD()}
   AND (detail_at IS NOT NULL OR source != 'dice')`).all();
  const ts = new Date().toISOString();
  const reopened = [];
  let reflagged = 0;
  const flagsOnly = db.prepare(`UPDATE jobs SET fit_flags = ? WHERE job_id = ?`);
  const open = db.prepare(`UPDATE jobs SET status = ?, status_at = ?, fit_flags = NULL, fit_score = ?, fit_why = ?, matched_skills = ?, w2 = ? WHERE job_id = ?`);
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const flags = parseJ(r.fit_flags, []) || [];
      if (flags.some((f) => KEEP.includes(f))) continue;
      const pay = r.pay_max != null ? { min: r.pay_min, max: r.pay_max, unit: r.pay_unit } : null;
      const j = {
        title: r.title, company: r.company, employmentType: r.employment, salary: r.salary, pay,
        location: r.location, workplaceTypes: (r.work_model || '').split(', ').filter(Boolean), isRemote: /remote/i.test(r.work_model || ''),
      };
      const hasText = !!r.description;
      const d = { descriptionText: r.description || '', skills: parseJ(r.skills, []) || [], contractTypes: parseJ(r.contract_types, []) || [] };
      let why = dice.prefilter(j, cfg);
      if (hasText) why.push(...dice.postfilter(j, d, cfg));
      // JobRight's own "clearance required" tag is only on the stored flags.
      if (flags.includes('clearance:flag') && skipsClearance(cfg) && !why.some((w) => w.startsWith('clearance'))) why.push('clearance:flag');
      if (!why.length) {
        const dup = duplicateOf(r.job_id, r.dedupe_key || dedupeKey(r.company, r.title));
        if (dup) why.push(dup.reason);
      }
      why = [...new Set(why)];
      if (why.length) {
        const next = JSON.stringify(why);
        if (next !== r.fit_flags) { flagsOnly.run(next, r.job_id); reflagged++; }
        continue;
      }
      if (!hasText && !r.detail_at) {
        open.run('discovered', ts, r.fit_score, r.fit_why, r.matched_skills, r.w2, r.job_id);
        reopened.push({ jobId: r.job_id, title: r.title, company: r.company, status: 'discovered', was: flags });
        continue;
      }
      const sc = dice.scoreJob(j, d, cfg);
      const status = dice.shortlistStatus(sc.score, { clearance: dice.needsClearance(d.descriptionText, cfg, flags.includes('clearance:flag')), boardScore: r.score ?? null }, cfg);
      open.run(status, ts, sc.score, JSON.stringify(sc.why), JSON.stringify(sc.skills), sc.w2, r.job_id);
      reopened.push({ jobId: r.job_id, title: r.title, company: r.company, status, score: sc.score, was: flags });
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { checked: rows.length, reopened, reflagged };
}
