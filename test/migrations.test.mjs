import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, SCHEMA_VERSION, migrate } from '../lib/migrations.js';

const tmp = mkdtempSync(join(tmpdir(), 'job-agent-mig-'));
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const tables = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).all().map((r) => r.name);
const cols = (db, t) => db.prepare(`PRAGMA table_info(${t})`).all().map((r) => r.name);
const ver = (db) => db.prepare('PRAGMA user_version').get().user_version;

test('a fresh database migrates to the current schema', () => {
  const db = new DatabaseSync(join(tmp, 'fresh.db'));
  assert.deepEqual(migrate(db), [1, 2, 3, 4, 5, 6]);
  assert.equal(ver(db), SCHEMA_VERSION);
  const t = tables(db);
  for (const name of ['jobs', 'job_sources', 'contacts', 'job_contacts', 'outreach', 'events', 'inbound']) assert.ok(t.includes(name), name);
  assert.ok(!t.includes('drafts'), 'drafts is replaced by outreach');
  assert.deepEqual(migrate(db), [], 'second run is a no-op');
  db.close();
});

test('an email-agent database keeps its data and gains the new structure', () => {
  const db = new DatabaseSync(join(tmp, 'legacy.db'));
  db.exec('PRAGMA foreign_keys = ON');
  MIGRATIONS[0](db); // exactly what email-agent created; user_version stays 0
  const ts = '2026-08-20T13:00:00.000Z';
  db.prepare(`INSERT INTO jobs (job_id,title,company,apply_status,applied_at,jobright_url,score,source_list,first_seen,last_seen)
              VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run('jr1', 'Sr. Site Reliability Engineer', 'Acme', 0, ts, 'https://jobright.ai/jobs/info/jr1', 88, 'applied', ts, ts);
  db.prepare(`INSERT INTO contacts (linkedin_url,full_name,first_name,company,email,email_status,first_seen,last_seen)
              VALUES (?,?,?,?,?,?,?,?)`).run('https://www.linkedin.com/in/a', 'Ann Lee', 'Ann', 'Acme', 'ann@acme.com', 'found', ts, ts);
  db.prepare(`INSERT INTO contacts (linkedin_url,full_name,first_name,company,email_status,first_seen,last_seen)
              VALUES (?,?,?,?,?,?,?)`).run('https://www.linkedin.com/in/b', 'Bo Kim', 'Bo', 'Acme', 'unknown', ts, ts);
  db.prepare(`INSERT INTO job_contacts VALUES ('jr1', 1, 'beyond_network'), ('jr1', 2, 'previous_company')`).run();
  db.prepare(`INSERT INTO drafts (job_id,contact_id,to_email,subject,body_html,template,status,created_at,updated_at)
              VALUES ('jr1',1,'ann@acme.com','Hi','<p>Hi Ann,</p><p><br></p><p>Old Name</p>','referral','draft',?,?)`).run(ts, ts);

  assert.equal(ver(db), 0);
  assert.deepEqual(migrate(db), [1, 2, 3, 4, 5, 6]);

  const job = db.prepare('SELECT * FROM jobs').get();
  assert.equal(job.status, 'applied');
  assert.equal(job.status_at, ts);
  assert.equal(job.score, 88, 'JobRight score kept');
  assert.equal(job.dedupe_key, 'acme|senior sre');
  for (const c of ['status', 'fit_score', 'fit_why', 'fit_flags', 'posted_at', 'dedupe_key']) assert.ok(cols(db, 'jobs').includes(c), c);

  const src = db.prepare('SELECT * FROM job_sources').all();
  assert.equal(src.length, 1);
  assert.deepEqual([src[0].source, src[0].external_id, src[0].job_id, src[0].list, src[0].source_score], ['jobright', 'jr1', 'jr1', 'applied', 88]);

  const people = db.prepare('SELECT full_name, relationship, do_not_contact FROM contacts ORDER BY id').all();
  assert.deepEqual(people.map((p) => [p.full_name, p.relationship, p.do_not_contact]),
    [['Ann Lee', null, 0], ['Bo Kim', 'previous_company', 0]]);

  const out = db.prepare('SELECT * FROM outreach').all();
  assert.equal(out.length, 1);
  assert.equal(out[0].status, 'archived', 'old drafts never reach the approval queue');
  assert.equal(out[0].channel, 'email');
  assert.equal(out[0].key, 'jr1|1|email|initial');
  assert.equal(out[0].body_text, 'Hi Ann,\n\nOld Name');

  assert.ok(!tables(db).includes('drafts'));
  const ev = db.prepare(`SELECT kind, detail FROM events`).all();
  assert.deepEqual(ev.map((e) => [e.kind, JSON.parse(e.detail)]), [['schema_migrated', { to: 2, legacyDraftsArchived: 1 }]]);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  db.close();
});

test('a failed migration rolls back and leaves the version unchanged', () => {
  const db = new DatabaseSync(join(tmp, 'broken.db'));
  MIGRATIONS[0](db);
  db.exec('ALTER TABLE jobs ADD COLUMN status TEXT'); // makes step 2 fail on a duplicate column
  assert.throws(() => migrate(db), /migration to v2 failed/);
  assert.equal(ver(db), 1, 'step 1 committed, step 2 rolled back');
  assert.ok(tables(db).includes('drafts'));
  assert.ok(!tables(db).includes('outreach'));
  db.close();
});

test('v3 rebuilds contacts without losing people, ids or links', () => {
  const db = new DatabaseSync(join(tmp, 'v3.db'));
  db.exec('PRAGMA foreign_keys = ON');
  MIGRATIONS[0](db); MIGRATIONS[1](db); db.exec('PRAGMA user_version = 2');
  const ts = '2026-12-01T00:00:00.000Z';
  db.prepare(`INSERT INTO jobs (job_id,title,company,first_seen,last_seen) VALUES ('j1','SRE','Acme',?,?)`).run(ts, ts);
  db.prepare(`INSERT INTO contacts (id,linkedin_url,full_name,first_seen,last_seen) VALUES (7,'https://www.linkedin.com/in/x','X Y',?,?)`).run(ts, ts);
  db.prepare(`INSERT INTO job_contacts (job_id,contact_id,bucket) VALUES ('j1',7,'school')`).run();
  db.prepare(`INSERT INTO outreach (key,job_id,contact_id,channel,body_text,created_at,updated_at) VALUES ('k','j1',7,'email','hi',?,?)`).run(ts, ts);

  assert.deepEqual(migrate(db), [3, 4, 5, 6]);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1, 'foreign keys back on');
  assert.equal(db.prepare('SELECT full_name FROM contacts WHERE id = 7').get().full_name, 'X Y');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM job_contacts WHERE contact_id = 7').get().n, 1, 'links survive the rebuild');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM outreach WHERE contact_id = 7').get().n, 1);
  db.prepare(`INSERT INTO contacts (dice_profile_id,full_name,first_seen,last_seen) VALUES ('r-1','Dice Recruiter',?,?)`).run(ts, ts);
  assert.throws(() => db.prepare(`INSERT INTO contacts (dice_profile_id,first_seen,last_seen) VALUES ('r-1',?,?)`).run(ts, ts), /UNIQUE/);
  for (const t of ['searches', 'poll_runs', 'daily_counters']) assert.ok(tables(db).includes(t), t);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM jobs WHERE source = ?').get('jobright').n, 1);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  db.close();
});
