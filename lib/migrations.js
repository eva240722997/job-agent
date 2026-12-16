/**
 * Schema migrations, tracked with PRAGMA user_version.
 *
 *   0 -> 1  the original email-agent schema (CREATE ... IF NOT EXISTS, so a
 *           database made by email-agent passes through unchanged)
 *   1 -> 2  job-agent foundation: job status + fit columns, job_sources,
 *           contact flags, outreach (replaces drafts), events
 *   2 -> 3  Dice adapter: job columns for the sheet, contacts rebuilt with an
 *           optional linkedin_url + dice_profile_id, Gmail ids on outreach,
 *           searches, poll_runs, daily_counters
 *
 * Each step runs in its own BEGIN IMMEDIATE transaction and re-reads the
 * version inside the lock, so two processes opening the database at once
 * (HTTP server + MCP server) cannot both apply a step.
 */
import { htmlToText } from './templates.js';
import { dedupeKey } from './config.js';

const now = () => new Date().toISOString();

export const MIGRATIONS = [
  /* ---------------------------------------------------------------- 1 */
  function legacySchema(db) {
    db.exec(`
CREATE TABLE IF NOT EXISTS jobs (
  job_id        TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  company       TEXT,
  company_id    TEXT,
  location      TEXT,
  work_model    TEXT,
  employment    TEXT,
  salary        TEXT,
  seniority     TEXT,
  apply_status  INTEGER,
  applied_at    TEXT,
  original_url  TEXT,
  jobright_url  TEXT,
  summary       TEXT,
  score         REAL,
  source_list   TEXT,
  first_seen    TEXT NOT NULL,
  last_seen     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contacts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  linkedin_url  TEXT NOT NULL UNIQUE,
  full_name     TEXT,
  first_name    TEXT,
  job_title     TEXT,
  company       TEXT,
  logo_url      TEXT,
  email         TEXT,
  email_status  TEXT NOT NULL DEFAULT 'unknown',
  email_checked_at TEXT,
  first_seen    TEXT NOT NULL,
  last_seen     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS job_contacts (
  job_id     TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  bucket     TEXT NOT NULL DEFAULT 'beyond_network',
  PRIMARY KEY (job_id, contact_id, bucket)
);
CREATE TABLE IF NOT EXISTS drafts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id      TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  contact_id  INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  to_email    TEXT NOT NULL,
  subject     TEXT NOT NULL,
  body_html   TEXT NOT NULL,
  template    TEXT NOT NULL DEFAULT 'referral',
  status      TEXT NOT NULL DEFAULT 'draft',
  error       TEXT,
  message_id  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  sent_at     TEXT,
  UNIQUE (job_id, contact_id)
);
CREATE INDEX IF NOT EXISTS idx_contacts_status ON contacts(email_status);
CREATE INDEX IF NOT EXISTS idx_drafts_status   ON drafts(status);
CREATE INDEX IF NOT EXISTS idx_jc_contact      ON job_contacts(contact_id);
`);
  },

  /* ---------------------------------------------------------------- 2 */
  function jobAgentFoundation(db) {
    const ts = now();

    // Jobs: where each one is in the pipeline, plus our own fit score (the
    // existing `score` column stays JobRight's match score).
    db.exec(`
ALTER TABLE jobs ADD COLUMN status     TEXT NOT NULL DEFAULT 'discovered';
ALTER TABLE jobs ADD COLUMN status_at  TEXT;
ALTER TABLE jobs ADD COLUMN fit_score  INTEGER;
ALTER TABLE jobs ADD COLUMN fit_why    TEXT;
ALTER TABLE jobs ADD COLUMN fit_flags  TEXT;
ALTER TABLE jobs ADD COLUMN posted_at  TEXT;
ALTER TABLE jobs ADD COLUMN dedupe_key TEXT;
UPDATE jobs SET status = 'applied', status_at = COALESCE(applied_at, last_seen)
 WHERE source_list = 'applied';
CREATE INDEX idx_jobs_status ON jobs(status);
CREATE INDEX idx_jobs_dedupe ON jobs(dedupe_key);
`);
    const setKey = db.prepare('UPDATE jobs SET dedupe_key = ? WHERE job_id = ?');
    for (const j of db.prepare('SELECT job_id, company, title FROM jobs').all()) {
      setKey.run(dedupeKey(j.company, j.title), j.job_id);
    }

    // One row per site listing. A job found on JobRight and LinkedIn has two.
    db.exec(`
CREATE TABLE job_sources (
  source       TEXT NOT NULL,
  external_id  TEXT NOT NULL,
  job_id       TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
  url          TEXT,
  list         TEXT,
  source_score REAL,
  first_seen   TEXT NOT NULL,
  last_seen    TEXT NOT NULL,
  PRIMARY KEY (source, external_id)
);
CREATE INDEX idx_job_sources_job ON job_sources(job_id);
INSERT INTO job_sources (source, external_id, job_id, url, list, source_score, first_seen, last_seen)
SELECT 'jobright', job_id, job_id, jobright_url, source_list, score, first_seen, last_seen FROM jobs;
`);

    // People: role, relationship and a manual do-not-contact switch.
    db.exec(`
ALTER TABLE contacts ADD COLUMN role_tag       TEXT;
ALTER TABLE contacts ADD COLUMN relationship   TEXT;
ALTER TABLE contacts ADD COLUMN do_not_contact INTEGER NOT NULL DEFAULT 0;
ALTER TABLE contacts ADD COLUMN notes          TEXT;
UPDATE contacts SET relationship = (
  SELECT jc.bucket FROM job_contacts jc
   WHERE jc.contact_id = contacts.id AND jc.bucket IN ('previous_company', 'school')
   ORDER BY jc.bucket LIMIT 1);
ALTER TABLE job_contacts ADD COLUMN source   TEXT NOT NULL DEFAULT 'jobright';
ALTER TABLE job_contacts ADD COLUMN priority INTEGER;
`);

    // Outreach: every message to a person, on any channel. Replaces drafts.
    db.exec(`
CREATE TABLE outreach (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  key         TEXT NOT NULL UNIQUE,
  job_id      TEXT REFERENCES jobs(job_id) ON DELETE CASCADE,
  contact_id  INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  channel     TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'initial',
  template    TEXT,
  to_email    TEXT,
  subject     TEXT,
  body_html   TEXT,
  body_text   TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'drafted',
  error       TEXT,
  thread_ref  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  approved_at TEXT,
  sent_at     TEXT,
  replied_at  TEXT
);
CREATE INDEX idx_outreach_status  ON outreach(status);
CREATE INDEX idx_outreach_contact ON outreach(contact_id);
CREATE INDEX idx_outreach_job     ON outreach(job_id);
`);
    // Drafts from email-agent were written under an older identity and never
    // sent. Keep them as history ('archived') so they never reach the queue.
    const legacy = db.prepare('SELECT * FROM drafts').all();
    const ins = db.prepare(`
INSERT INTO outreach (key, job_id, contact_id, channel, kind, template, to_email, subject,
                      body_html, body_text, status, error, thread_ref, created_at, updated_at, sent_at)
VALUES (?, ?, ?, 'email', 'initial', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const d of legacy) {
      const status = d.status === 'sent' ? 'sent' : 'archived';
      ins.run(outreachKey(d.job_id, d.contact_id, 'email', 'initial'), d.job_id, d.contact_id,
        d.template, d.to_email, d.subject, d.body_html, htmlToText(d.body_html), status,
        d.error, d.message_id, d.created_at, ts, d.sent_at);
    }
    db.exec('DROP TABLE drafts;');

    // Everything that happens, for follow-ups and the weekly funnel.
    db.exec(`
CREATE TABLE events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  kind        TEXT NOT NULL,
  job_id      TEXT REFERENCES jobs(job_id) ON DELETE SET NULL,
  contact_id  INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  outreach_id INTEGER REFERENCES outreach(id) ON DELETE SET NULL,
  detail      TEXT
);
CREATE INDEX idx_events_kind ON events(kind, at);
`);
    db.prepare('INSERT INTO events (at, kind, detail) VALUES (?, ?, ?)').run(
      ts, 'schema_migrated',
      JSON.stringify({ to: 2, legacyDraftsArchived: legacy.filter((d) => d.status !== 'sent').length }),
    );
  },

  /* ---------------------------------------------------------------- 3 */
  Object.assign(function diceAdapter(db) {
    // Jobs: what the Dice cards, the roles sheet and the scorer need. Generic
    // names, so Indeed and LinkedIn can fill the same columns later.
    db.exec(`
ALTER TABLE jobs ADD COLUMN source           TEXT;
ALTER TABLE jobs ADD COLUMN end_client       TEXT;
ALTER TABLE jobs ADD COLUMN agency           INTEGER;
ALTER TABLE jobs ADD COLUMN employer_type    TEXT;
ALTER TABLE jobs ADD COLUMN w2               TEXT;
ALTER TABLE jobs ADD COLUMN contract_types   TEXT;
ALTER TABLE jobs ADD COLUMN contract_term    TEXT;
ALTER TABLE jobs ADD COLUMN pay_min          REAL;
ALTER TABLE jobs ADD COLUMN pay_max          REAL;
ALTER TABLE jobs ADD COLUMN pay_unit         TEXT;
ALTER TABLE jobs ADD COLUMN easy_apply       INTEGER;
ALTER TABLE jobs ADD COLUMN apply_type       TEXT;
ALTER TABLE jobs ADD COLUMN apply_email      TEXT;
ALTER TABLE jobs ADD COLUMN apply_email_kind TEXT;
ALTER TABLE jobs ADD COLUMN apply_url        TEXT;
ALTER TABLE jobs ADD COLUMN other_emails     TEXT;
ALTER TABLE jobs ADD COLUMN poster_phone     TEXT;
ALTER TABLE jobs ADD COLUMN skills           TEXT;
ALTER TABLE jobs ADD COLUMN matched_skills   TEXT;
ALTER TABLE jobs ADD COLUMN description      TEXT;
ALTER TABLE jobs ADD COLUMN cluster_id       TEXT;
ALTER TABLE jobs ADD COLUMN search_name      TEXT;
ALTER TABLE jobs ADD COLUMN detail_at        TEXT;
UPDATE jobs SET source = 'jobright';
CREATE INDEX idx_jobs_source  ON jobs(source, first_seen);
CREATE INDEX idx_jobs_cluster ON jobs(cluster_id);
`);

    // People: a Dice recruiter has no LinkedIn URL, so linkedin_url becomes
    // optional and dice_profile_id is a second natural key. SQLite can't drop
    // NOT NULL in place, so the table is rebuilt (ids kept, so every
    // job_contacts / outreach / events reference stays valid).
    db.exec(`
CREATE TABLE contacts_v3 (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  linkedin_url     TEXT UNIQUE,
  dice_profile_id  TEXT UNIQUE,
  full_name        TEXT,
  first_name       TEXT,
  job_title        TEXT,
  company          TEXT,
  logo_url         TEXT,
  email            TEXT,
  email_status     TEXT NOT NULL DEFAULT 'unknown',
  email_checked_at TEXT,
  email_kind       TEXT,
  email_source     TEXT,
  phone            TEXT,
  first_seen       TEXT NOT NULL,
  last_seen        TEXT NOT NULL,
  role_tag         TEXT,
  relationship     TEXT,
  do_not_contact   INTEGER NOT NULL DEFAULT 0,
  notes            TEXT
);
INSERT INTO contacts_v3 (id, linkedin_url, full_name, first_name, job_title, company, logo_url, email,
                         email_status, email_checked_at, first_seen, last_seen, role_tag, relationship,
                         do_not_contact, notes)
SELECT id, linkedin_url, full_name, first_name, job_title, company, logo_url, email,
       email_status, email_checked_at, first_seen, last_seen, role_tag, relationship,
       do_not_contact, notes
  FROM contacts;
DROP TABLE contacts;
ALTER TABLE contacts_v3 RENAME TO contacts;
CREATE INDEX idx_contacts_status ON contacts(email_status);
CREATE INDEX idx_contacts_email  ON contacts(email);
`);

    // Outreach: Gmail ids for reply/bounce matching, and follow-up chains.
    db.exec(`
ALTER TABLE outreach ADD COLUMN gmail_message_id TEXT;
ALTER TABLE outreach ADD COLUMN gmail_thread_id  TEXT;
ALTER TABLE outreach ADD COLUMN bounced_at       TEXT;
ALTER TABLE outreach ADD COLUMN followup_of      INTEGER;
ALTER TABLE outreach ADD COLUMN send_mode        TEXT;
`);

    // Saved searches, one row per poll, and caps that survive restarts.
    db.exec(`
CREATE TABLE searches (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  site        TEXT NOT NULL,
  name        TEXT NOT NULL,
  query       TEXT NOT NULL,
  location    TEXT NOT NULL DEFAULT '',
  params      TEXT,
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  last_run_at TEXT,
  UNIQUE (site, query, location)
);
CREATE TABLE poll_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  site        TEXT NOT NULL,
  trigger     TEXT,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  searches    INTEGER,
  pages       INTEGER,
  found       INTEGER,
  new_jobs    INTEGER,
  details     INTEGER,
  matched     INTEGER,
  error       TEXT
);
CREATE INDEX idx_poll_runs_site ON poll_runs(site, started_at);
CREATE TABLE daily_counters (
  day   TEXT NOT NULL,
  kind  TEXT NOT NULL,
  n     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind)
);
`);
  }, { disableForeignKeys: true }),

  /* ---------------------------------------------------------------- 4 */
  /**
   * Gmail sender: a key/value table for the sender's switches (mode, pause,
   * connected account, next send time) and per-email review warnings.
   */
  function mailSender(db) {
    db.exec(`
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TEXT NOT NULL
);
ALTER TABLE outreach ADD COLUMN to_name  TEXT;
ALTER TABLE outreach ADD COLUMN warnings TEXT;
ALTER TABLE outreach ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_outreach_thread ON outreach(gmail_thread_id);
CREATE INDEX idx_outreach_to     ON outreach(to_email);
`);
  },

  /* ---------------------------------------------------------------- 5 */
  /**
   * Referral outreach: what you share with an insider JobRight lists ("Contoso"
   * for a former-colleague match, "Northwind University" for an alum),
   * so the email can say so. Referral emails are outreach rows of kind 'referral'.
   */
  function referralPeople(db) {
    db.exec(`
ALTER TABLE contacts ADD COLUMN shared_with TEXT;
CREATE INDEX IF NOT EXISTS idx_jc_contact ON job_contacts(contact_id);
CREATE INDEX IF NOT EXISTS idx_outreach_kind ON outreach(kind, job_id);
`);
  },

  /* ---------------------------------------------------------------- 6 */
  /**
   * Inbox replies: mail people send to the job-search address, and the answer
   * to each. The poller files every new message once (triage: candidate,
   * portal or automated); Claude reads the candidates and writes a reply or
   * ignores them; replies that touch an interview time wait for you.
   */
  function inboxReplies(db) {
    db.exec(`
CREATE TABLE inbound (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  gmail_id       TEXT NOT NULL UNIQUE,
  thread_id      TEXT NOT NULL,
  received_at    TEXT NOT NULL,
  from_name      TEXT,
  from_email     TEXT,
  reply_to       TEXT,
  subject        TEXT,
  body_text      TEXT,
  snippet        TEXT,
  message_id     TEXT,
  refs           TEXT,
  company        TEXT,
  job_id         TEXT REFERENCES jobs(job_id) ON DELETE SET NULL,
  outreach_id    INTEGER REFERENCES outreach(id) ON DELETE SET NULL,
  triage         TEXT NOT NULL,
  triage_why     TEXT,
  status         TEXT NOT NULL,
  category       TEXT,
  hold_reason    TEXT,
  note           TEXT,
  reply_subject  TEXT,
  reply_body     TEXT,
  attach_resume  INTEGER NOT NULL DEFAULT 0,
  reply_by       TEXT,
  approved_at    TEXT,
  sent_at        TEXT,
  reply_gmail_id TEXT,
  error          TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX idx_inbound_status ON inbound(status, received_at);
CREATE INDEX idx_inbound_thread ON inbound(thread_id);
`);
  },
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** One outreach row per (job, person, channel, kind). job may be null. */
export function outreachKey(jobId, contactId, channel, kind = 'initial') {
  return `${jobId ?? '-'}|${contactId}|${channel}|${kind}`;
}

const version = (db) => db.prepare('PRAGMA user_version').get().user_version;

/**
 * Bring the database up to SCHEMA_VERSION. Returns the versions applied.
 *
 * A step that rebuilds a table (flag `disableForeignKeys`) runs with foreign
 * keys off, as SQLite's table-rebuild procedure requires: otherwise DROP TABLE
 * would cascade-delete the child rows. That pragma is a no-op inside a
 * transaction, so it is set before BEGIN, and foreign_key_check must come back
 * empty before the step commits.
 */
export function migrate(db) {
  const applied = [];
  while (version(db) < MIGRATIONS.length) {
    const rebuild = Boolean(MIGRATIONS[version(db)].disableForeignKeys);
    const fkWas = db.prepare('PRAGMA foreign_keys').get().foreign_keys;
    if (rebuild) db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN IMMEDIATE');
    try {
      const v = version(db); // re-read under the write lock
      if (v < MIGRATIONS.length) {
        MIGRATIONS[v](db);
        if (rebuild) {
          const bad = db.prepare('PRAGMA foreign_key_check').all();
          if (bad.length) throw new Error(`foreign key check failed: ${JSON.stringify(bad.slice(0, 3))}`);
        }
        db.exec(`PRAGMA user_version = ${v + 1}`);
        applied.push(v + 1);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw new Error(`migration to v${version(db) + 1} failed: ${e.message}`);
    } finally {
      if (rebuild) db.exec(`PRAGMA foreign_keys = ${fkWas ? 'ON' : 'OFF'}`);
    }
  }
  return applied;
}
