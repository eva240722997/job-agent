/**
 * The job-agent database: one SQLite file shared by the HTTP server (which the
 * Chrome extension talks to) and the MCP server (which Claude Code talks to).
 * WAL mode + a busy timeout let both processes use it at once.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ROOT, getConfig, isExcludedCompany, isNoContactCompany, dedupeKey } from './config.js';
import { migrate, outreachKey } from './migrations.js';

export const DB_PATH = process.env.JOB_AGENT_DB || resolve(ROOT, 'data/job-agent.db');

/** Open a database, set it up for shared use, and bring the schema up to date. */
export function openDb(path = DB_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  const conn = new DatabaseSync(path);
  conn.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
`);
  // is_excluded(company): 1 if the company is on the do-not-target list. The
  // list lives in targeting.json, so this is a JS function rather than a table.
  conn.function('is_excluded', { deterministic: false }, (company) =>
    isExcludedCompany(company, getConfig()) ? 1 : 0);
  // no_contact(company): 1 if nobody there may be contacted (is_excluded, or exclude.no_contact_companies).
  conn.function('no_contact', { deterministic: false }, (company) =>
    isNoContactCompany(company, getConfig()) ? 1 : 0);
  migrate(conn);
  return conn;
}

export const db = openDb();

export const nowIso = () => new Date().toISOString();

/* ------------------------------------------------------------------ jobs */

// Stages an application moves a job past (a referral comes before applying).
const BEFORE_APPLIED = ['discovered', 'scored', 'shortlisted', 'skipped', 'people_found',
  'outreach_drafted', 'outreach_sent', 'replied', 'referral_secured'].map((s) => `'${s}'`).join(',');

const upsertJobStmt = db.prepare(`
INSERT INTO jobs (job_id,title,company,company_id,location,work_model,employment,salary,
                  seniority,apply_status,applied_at,original_url,jobright_url,summary,score,
                  source_list,first_seen,last_seen,status,status_at,dedupe_key,source)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'jobright')
ON CONFLICT(job_id) DO UPDATE SET
  title=excluded.title, company=excluded.company, company_id=excluded.company_id,
  location=excluded.location, work_model=excluded.work_model, employment=excluded.employment,
  salary=excluded.salary, seniority=excluded.seniority, apply_status=excluded.apply_status,
  applied_at=COALESCE(excluded.applied_at, jobs.applied_at), original_url=excluded.original_url,
  jobright_url=excluded.jobright_url, summary=excluded.summary, score=excluded.score,
  source_list=excluded.source_list, last_seen=excluded.last_seen,
  dedupe_key=excluded.dedupe_key,
  status=CASE WHEN excluded.status = 'applied'
              AND jobs.status IN (${BEFORE_APPLIED})
         THEN 'applied' ELSE jobs.status END,
  status_at=CASE WHEN excluded.status = 'applied'
              AND jobs.status IN (${BEFORE_APPLIED})
         THEN excluded.status_at ELSE jobs.status_at END
`);

const upsertSourceStmt = db.prepare(`
INSERT INTO job_sources (source, external_id, job_id, url, list, source_score, first_seen, last_seen)
VALUES (?,?,?,?,?,?,?,?)
ON CONFLICT(source, external_id) DO UPDATE SET
  url=excluded.url, list=excluded.list, source_score=excluded.source_score, last_seen=excluded.last_seen
`);

/** Upsert a job harvested from JobRight (job_id = JobRight's id). */
export function upsertJob(j) {
  const ts = nowIso();
  const url = j.jobrightUrl ?? `https://jobright.ai/jobs/info/${j.jobId}`;
  // Only JobRight's applied list proves an application (applyStatus is only
  // documented there), so that is the one signal used.
  const applied = (j.sourceList ?? 'applied') === 'applied';
  const status = applied ? 'applied' : 'discovered';
  upsertJobStmt.run(
    j.jobId, j.title ?? '', j.company ?? null, j.companyId ?? null, j.location ?? null,
    j.workModel ?? null, j.employment ?? null, j.salary ?? null, j.seniority ?? null,
    j.applyStatus ?? null, j.appliedAt ?? null, j.originalUrl ?? null,
    url, j.summary ?? null, j.score ?? null, j.sourceList ?? 'applied', ts, ts,
    status, applied ? (j.appliedAt ?? ts) : ts, dedupeKey(j.company, j.title),
  );
  upsertSourceStmt.run('jobright', String(j.jobId), j.jobId, url, j.sourceList ?? 'applied', j.score ?? null, ts, ts);
}

/* -------------------------------------------------------------- contacts */

const upsertContactStmt = db.prepare(`
INSERT INTO contacts (linkedin_url, full_name, first_name, job_title, company, logo_url, shared_with, first_seen, last_seen)
VALUES (?,?,?,?,?,?,?,?,?)
ON CONFLICT(linkedin_url) DO UPDATE SET
  full_name=COALESCE(excluded.full_name, contacts.full_name),
  first_name=COALESCE(excluded.first_name, contacts.first_name),
  job_title=COALESCE(excluded.job_title, contacts.job_title),
  company=COALESCE(excluded.company, contacts.company),
  logo_url=COALESCE(excluded.logo_url, contacts.logo_url),
  shared_with=COALESCE(excluded.shared_with, contacts.shared_with),
  last_seen=excluded.last_seen
`);
const contactIdStmt = db.prepare(`SELECT id FROM contacts WHERE linkedin_url = ?`);

export function upsertContact(c) {
  const ts = nowIso();
  upsertContactStmt.run(
    c.linkedinUrl, c.fullName ?? null, c.firstName ?? deriveFirstName(c.fullName),
    c.jobTitle ?? null, c.company ?? null, c.logoUrl ?? null, c.sharedWith ?? null, ts, ts,
  );
  return contactIdStmt.get(c.linkedinUrl).id;
}

export function deriveFirstName(fullName) {
  if (!fullName) return null;
  return String(fullName).trim().split(/\s+/)[0] || null;
}

const linkStmt = db.prepare(
  `INSERT OR IGNORE INTO job_contacts (job_id, contact_id, bucket) VALUES (?,?,?)`,
);
const relationshipStmt = db.prepare(
  `UPDATE contacts SET relationship = COALESCE(relationship, ?) WHERE id = ?`,
);
export function linkJobContact(jobId, contactId, bucket = 'beyond_network') {
  linkStmt.run(jobId, contactId, bucket);
  if (bucket === 'previous_company' || bucket === 'school') relationshipStmt.run(bucket, contactId);
}

const setEmailStmt = db.prepare(
  `UPDATE contacts SET email=?, email_status=?, email_checked_at=? WHERE linkedin_url=?`,
);
export function recordEmailLookup(linkedinUrl, email) {
  const status = email ? 'found' : 'none';
  setEmailStmt.run(email ?? null, status, nowIso(), linkedinUrl);
  return status;
}

/* -------------------------------------------------------------- outreach */

const upsertEmailDraftStmt = db.prepare(`
INSERT INTO outreach (key, job_id, contact_id, channel, kind, template, to_email, subject,
                      body_html, body_text, status, created_at, updated_at)
VALUES (?,?,?,'email','initial',?,?,?,?,?,'drafted',?,?)
ON CONFLICT(key) DO UPDATE SET
  to_email=excluded.to_email, subject=excluded.subject, body_html=excluded.body_html,
  body_text=excluded.body_text, template=excluded.template, updated_at=excluded.updated_at
WHERE outreach.status = 'drafted'
`);

/** Write an email draft. An existing row is only overwritten while still 'drafted'. */
export function upsertEmailDraft(d) {
  const ts = nowIso();
  upsertEmailDraftStmt.run(
    outreachKey(d.jobId, d.contactId, 'email', 'initial'), d.jobId, d.contactId,
    d.template ?? 'referral', d.toEmail, d.subject, d.bodyHtml, d.bodyText, ts, ts,
  );
}

export function logEvent(kind, { jobId = null, contactId = null, outreachId = null, detail = null } = {}) {
  db.prepare('INSERT INTO events (at, kind, job_id, contact_id, outreach_id, detail) VALUES (?,?,?,?,?,?)')
    .run(nowIso(), kind, jobId, contactId, outreachId, detail == null ? null : JSON.stringify(detail));
}

const countBy = (sql) => Object.fromEntries(db.prepare(sql).all().map((r) => [r.k, r.n]));

/** Counts for the dashboard header. */
export const stats = () => ({
  jobs:            db.prepare(`SELECT COUNT(*) n FROM jobs`).get().n,
  jobsWithContacts:db.prepare(`SELECT COUNT(DISTINCT job_id) n FROM job_contacts`).get().n,
  contacts:        db.prepare(`SELECT COUNT(*) n FROM contacts`).get().n,
  emailsFound:     db.prepare(`SELECT COUNT(*) n FROM contacts WHERE email_status='found'`).get().n,
  emailsNone:      db.prepare(`SELECT COUNT(*) n FROM contacts WHERE email_status='none'`).get().n,
  emailsUnknown:   db.prepare(`SELECT COUNT(*) n FROM contacts WHERE email_status='unknown'`).get().n,
  jobsByStatus:    countBy(`SELECT status k, COUNT(*) n FROM jobs GROUP BY status`),
  outreach:        countBy(`SELECT status k, COUNT(*) n FROM outreach GROUP BY status`),
});
