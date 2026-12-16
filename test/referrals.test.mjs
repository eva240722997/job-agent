/*
 * Referral outreach on a throwaway database: who gets picked for a job, which
 * people get an email lookup, the drafts, and the send rules (per person
 * cooldown, three per job) through the real Gmail sender with a fake Gmail.
 */
import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'job-agent-ref-'));
process.env.JOB_AGENT_DB = join(tmp, 'ref.db');
process.env.GMAIL_TOKEN_PATH = join(tmp, 'token.json');
process.env.GMAIL_CLIENT_PATH = join(tmp, 'client.json');
process.env.JOB_AGENT_RESUME = join(tmp, 'resume.pdf');
writeFileSync(process.env.JOB_AGENT_RESUME, '%PDF-1.4\n% test resume\n');
const { db, upsertJob, upsertContact, linkJobContact, recordEmailLookup } = await import('../lib/db.js');
const ref = await import('../lib/referrals.js');
const mailer = await import('../lib/mailer.js');
const gmail = await import('../lib/gmail.js');
const { roleOf, composeReferral } = await import('../lib/mail-templates.js');
const { refreshConfig } = await import('../lib/config.js');
after(() => rmSync(tmp, { recursive: true, force: true }));

const cfg = refreshConfig();
const TUE_10AM_PT = Date.parse('2026-12-15T18:00:00Z');
const MIN = 60000;
mailer.setSetting('mail.account', cfg.candidate.email);

function fakeGmail() {
  const sent = [];
  let n = 0;
  return {
    sent, hasClient: () => true, isConnected: () => true, buildRaw: gmail.buildRaw,
    async send({ raw }) { n++; sent.push(Buffer.from(raw, 'base64url').toString('utf8')); return { id: `r${n}`, threadId: `rt${n}` }; },
  };
}

let seq = 0;
function person(jobId, title, bucket = 'beyond_network', extra = {}) {
  seq++;
  const id = upsertContact({
    linkedinUrl: `https://www.linkedin.com/in/p${seq}`, fullName: extra.name || `Pat${seq} Lee`, jobTitle: title,
    company: extra.company || 'Acme', sharedWith: extra.sharedWith || null,
  });
  linkJobContact(jobId, id, bucket);
  return id;
}
function appliedJob(jobId, company = 'Acme', title = 'Senior Site Reliability Engineer') {
  upsertJob({ jobId, title, company, sourceList: 'applied', appliedAt: '2026-12-14T17:00:00Z',
    originalUrl: `https://job-boards.greenhouse.io/acme/jobs/${jobId}?jr_id=abc&utm_source=jobright&gh_jid=7` });
}

test('roleOf sorts titles into recruiter, manager, peer, other', () => {
  assert.equal(roleOf('Senior Technical Recruiter'), 'recruiter');
  assert.equal(roleOf('Director, Talent Acquisition'), 'recruiter');
  assert.equal(roleOf('Engineering Manager, Platform'), 'manager');
  assert.equal(roleOf('Tech Lead'), 'manager');
  assert.equal(roleOf('Staff Site Reliability Engineer'), 'peer');
  assert.equal(roleOf('Senior Product Manager, Cloud'), 'other');
  assert.equal(roleOf('Senior Executive Assistant'), 'other');
  assert.equal(roleOf(null), 'other');
});

test('jobLink drops JobRight and tracking parameters, keeps the rest', () => {
  assert.equal(ref.jobLink('https://job-boards.greenhouse.io/acme/jobs/1?jr_id=abc&utm_source=x&gh_jid=7'),
    'https://job-boards.greenhouse.io/acme/jobs/1?gh_jid=7');
  assert.equal(ref.jobLink('not a url'), null);
});

test('templates: one per role, shared school/employer only when JobRight says so, facts only from the pitch', () => {
  const me = mailer.me(cfg);
  const job = { title: 'Senior Site Reliability Engineer - Remote', company: 'Acme', url: 'https://x.test/job', matchedSkills: ['terraform', 'kubernetes'] };
  const rec = composeReferral({ first_name: 'Dana', job_title: 'Technical Recruiter', bucket: 'beyond_network' }, job, me);
  assert.equal(rec.template, 'referral_recruiter');
  assert.match(rec.subject, /^Senior Site Reliability Engineer application - /);
  assert.match(rec.text, /^Hi Dana,/);
  assert.match(rec.text, /https:\/\/x\.test\/job/);
  assert.match(rec.text, /Terraform and Kubernetes/);
  const alum = composeReferral({ first_name: 'Sam', job_title: 'Cloud Engineer', bucket: 'school', shared_with: 'Northwind University' }, job, me);
  assert.equal(alum.template, 'referral_peer');
  assert.match(alum.subject, /^Fellow NU alum - /);
  assert.match(alum.text, /fellow Northwind University alum/);
  const exc = composeReferral({ first_name: 'Kim', job_title: 'Director of Infrastructure', bucket: 'previous_company', shared_with: 'Contoso' }, job, me);
  assert.equal(exc.template, 'referral_manager');
  assert.match(exc.text, /we've both worked at Contoso/);
  const plain = composeReferral({ first_name: 'Lee', job_title: 'Software Engineer', bucket: 'beyond_network', shared_with: 'Contoso' }, job, me);
  assert.doesNotMatch(plain.text, /Contoso, so I hoped/, 'no shared claim outside the former-colleague bucket');
});

test('pick: a recruiter, a manager and a peer; former colleagues first; excluded, other and unreachable people never', () => {
  appliedJob('j1');
  const rec = person('j1', 'Technical Recruiter');
  const mgr = person('j1', 'Engineering Manager, Infrastructure');
  const peer = person('j1', 'Software Engineer');
  const exContoso = person('j1', 'Senior SRE', 'previous_company', { sharedWith: 'Contoso' });
  person('j1', 'Executive Assistant');
  person('j1', 'Cloud Engineer', 'beyond_network', { company: 'Initech' });
  const ids = ref.pick('j1').map((c) => c.id);
  assert.deepEqual(ids, [rec, mgr, exContoso]);
  assert.ok(!ids.includes(peer));

  // Email lookups go to the picks; when one has no email, the next best person takes the slot.
  const look = ref.lookups(10, { now: TUE_10AM_PT });
  assert.deepEqual(look.map((x) => x.contactId), [rec, mgr, exContoso]);
  recordEmailLookup('https://www.linkedin.com/in/p2', null); // the manager: nothing found
  assert.deepEqual(ref.pick('j1').map((c) => c.id), [rec, exContoso, peer]);
});

test('drafts only for people with an email; once each; the job keeps its people', () => {
  recordEmailLookup('https://www.linkedin.com/in/p1', 'rec@acme.test');
  recordEmailLookup('https://www.linkedin.com/in/p4', 'ex.oracle@acme.test');
  const d = ref.draftAll({ now: TUE_10AM_PT });
  assert.equal(d.drafted, 2);
  const rows = db.prepare(`SELECT * FROM outreach WHERE kind = 'referral' ORDER BY id`).all();
  assert.deepEqual(rows.map((o) => [o.to_email, o.status, o.template]), [
    ['rec@acme.test', 'drafted', 'referral_recruiter'], ['ex.oracle@acme.test', 'drafted', 'referral_peer'],
  ]);
  assert.match(rows[0].body_text, /gh_jid=7/);
  assert.doesNotMatch(rows[0].body_text, /jr_id/);
  assert.equal(ref.draftAll({ now: TUE_10AM_PT }).drafted, 0, 'no duplicates');
  // Picks stay stable after drafting: the drafted people keep their slots.
  const picks = ref.pick('j1').map((c) => c.full_name);
  assert.equal(picks.length, 3);
});

test('send: referral emails go out through the paced sender, several per job, one per person', async () => {
  const g = fakeGmail();
  const ids = db.prepare(`SELECT id FROM outreach WHERE kind = 'referral' ORDER BY id`).all().map((r) => r.id);
  for (const id of ids) mailer.approve(id, { now: TUE_10AM_PT });
  const a = await mailer.sendTick({ gmail: g, now: TUE_10AM_PT });
  assert.equal(a.sent, ids[0]);
  mailer.setSetting('mail.next_send_at', 0);
  const b = await mailer.sendTick({ gmail: g, now: TUE_10AM_PT + 10 * MIN });
  assert.equal(b.sent, ids[1], 'a second referral for the same job is not "already emailed"');
  assert.match(g.sent[0], /Subject: .*Senior Site Reliability Engineer application/);
  assert.match(g.sent[0], /resume/i);

  // Same person, another job at the same company: not picked again within the cooldown.
  appliedJob('j2', 'Acme', 'Platform Engineer');
  linkJobContact('j2', db.prepare(`SELECT id FROM contacts WHERE email = 'rec@acme.test'`).get().id, 'beyond_network');
  assert.ok(!ref.pick('j2').some((c) => c.email === 'rec@acme.test'));
});

test('send rules: cooldown and the per-job cap hold even for hand-made drafts', () => {
  const recId = db.prepare(`SELECT id FROM contacts WHERE email = 'rec@acme.test'`).get().id;
  db.prepare(`INSERT INTO outreach (key, job_id, contact_id, channel, kind, template, to_email, subject, body_text, status, created_at, updated_at, send_mode)
              VALUES ('j2|${recId}|email|referral', 'j2', ?, 'email', 'referral', 'referral_recruiter', 'rec@acme.test', 's', 'b', 'drafted', ?, ?, 'review')`)
    .run(recId, new Date(TUE_10AM_PT).toISOString(), new Date(TUE_10AM_PT).toISOString());
  const o = db.prepare(`SELECT * FROM outreach WHERE key = ?`).get(`j2|${recId}|email|referral`);
  assert.deepEqual(ref.sendBlocks(o, { now: TUE_10AM_PT + 20 * MIN }).map((b) => b.code), ['cooldown']);
  assert.throws(() => mailer.approve(o.id, { now: TUE_10AM_PT + 20 * MIN }), /Already emailed this person/);

  const st = ref.status({ now: TUE_10AM_PT });
  assert.equal(st.outreach.sent, 2);
  assert.ok(st.jobs >= 2);
});

test('screening: stale or personal addresses, excluded shared employers, and one pending email per person', () => {
  assert.equal(ref.emailAtCompany('kim.old@globex.com', 'Initech Health'), false, 'an old employer\'s address');
  assert.equal(ref.emailAtCompany('jo.ray@gofabrikam.com', 'Fabrikam'), true);
  assert.equal(ref.emailAtCompany('sam.ito@reworkmanufacturing.com', 'Re:Work Manufacturing'), true);
  assert.equal(ref.emailAtCompany('someone@gmail.com', 'Acme'), false);

  appliedJob('j3', 'Hooli', 'Cloud Engineer');
  appliedJob('j4', 'Hooli', 'Cloud Engineer II');
  const stale = person('j3', 'Staff SRE', 'beyond_network', { company: 'Hooli' });
  const exExcl = person('j3', 'Platform Engineer', 'previous_company', { company: 'Hooli', sharedWith: cfg.exclude.companies[0] });
  const exOi = person('j3', 'Software Engineer', 'previous_company', { company: 'Hooli', sharedWith: 'Contoso India Pvt. Ltd' });
  linkJobContact('j4', exOi, 'previous_company');
  const url = (id) => db.prepare(`SELECT linkedin_url FROM contacts WHERE id = ?`).get(id).linkedin_url;
  recordEmailLookup(url(stale), 'old@contoso.com');
  recordEmailLookup(url(exExcl), 'ex.alum@hooli.com');
  recordEmailLookup(url(exOi), 'oi@hooli.com');
  const ids = ref.pick('j3').map((c) => c.id);
  assert.ok(!ids.includes(stale), 'address is not at their company');
  assert.ok(!ids.includes(exExcl), 'shared employer is on the exclude list');
  assert.ok(ids.includes(exOi));
  ref.draftAll({ now: TUE_10AM_PT });
  const rows = db.prepare(`SELECT job_id, subject, body_text FROM outreach WHERE contact_id = ?`).all(exOi);
  assert.equal(rows.length, 1, 'one draft per person, not one per job');
  assert.match(rows[0].body_text, /we've both worked at Contoso, so/);
  assert.match(rows[0].subject, /^Fellow ex-Contoso - /);
});

test('shared opener only names employers and schools on the resume', async () => {
  const { sharedOnResume, schoolShort } = await import('../lib/mail-templates.js');
  const on = { employers: ['Contoso', 'U.S. Navy'], schools: ['Northwind University'], short: { 'Northwind University': 'NU' } };
  assert.equal(sharedOnResume({ bucket: 'previous_company', shared_with: 'Contoso America, Inc.' }, on), true);
  assert.equal(sharedOnResume({ bucket: 'previous_company', shared_with: 'US Navy Reserve' }, on), true, 'dots and suffixes');
  assert.equal(sharedOnResume({ bucket: 'previous_company', shared_with: 'The Contoso Store' }, on), false, 'employers match from the start');
  assert.equal(sharedOnResume({ bucket: 'previous_company', shared_with: 'Globex' }, on), false);
  assert.equal(sharedOnResume({ bucket: 'school', shared_with: 'Northwind University - Online' }, on), true);
  assert.equal(sharedOnResume({ bucket: 'school', shared_with: 'Oregon State University' }, on), false);
  assert.equal(sharedOnResume({ bucket: 'previous_company', shared_with: 'Contoso' }), false, 'nothing is claimed without on_resume');
  assert.equal(schoolShort('Northwind University', on), 'NU');
  assert.equal(schoolShort('Oregon State University', on), 'Oregon State University');
});
