/*
 * The email sender end to end on a throwaway database, with a fake Gmail:
 * templates, the safety checks, review and auto modes, pacing, the window,
 * the cap, Gmail errors, replies and bounces, and the email finder.
 */
import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { job, searchRsc, detailRsc, recruiterRsc } from './helpers/dice-fixtures.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'job-agent-mail-'));
process.env.JOB_AGENT_DB = join(tmp, 'mail.db');
process.env.GMAIL_TOKEN_PATH = join(tmp, 'token.json');
process.env.GMAIL_CLIENT_PATH = join(tmp, 'client.json');
process.env.JOB_AGENT_RESUME = join(tmp, 'resume.pdf');
writeFileSync(process.env.JOB_AGENT_RESUME, '%PDF-1.4\n% test resume\n');
const store = await import('../lib/dice-store.js');
const mailer = await import('../lib/mailer.js');
const finder = await import('../lib/email-finder.js');
const gmail = await import('../lib/gmail.js');
const { composeDice, pitchSkills, cleanTitle } = await import('../lib/mail-templates.js');
const { db } = await import('../lib/db.js');
const { refreshConfig } = await import('../lib/config.js');
after(() => rmSync(tmp, { recursive: true, force: true }));

const cfg = refreshConfig();
const TUE_10AM_PT = Date.parse('2026-12-15T18:00:00Z');
const SAT_10AM_PT = Date.parse('2026-12-19T18:00:00Z');
const MIN = 60000;

/** A Gmail stand-in that records what would have been sent. */
let n = 0; // shared, so thread ids stay unique across fakes
function fakeGmail({ fail } = {}) {
  const sent = [];
  return {
    sent,
    inbox: [],
    hasClient: () => true,
    isConnected: () => true,
    buildRaw: gmail.buildRaw,
    async send({ raw }) {
      if (fail) throw fail;
      n++; sent.push(Buffer.from(raw, 'base64url').toString('utf8'));
      return { id: `m${n}`, threadId: `t${n}` };
    },
    async listMessages(q) { return this.inbox.filter((m) => (q.includes('mailer-daemon') ? /mailer-daemon/i.test(m.headers.from) : true)).map(({ id, threadId }) => ({ id, threadId })); },
    async getMessage(id) { return this.inbox.find((m) => m.id === id); },
  };
}

const searchId = (store.syncSearches(), store.listSearches()[0].id);
function seed(guid, title, company, detail = {}, card = {}) {
  store.ingestSearch({ searchId, rsc: searchRsc([job(guid, title, company, card)]) });
  return store.ingestDetail({ guid, rsc: detailRsc(detail) });
}
mailer.setSetting('mail.account', cfg.candidate.email);

/* ------------------------------------------------------------- templates */

test('the recruiter email names only skills that are on the resume, never a phone', () => {
  const me = { name: cfg.candidate.name, email: cfg.candidate.email, claimSkills: cfg.mail.claim_skills, signature: cfg.mail.signature, pitch: cfg.mail.pitch };
  const m = composeDice({ title: 'Senior SRE', recruiter: 'Ravi Shah', emailKind: 'person', endClient: 'MICROSOFT', w2: 'yes',
    matchedSkills: ['helm', 'aws', 'terraform', 'kubernetes', 'eks', 'datadog'] }, me);
  assert.equal(m.template, 'dice_person');
  assert.match(m.text, /^Hi Ravi,/);
  assert.match(m.text, /for Microsoft/);
  assert.match(m.text, /Terraform, Kubernetes and AWS/);
  assert.doesNotMatch(m.text, /Helm|Datadog|EKS/, 'not on the resume, or the same thing twice');
  assert.doesNotMatch(m.text, /\d{3}[-.\s]\d{3}[-.\s]\d{4}/, 'no phone number');
  assert.match(m.text, /open to W2 contract/);
  assert.match(m.text, /Alex Doe\nalex\.doe@example\.com$/);
  const a = composeDice({ title: 'Cloud Engineer', recruiter: 'Batch User', emailKind: 'ats', location: 'Seattle, WA', workplace: 'Hybrid', w2: 'unknown', matchedSkills: [] }, me);
  assert.equal(a.template, 'dice_ats');
  assert.match(a.subject, /^Application: Cloud Engineer - Alex Doe$/);
  assert.match(a.text, /^Hello,/, '"Batch User" is not a name');
  assert.match(a.text, /open to W2 contract or full-time/);
  assert.doesNotMatch(a.text + m.text, /relocate/, 'a Seattle job says nothing about moving');
  const ca = composeDice({ title: 'Cloud Engineer', recruiter: 'Ana Ruiz', emailKind: 'person', location: 'San Jose, CA', workplace: 'On-Site', relocation: 'San Jose, CA', w2: 'yes', matchedSkills: [] }, me);
  assert.match(ca.text, /two weeks' notice\. I'm happy to relocate to San Jose, CA\. My resume is attached\./);
  const caAts = composeDice({ title: 'Cloud Engineer', emailKind: 'ats', location: 'Portland, OR', workplace: 'Hybrid', relocation: 'Portland, OR', w2: 'unknown', matchedSkills: [] }, me);
  assert.match(caAts.text, /two weeks' notice; happy to relocate to Portland, OR\./);
  assert.deepEqual(pitchSkills(['iac', 'infrastructure as code', 'oci', 'oke'], ['iac', 'infrastructure as code', 'oci', 'oke']), ['OCI', 'infrastructure as code']);
  for (const [raw, clean] of [
    ['Kafka Platform Engineer at Seattle, WA - Onsite', 'Kafka Platform Engineer'],
    ['Cloud & AI Security Engineer(W2)', 'Cloud & AI Security Engineer'],
    ['Senior MS Power Platform Engineer/Administrator', 'Senior MS Power Platform Engineer/Administrator'],
    ['Sr. Cloud Engineer - FIX Protocol, Networking & AWS Cloud', 'Sr. Cloud Engineer - FIX Protocol, Networking & AWS Cloud'],
    ['Senior Systems Engineer (Remote Opportunity)', 'Senior Systems Engineer'],
    ['DevOps Engineer - Remote', 'DevOps Engineer'],
    ['Jira Administrator Atlassian Cloud - Rmeote Role', 'Jira Administrator Atlassian Cloud - Rmeote Role'],
  ]) assert.equal(cleanTitle(raw), clean, raw);
});

/* --------------------------------------------------------------- review */

test('review: draft → approve → sent once, paced, with the resume attached', async () => {
  const g = fakeGmail();
  assert.equal(seed('rv-1', 'Senior Site Reliability Engineer', 'Northwind Consulting').status, 'shortlisted');
  const d = mailer.createDraft('dice:rv-1');
  assert.ok(d.ok, JSON.stringify(d));
  assert.equal(d.outreach.status, 'drafted');
  assert.equal(d.outreach.to, 'rshah@northwind.example');
  assert.deepEqual((await mailer.sendTick({ gmail: g, now: TUE_10AM_PT })).idle, 'empty', 'drafts wait for approval');

  mailer.editDraft(d.outreach.id, { subject: 'Edited subject' });
  mailer.approve(d.outreach.id, { now: TUE_10AM_PT });
  assert.deepEqual(await mailer.sendTick({ gmail: g, now: SAT_10AM_PT }), { idle: 'outside_hours' });
  const r = await mailer.sendTick({ gmail: g, now: TUE_10AM_PT });
  assert.equal(r.sent, d.outreach.id);
  assert.equal(g.sent.length, 1);
  const mime = g.sent[0];
  assert.match(mime, /^From: "Alex Doe" <alex\.doe@example\.com>/m);
  assert.match(mime, /^To: "Ravi Shah" <rshah@northwind\.example>/m);
  assert.match(mime, /^Subject: Edited subject/m);
  assert.match(mime, /filename="Alex_Doe_Resume\.pdf"/);
  assert.match(mime, /Content-Type: application\/pdf/);

  const o = mailer.getOutreach(d.outreach.id);
  assert.equal(o.status, 'sent');
  assert.equal(o.threadId, 't1');
  assert.equal(store.roleRow('dice:rv-1').status, 'outreach_sent');
  assert.deepEqual(await mailer.sendTick({ gmail: g, now: TUE_10AM_PT + MIN }), { idle: 'spacing' }, '3–8 min between emails');
  assert.equal(mailer.createDraft('dice:rv-1').ok, false, 'never twice for one post');
});

test('the same role from a second agency is blocked once the first is queued or sent', () => {
  const html = '<p>Client: Woodgrove</p><p>Provide Tier 1 and Tier 2 cloud infrastructure support and incident management for production AWS applications with Terraform and Python.</p>';
  seed('cl-1', 'Cloud Support Engineer', 'Contoso', { email: 'angel@contoso.example', html, recruiter: { id: 'r-2', first: 'Angel', last: 'Reyes', company: 'Contoso' } });
  seed('cl-2', 'Cloud Support Engineer', 'Fabrikam', { email: 'bo@fabrikam.example', html, recruiter: { id: 'r-3', first: 'Bo', last: 'Kim', company: 'Fabrikam' } });
  const first = mailer.createDraft('dice:cl-1');
  mailer.approve(first.outreach.id);
  const second = mailer.createDraft('dice:cl-2');
  assert.equal(second.ok, false);
  assert.equal(second.blocks[0].code, 'same_role_sent');
  mailer.discard(first.outreach.id);
  assert.equal(mailer.createDraft('dice:cl-2').ok, true, 'free again after the first is discarded');
});

test('recruiter cooldown warns in review and blocks in auto', () => {
  seed('cd-1', 'Platform Engineer', 'Northwind Consulting');
  const ck = mailer.checks('dice:cd-1', { now: TUE_10AM_PT });
  assert.ok(ck.warns.some((w) => w.code === 'cooldown'), 'same recruiter as rv-1');
  assert.ok(mailer.checks('dice:cd-1', { auto: true, now: TUE_10AM_PT }).blocks.some((b) => b.code === 'cooldown'));
});

/* ---------------------------------------------------------------- errors */

test('an expired Gmail sign-in puts the email back and pauses; an unknown outcome is never resent', async () => {
  seed('er-1', 'DevOps Engineer', 'Acme Staffing', { email: 'jo@acmestaff.example', recruiter: { id: 'r-4', first: 'Jo', last: 'Ray', company: 'Acme Staffing' } });
  const d = mailer.createDraft('dice:er-1');
  mailer.approve(d.outreach.id);
  mailer.setSetting('mail.next_send_at', 0);
  const auth = new gmail.GmailError('invalid_grant', { status: 401, auth: true });
  await mailer.sendTick({ gmail: fakeGmail({ fail: auth }), now: TUE_10AM_PT });
  assert.equal(mailer.getOutreach(d.outreach.id).status, 'approved');
  assert.equal(mailer.isPaused(), true);
  assert.match(mailer.mailStatus({ gmail: fakeGmail() }).pauseReason, /reconnect/);
  mailer.resume();

  await mailer.sendTick({ gmail: fakeGmail({ fail: new gmail.GmailError('socket hang up') }), now: TUE_10AM_PT });
  const o = mailer.getOutreach(d.outreach.id);
  assert.equal(o.status, 'failed');
  assert.match(o.error, /Sent folder/);
  assert.equal(mailer.isPaused(), false);
  mailer.discard(d.outreach.id);
});

test('sending pauses when Gmail is connected as some other account', async () => {
  mailer.setSetting('mail.account', 'someone.else@example.com');
  assert.deepEqual(await mailer.sendTick({ gmail: fakeGmail(), now: TUE_10AM_PT }), { idle: 'wrong_account' });
  assert.equal(mailer.isPaused(), true);
  mailer.setSetting('mail.account', cfg.candidate.email);
  mailer.resume();
});

/* ------------------------------------------------------------------ auto */

test('auto picks only fresh, W2, high-score posts with a real address, and skips excluded posters', async () => {
  const g = fakeGmail();
  seed('au-1', 'Cloud Engineer', 'Nimbus Talent', { email: 'kay@nimbustalent.example', recruiter: { id: 'r-5', first: 'Kay', last: 'Lo', company: 'Nimbus Talent' } });
  seed('au-2', 'Cloud Engineer II', 'Fog Partners', { email: 'li@fogpartners.example', types: [], recruiter: { id: 'r-6', first: 'Li', last: 'Wu', company: 'Fog Partners' } });
  seed('au-3', 'Kubernetes Engineer', 'Example Staffing', { email: 'pat@examplestaffing.example', recruiter: { id: 'r-7', first: 'Pat', last: 'Fox', company: 'Example Staffing' } });
  for (const id of db.prepare(`SELECT id FROM outreach WHERE status IN ('drafted','approved','failed')`).all()) mailer.discard(id.id);
  assert.throws(() => mailer.setMode('auto', { gmail: { isConnected: () => false } }), /Connect Gmail/);
  mailer.setMode('auto', { gmail: g });
  mailer.setSetting('mail.next_send_at', 0);
  const r = await mailer.sendTick({ gmail: g, now: TUE_10AM_PT });
  assert.ok(r.sent, JSON.stringify(r));
  const o = mailer.getOutreach(r.sent);
  assert.equal(o.jobId, 'dice:au-1');
  assert.equal(o.mode, 'auto');
  const why = (id) => mailer.checks(id, { auto: true, now: TUE_10AM_PT }).blocks.map((b) => b.code);
  assert.ok(why('dice:au-2').includes('w2_unknown'));
  assert.ok(why('dice:au-3').includes('excluded_poster'));
  mailer.setMode('review', { gmail: g });
});

/* ----------------------------------------------------- replies, bounces */

test('replies, auto-replies and bounces are told apart; a bounce spike pauses sending', async () => {
  const g = fakeGmail();
  const rows = db.prepare(`SELECT id, gmail_thread_id, to_email FROM outreach WHERE status = 'sent' ORDER BY id`).all();
  assert.ok(rows.length >= 2);
  const [a, b] = rows;
  const msg = (id, threadId, from, subject, extra = {}) => ({ id, threadId, internalDate: TUE_10AM_PT + 3600e3, snippet: '', headers: { from, subject, ...extra } });
  g.inbox.push(msg('x1', a.gmail_thread_id, 'Ravi Shah <rshah@northwind.example>', 'Re: Edited subject'));
  g.inbox.push(msg('x2', b.gmail_thread_id, 'Kay Lo <kay@nimbustalent.example>', 'Automatic reply: out of office', { 'auto-submitted': 'auto-replied' }));
  const r1 = await mailer.pollReplies({ gmail: g, now: TUE_10AM_PT + 2 * 3600e3 });
  assert.equal(r1.replied, 1);
  assert.equal(r1.auto, 1);
  assert.equal(mailer.getOutreach(a.id).status, 'replied');
  assert.equal(mailer.getOutreach(b.id).status, 'sent', 'an out-of-office is not a reply');

  g.inbox.length = 0;
  g.inbox.push(msg('x3', 'other-thread', 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', 'Delivery Status Notification (Failure)', { 'x-failed-recipients': b.to_email }));
  const r2 = await mailer.pollReplies({ gmail: g, now: TUE_10AM_PT + 3 * 3600e3 });
  assert.equal(r2.bounced, 1);
  assert.equal(mailer.getOutreach(b.id).status, 'bounced');
  assert.equal(db.prepare(`SELECT email_status FROM contacts WHERE lower(email) = ?`).get(b.to_email).email_status, 'bounced');

  db.prepare(`UPDATE outreach SET status = 'bounced' WHERE id = ?`).run(a.id);
  assert.equal(mailer.bounceGuard(), true, 'two of the last few bounced');
  assert.equal(mailer.isPaused(), true);
  mailer.resume();
  assert.equal(mailer.bounceGuard(), false, 'bounces already reviewed at resume do not pause again');
  assert.equal(mailer.isPaused(), false);
  db.prepare(`UPDATE outreach SET status = 'replied' WHERE id = ?`).run(a.id);
});

test('the daily cap stops sending', async () => {
  const contact = db.prepare(`SELECT id FROM contacts LIMIT 1`).get().id;
  const ts = new Date(TUE_10AM_PT - 30 * MIN).toISOString();
  for (let i = 0; i < 25; i++) {
    db.prepare(`INSERT INTO outreach (key, contact_id, channel, body_text, status, created_at, updated_at, sent_at, send_mode) VALUES (?, ?, 'email', 'x', 'sent', ?, ?, ?, 'review')`)
      .run(`cap-${i}`, contact, ts, ts, ts);
  }
  assert.ok(mailer.sentToday(TUE_10AM_PT) >= 20);
  mailer.setSetting('mail.next_send_at', 0);
  assert.deepEqual(await mailer.sendTick({ gmail: fakeGmail(), now: TUE_10AM_PT }), { idle: 'cap' });
  db.prepare(`DELETE FROM outreach WHERE key LIKE 'cap-%'`).run();
});

/* --------------------------------------------------------------- finder */

test('a recruiter\'s address comes from their other Dice post, and only if it is theirs', () => {
  seed('fd-1', 'Site Reliability Engineer', 'Tailspin', { email: null, type: 'APPLY_TO_URL', url: 'https://boards.greenhouse.io/tailspin/jobs/1', html: '<p>Client: Zillow</p><p>Kubernetes, Terraform, AWS and Python for a payments platform; SLOs and on-call.</p>', recruiter: { id: 'r-tsp', first: 'Dana', last: 'Patel', company: 'Tailspin' } });
  const row = store.roleRow('dice:fd-1');
  assert.equal(row.applySite, 'Greenhouse');
  assert.equal(row.applyEffort, 'quick');
  const look = finder.recruiterLookups(10).find((l) => l.diceId === 'r-tsp');
  assert.ok(look);
  const step = finder.ingestRecruiterProfile({ contactId: look.contactId, rsc: recruiterRsc([{ guid: 'fd-1', easyApply: false }, { guid: 'fd-other', easyApply: true }, { guid: 'fd-x', easyApply: true }]) });
  assert.deepEqual(step.fetch, ['fd-other', 'fd-x']);
  const someoneElse = finder.ingestRecruiterPost({ contactId: look.contactId, rsc: detailRsc({ email: 'zed@tailspin.example', recruiter: { id: 'r-zed', first: 'Zed', last: 'Q', company: 'Tailspin' } }) });
  assert.equal(someoneElse.found, null, 'another recruiter\'s post');
  const got = finder.ingestRecruiterPost({ contactId: look.contactId, rsc: detailRsc({ email: 'Dana.P@tailspin.example', recruiter: { id: 'r-tsp', first: 'Dana', last: 'Patel', company: 'Tailspin' } }) });
  assert.equal(got.found, 'dana.p@tailspin.example');
  const after = store.roleRow('dice:fd-1');
  assert.equal(after.recruiterEmail, 'dana.p@tailspin.example');
  assert.equal(after.recruiterEmailSource, 'dice_other_post');
  const d = mailer.createDraft('dice:fd-1');
  assert.ok(d.ok, JSON.stringify(d.blocks));
  assert.equal(d.outreach.to, 'dana.p@tailspin.example');
  assert.ok(d.warns.some((w) => w.code === 'apply_on_site'));
  mailer.discard(d.outreach.id);
});

test('a guess from colleagues needs two who agree and a mail server; Auto never uses it', async () => {
  const add = (name, email) => db.prepare(`INSERT INTO contacts (full_name, company, email, email_status, first_seen, last_seen) VALUES (?, 'Blue Ridge IT', ?, ?, 'x', 'x')`)
    .run(name, email, email ? 'found' : 'unknown').lastInsertRowid;
  add('Mary Jones', 'mary.jones@blueridgeit.example');
  const target = Number(add('Sam Ortiz', null));
  const one = await finder.guessFromColleagues(target, { resolver: async () => [{ exchange: 'mx' }] });
  assert.equal(one.email, null);
  assert.match(one.why, /one colleague/i);
  add('Raj Patel', 'raj.patel@blueridgeit.example');
  const none = await finder.guessFromColleagues(target, { resolver: async () => { throw new Error('ENOTFOUND'); } });
  assert.match(none.why, /no mail server/);
  const g = await finder.guessFromColleagues(target, { resolver: async () => [{ exchange: 'mx' }] });
  assert.equal(g.email, 'sam.ortiz@blueridgeit.example');
  assert.equal(g.pattern, 'first.last');
  assert.deepEqual(finder.patternsOf('Ann Lee', 'alee@x.com'), ['flast']);
  const links = finder.googleSearches({ recruiter: 'Sam Ortiz', company: 'Blue Ridge IT, Inc.', domains: ['blueridgeit.example'] });
  assert.ok(links[0].url.startsWith('https://www.google.com/search?q='));
  assert.ok(decodeURIComponent(links[0].url).includes('"Sam Ortiz" "Blue Ridge IT" email'));
});

/* ------------------------------------------------------------------ MIME */

test('MIME: non-ASCII subjects are encoded, header injection is stripped, bad addresses refused', () => {
  const raw = gmail.buildRaw({ fromName: 'Alex Doe', from: 'alex.doe@example.com', to: 'a@b.com', subject: 'Ingénieur Cloud — Seattle\r\nBcc: evil@x.com', text: 'hi' });
  const mime = Buffer.from(raw, 'base64url').toString('utf8');
  assert.match(mime, /^Subject: =\?UTF-8\?B\?/m);
  assert.doesNotMatch(mime, /^Bcc:/m);
  assert.throws(() => gmail.buildRaw({ from: 'a@b.com', to: 'not-an-email', subject: 's', text: 't' }), /Not an email/);
  assert.equal(mailer.classify({ headers: { from: 'jobs-noreply@ceipal.com', subject: 'Thanks for applying' } }), 'auto');
  assert.equal(mailer.classify({ headers: { from: 'Kay <kay@x.com>', subject: 'Re: Cloud Engineer' } }), 'reply');
});
