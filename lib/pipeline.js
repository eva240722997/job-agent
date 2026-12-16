/**
 * Read-side queries behind the MCP tools: pipeline status, job lists, one job
 * in full. Everything excludes do-not-target companies unless asked not to.
 */
import { db } from './db.js';
import { refreshConfig } from './config.js';

export const JOB_STATUSES = [
  'discovered', 'scored', 'shortlisted', 'skipped', 'people_found', 'outreach_drafted',
  'outreach_sent', 'replied', 'referral_secured', 'applied', 'interview_requested',
  'interview_scheduled', 'rejected', 'ghosted', 'closed',
];
export const OUTREACH_STATUSES = [
  'drafted', 'approved', 'sending', 'sent', 'accepted', 'replied', 'no_reply', 'bounced', 'failed', 'rejected', 'archived',
];

const DASHBOARD = `http://127.0.0.1:${process.env.PORT || 8787}`;

const countBy = (sql, ...args) =>
  Object.fromEntries(db.prepare(sql).all(...args).map((r) => [r.k ?? 'null', r.n]));

async function dashboardUp() {
  try {
    const r = await fetch(`${DASHBOARD}/health`, { signal: AbortSignal.timeout(600) });
    return r.ok;
  } catch {
    return false;
  }
}

/** One-screen summary of the whole pipeline. */
export async function pipelineStatus() {
  const cfg = refreshConfig();
  const one = (sql) => db.prepare(sql).get().n;
  return {
    candidate: { name: cfg.candidate.name, email: cfg.candidate.email },
    jobs: {
      total: one('SELECT COUNT(*) n FROM jobs'),
      byStatus: countBy('SELECT status k, COUNT(*) n FROM jobs GROUP BY status ORDER BY n DESC'),
      atExcludedCompanies: one('SELECT COUNT(*) n FROM jobs WHERE is_excluded(company)'),
      bySource: countBy('SELECT source k, COUNT(DISTINCT job_id) n FROM job_sources GROUP BY source'),
      lastSeenBySource: Object.fromEntries(db.prepare(
        'SELECT source k, MAX(last_seen) v FROM job_sources GROUP BY source').all().map((r) => [r.k, r.v])),
      newLast7Days: one(`SELECT COUNT(*) n FROM jobs WHERE first_seen >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 days')`),
    },
    people: {
      total: one('SELECT COUNT(*) n FROM contacts'),
      email: countBy('SELECT email_status k, COUNT(*) n FROM contacts GROUP BY email_status'),
      formerColleagues: one(`SELECT COUNT(*) n FROM contacts WHERE relationship = 'previous_company'`),
      alumni: one(`SELECT COUNT(*) n FROM contacts WHERE relationship = 'school'`),
      doNotContact: one('SELECT COUNT(*) n FROM contacts WHERE do_not_contact = 1'),
      atExcludedCompanies: one('SELECT COUNT(*) n FROM contacts WHERE no_contact(company)'),
    },
    outreach: {
      byStatus: countBy('SELECT status k, COUNT(*) n FROM outreach GROUP BY status'),
      awaitingApproval: one(`SELECT COUNT(*) n FROM outreach WHERE status = 'drafted'`),
    },
    targeting: {
      excludedCompanies: cfg.exclude.companies,
      noContactCompanies: cfg.exclude.no_contact_companies || [],   // jobs OK, never contact people there
      payFloor: `$${cfg.pay.salary_floor.toLocaleString('en-US')} / $${cfg.pay.hourly_floor}/hr`,
      caps: cfg.caps,
    },
    dashboard: { url: `${DASHBOARD}/`, running: await dashboardUp() },
  };
}

const clampInt = (v, lo, hi, dflt) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

/** Filtered, paged list of jobs with contact counts. */
export function listJobs(args = {}) {
  refreshConfig();
  const where = [];
  const vals = [];
  if (args.status) {
    const sts = [].concat(args.status).map(String);
    const bad = sts.filter((s) => !JOB_STATUSES.includes(s));
    if (bad.length) throw new Error(`unknown status ${bad.join(', ')}; use one of: ${JOB_STATUSES.join(', ')}`);
    where.push(`j.status IN (${sts.map(() => '?').join(',')})`);
    vals.push(...sts);
  }
  if (args.min_fit_score != null) { where.push('j.fit_score >= ?'); vals.push(Number(args.min_fit_score)); }
  if (args.source) {
    where.push('EXISTS (SELECT 1 FROM job_sources s WHERE s.job_id = j.job_id AND s.source = ?)');
    vals.push(String(args.source));
  }
  if (args.query) {
    where.push(`(j.title LIKE ? OR j.company LIKE ? OR j.location LIKE ?)`);
    const q = `%${String(args.query)}%`;
    vals.push(q, q, q);
  }
  if (!args.include_excluded) where.push('NOT is_excluded(j.company)');
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const order = args.sort === 'fit'
    ? 'j.fit_score IS NULL, j.fit_score DESC, j.last_seen DESC'
    : 'COALESCE(j.status_at, j.last_seen) DESC';
  const limit = clampInt(args.limit, 1, 100, 25);
  const offset = clampInt(args.offset, 0, 1e9, 0);

  const total = db.prepare(`SELECT COUNT(*) n FROM jobs j ${whereSql}`).get(...vals).n;
  const rows = db.prepare(`
    SELECT j.job_id AS jobId, j.title, j.company, j.location, j.work_model AS workModel,
           j.employment, j.salary, j.status, j.status_at AS statusAt,
           j.fit_score AS fitScore, j.score AS jobrightScore,
           j.first_seen AS firstSeen, j.last_seen AS lastSeen,
           COALESCE(j.original_url, j.jobright_url) AS url,
           (SELECT GROUP_CONCAT(source) FROM job_sources s WHERE s.job_id = j.job_id) AS sources,
           (SELECT COUNT(DISTINCT contact_id) FROM job_contacts jc WHERE jc.job_id = j.job_id) AS people,
           (SELECT COUNT(DISTINCT jc.contact_id) FROM job_contacts jc JOIN contacts c ON c.id = jc.contact_id
             WHERE jc.job_id = j.job_id AND c.email_status = 'found') AS peopleWithEmail,
           is_excluded(j.company) AS excluded
    FROM jobs j ${whereSql}
    ORDER BY ${order}
    LIMIT ? OFFSET ?`).all(...vals, limit, offset);
  return {
    total,
    returned: rows.length,
    offset,
    jobs: rows.map((r) => ({ ...r, excluded: !!r.excluded })),
  };
}

/** One job with its listings, people, outreach and events. */
export function getJob(jobId) {
  refreshConfig();
  if (!jobId) throw new Error('job_id is required');
  const job = db.prepare(`
    SELECT job_id AS jobId, title, company, location, work_model AS workModel, employment, salary,
           seniority, status, status_at AS statusAt, fit_score AS fitScore, fit_why AS fitWhy,
           fit_flags AS fitFlags, score AS jobrightScore, applied_at AS appliedAt, posted_at AS postedAt,
           original_url AS originalUrl, jobright_url AS jobrightUrl, summary,
           first_seen AS firstSeen, last_seen AS lastSeen, is_excluded(company) AS excluded
    FROM jobs WHERE job_id = ?`).get(String(jobId));
  if (!job) throw new Error(`no job with id ${jobId}`);

  const sources = db.prepare(`
    SELECT source, external_id AS externalId, url, list, source_score AS sourceScore,
           first_seen AS firstSeen, last_seen AS lastSeen
    FROM job_sources WHERE job_id = ? ORDER BY first_seen`).all(job.jobId);

  const people = db.prepare(`
    SELECT c.id AS contactId, c.full_name AS name, c.job_title AS title, c.company,
           c.linkedin_url AS linkedinUrl, c.email, c.email_status AS emailStatus,
           c.role_tag AS roleTag, c.relationship, c.do_not_contact AS doNotContact,
           GROUP_CONCAT(DISTINCT jc.bucket) AS buckets, no_contact(c.company) AS excluded
    FROM job_contacts jc JOIN contacts c ON c.id = jc.contact_id
    WHERE jc.job_id = ?
    GROUP BY c.id
    ORDER BY (c.relationship IS NULL), (c.email_status != 'found'), c.full_name`).all(job.jobId);

  const outreach = db.prepare(`
    SELECT o.id, o.contact_id AS contactId, c.full_name AS contactName, o.channel, o.kind,
           o.template, o.status, o.subject, o.to_email AS toEmail,
           o.created_at AS createdAt, o.sent_at AS sentAt, o.replied_at AS repliedAt
    FROM outreach o JOIN contacts c ON c.id = o.contact_id
    WHERE o.job_id = ? ORDER BY o.id`).all(job.jobId);

  const events = db.prepare(`
    SELECT at, kind, contact_id AS contactId, outreach_id AS outreachId, detail
    FROM events WHERE job_id = ? ORDER BY at`).all(job.jobId);

  return {
    ...job,
    excluded: !!job.excluded,
    fitFlags: job.fitFlags ? JSON.parse(job.fitFlags) : null,
    sources,
    people: people.map((p) => ({ ...p, excluded: !!p.excluded, doNotContact: !!p.doNotContact })),
    outreach,
    events: events.map((e) => ({ ...e, detail: e.detail ? JSON.parse(e.detail) : null })),
  };
}
