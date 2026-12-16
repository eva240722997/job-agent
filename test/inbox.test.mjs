/*
 * Inbox replies on a throwaway database with a fake Gmail: triage, filing,
 * the hold rules (interview times, offers, sensitive data, links,
 * no-contact companies), threading, and the sender's own checks.
 */
import { test, after, beforeEach } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'job-agent-inbox-'));
process.env.JOB_AGENT_DB = join(tmp, 'inbox.db');
process.env.GMAIL_TOKEN_PATH = join(tmp, 'token.json');
process.env.GMAIL_CLIENT_PATH = join(tmp, 'client.json');
process.env.JOB_AGENT_RESUME = join(tmp, 'resume.pdf');
writeFileSync(process.env.JOB_AGENT_RESUME, '%PDF-1.4\n% test resume\n');
const inbox = await import('../lib/inbox.js');
const mailer = await import('../lib/mailer.js');
const gmail = await import('../lib/gmail.js');
const { db } = await import('../lib/db.js');
const { refreshConfig } = await import('../lib/config.js');
after(() => rmSync(tmp, { recursive: true, force: true }));

const cfg = refreshConfig();
const ME = cfg.candidate.email;
const TUE_10AM_PT = Date.parse('2026-12-15T18:00:00Z');
const TUE_11PM_PT = Date.parse('2026-12-16T07:00:00Z');
const H = 3600e3;
mailer.setSetting('mail.account', ME);

/** A mailbox: inbox messages, threads, and what we sent. */
function fakeGmail() {
  let n = 0;
  const msgs = [];
  return {
    msgs, sent: [], fail: null, now: TUE_10AM_PT,
    isConnected: () => true,
    buildRaw: gmail.buildRaw,
    add({ id = `in${++n}`, threadId, from, subject = 'Hello', text, html, replyTo, autoSubmitted, at = TUE_10AM_PT - H, labels = ['INBOX'] }) {
      const headers = { from, subject, 'message-id': `<${id}@mail.example>` };
      if (replyTo) headers['reply-to'] = replyTo;
      if (autoSubmitted) headers['auto-submitted'] = autoSubmitted;
      msgs.push({ id, threadId: threadId || `t-${id}`, internalDate: at, labelIds: labels, headers, text: text ?? null, html: html ?? null, snippet: (text || '').slice(0, 80) });
      return id;
    },
    async listMessages() { return msgs.filter((m) => m.labelIds.includes('INBOX')).map(({ id, threadId }) => ({ id, threadId })); },
    async getMessage(id) { const m = msgs.find((x) => x.id === id); return { ...m }; },
    async getMessageFull(id) { const m = msgs.find((x) => x.id === id); return { ...m }; },
    async getThread(tid) { return msgs.filter((m) => m.threadId === tid).map((m) => ({ ...m })); },
    async send({ raw, threadId }) {
      if (this.fail) throw this.fail;
      const id = `out${++n}`;
      const mime = Buffer.from(raw, 'base64url').toString('utf8');
      this.sent.push({ mime, threadId });
      msgs.push({ id, threadId, internalDate: this.now, labelIds: ['SENT'], headers: { from: ME, subject: 'Re' }, text: '' });
      return { id, threadId };
    },
  };
}

beforeEach(() => {
  db.exec(`DELETE FROM inbound`);
  for (const k of ['inbox.since', 'inbox.checked_at', 'inbox.next_send_at', 'inbox.paused']) mailer.setSetting(k, null);
});

const body = (sent) => {
  const m = sent.mime.match(/Content-Type: text\/plain[^]*?\r\n\r\n([A-Za-z0-9+/=\r\n]+)/);
  return Buffer.from(m[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
};
const idOf = (gmailId) => db.prepare(`SELECT id FROM inbound WHERE gmail_id = ?`).get(gmailId).id;
const row = (gmailId) => inbox.get(idOf(gmailId));

/* ---------------------------------------------------------------- triage */

test('triage keeps mail a person can answer and files the rest', () => {
  const t = (h) => inbox.triage(h).kind;
  assert.equal(t({ from: 'Kim Lee <kim@contoso.example>', subject: 'Cloud Administrator - Contoso' }), 'candidate');
  assert.equal(t({ from: 'Sam T <candidate-4fa0@fabrikam.breezy-mail.com>', subject: 'Re: Platform Engineer opportunity' }), 'candidate');
  assert.equal(t({ from: 'Ceipal <notifications@ceipalmail.com>', 'reply-to': 'raj@tailspin.example', subject: 'Cloud Engineer role' }), 'candidate', 'a person behind a notification sender');
  assert.equal(t({ from: 'no-reply@us.greenhouse-mail.io', subject: 'Thank you for applying to Northwind' }), 'automated');
  assert.equal(t({ from: 'Litware <talentacquisition@join.litware.example>', subject: 'Thank you for applying to Litware' }), 'automated', 'team acknowledgment');
  assert.equal(t({ from: 'Recruiting <talent@co.example>', subject: 'Quick question about your application' }), 'candidate', 'a team address with a real question');
  assert.equal(t({ from: 'Greenhouse <no-reply@us.greenhouse-mail.io>', subject: 'Security code for your application' }), 'automated');
  assert.equal(t({ from: 'Ana <ana@co.example>', subject: 'Your verification code' }), 'automated');
  assert.equal(t({ from: 'Pat Doe <pat@adatum.example>', subject: 'Automatic reply: Referral', 'auto-submitted': 'auto-generated' }), 'automated');
  assert.equal(t({ from: 'Indeed Apply <indeedapply@indeed.com>', 'reply-to': '<do-not-reply@indeed.com>', subject: 'Indeed Application: SRE' }), 'automated');
  assert.equal(t({ from: '"Wingtip Corp." <no-reply@indeed.com>', subject: 'New Message from Wingtip Corp. - SRE' }), 'portal');
  assert.equal(t({ from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject: 'Delivery Status Notification (Failure)' }), 'automated');
  assert.equal(t({ from: 'Woodgrove Workday <woodgrove@myworkday.com>', 'reply-to': 'no_reply@woodgrove.example', subject: 'Woodgrove Application Update – Req: R1' }), 'automated');
  assert.equal(t({ from: 'relecloud@myworkday.com', 'reply-to': 'globalhr@relecloud.example', subject: 'Application Received' }), 'automated', 'Workday notice with a company reply-to');
  assert.equal(t({ from: 'Lucerne <no-reply@ats.rippling.com>', 'reply-to': 'no-reply@ats.rippling.com, mail+6a4e@ats.rippling.com', subject: 'Thank you for applying to Lucerne' }), 'automated');
  assert.equal(t({ from: 'Ceipal <notifications@ceipalmail.com>', 'reply-to': 'raj@tailspin.example', subject: 'Acknowledgement to Application for - Cloud Engineer' }), 'automated');
  assert.equal(t({ from: 'Fourth Coffee Talent Team <talent@fourthcoffee.example>', subject: 'We’ve received your Senior Security Engineer application' }), 'automated');
  assert.equal(t({ from: 'Kim Lee <kim@contoso.example>', subject: 'Thank you for applying' }), 'candidate', 'a named person, even with a templated subject');
  assert.equal(inbox.triage({ from: 'Proseware <no-reply@proseware.breezy-mail.com>', 'reply-to': 'no-reply@proseware.breezy-mail.com', subject: 'Re: Proseware opportunity' }).kind, 'automated', 'nobody to answer');
});

test('html mail becomes text and the quoted history is split off', () => {
  assert.equal(inbox.htmlToPlain('<div>Log in\u034f&shy; \u034f&shy;</div>'), 'Log in');
  assert.equal(inbox.htmlToPlain('<p>Hi&nbsp;Alex,</p><p>Thanks &amp; regards<br>Ana</p><style>p{}</style>'), 'Hi Alex,\nThanks & regards\nAna');
  const s = inbox.splitQuoted('Sounds good.\n\nOn Tue, Dec 15, 2026 at 2:00 PM Alex Doe <\nalex@x.com> wrote:\n> Hi there');
  assert.equal(s.latest, 'Sounds good.');
  assert.match(s.quoted, /^On Tue/);
});

/* ------------------------------------------------------------------ poll */

test('poll files each message once, with the body only for people', async () => {
  const g = fakeGmail();
  g.add({ id: 'kim', from: 'Kim Lee <kim@contoso.example>', subject: 'Cloud Administrator', text: 'Thanks for applying.\nKim' });
  g.add({ id: 'ack', from: 'no-reply@ashbyhq.com', subject: 'Thanks for applying!', text: 'x' });
  g.add({ id: 'portal', from: '"Trey Research" <no-reply@indeed.com>', subject: 'New Message from Trey Research - Platform Engineer', text: 'We would like to talk' });
  g.add({ id: 'html', from: 'Ana Ruiz <ana@co.example>', subject: 'Role', html: '<div>Hi Alex,<br>Are you open to W2?</div>' });
  const r = await inbox.poll({ gmail: g, now: TUE_10AM_PT, cfg });
  assert.deepEqual([r.filed, r.candidates, r.notices], [4, 2, 1]);
  assert.equal(row('kim').status, 'new');
  assert.equal(row('kim').company, 'contoso');
  assert.equal(row('ack').status, 'skipped');
  assert.equal(db.prepare(`SELECT body_text FROM inbound WHERE gmail_id = 'ack'`).get().body_text, null, 'automated mail keeps no body');
  assert.equal(row('portal').status, 'notice');
  assert.match(row('html').message, /Hi Alex,\nAre you open to W2\?/);
  const again = await inbox.poll({ gmail: g, now: TUE_10AM_PT + 60e3, cfg });
  assert.equal(again.filed, 0);
  assert.deepEqual(inbox.listNew().map((m) => m.fromEmail).sort(), ['ana@co.example', 'kim@contoso.example']);
});

test('a thread you already answered, and an older message in a busy thread, are not answered', async () => {
  const g = fakeGmail();
  g.add({ id: 'old', threadId: 'T1', from: 'Ana <ana@co.example>', subject: 'Role', text: 'First note', at: TUE_10AM_PT - 3 * H });
  g.add({ id: 'new', threadId: 'T1', from: 'Ana <ana@co.example>', subject: 'Re: Role', text: 'Second note', at: TUE_10AM_PT - H });
  g.add({ id: 'done', threadId: 'T2', from: 'Bo <bo@co.example>', subject: 'Hi', text: 'Hello', at: TUE_10AM_PT - 2 * H });
  g.msgs.push({ id: 'mine', threadId: 'T2', internalDate: TUE_10AM_PT - H, labelIds: ['SENT'], headers: { from: ME }, text: 'my answer' });
  await inbox.poll({ gmail: g, now: TUE_10AM_PT, cfg });
  assert.equal(row('old').status, 'superseded');
  assert.equal(row('new').status, 'new');
  assert.equal(row('done').status, 'superseded');
});

/* ----------------------------------------------------------- replies */

test('a thank-you goes out on its own, in the thread, signed once', async () => {
  const g = fakeGmail();
  g.add({ id: 'k', from: 'Kim Lee <kim@contoso.example>', subject: 'Cloud Administrator', text: 'Thanks for applying. We will reach out to successful applicants.' });
  await inbox.poll({ gmail: g, now: TUE_10AM_PT, cfg });
  const id = idOf('k');
  const r = inbox.saveReply(id, { category: 'acknowledgment', body: 'Hi Kim,\n\nThank you for the update.\n\nBest regards,\nAlex Doe' }, { now: TUE_10AM_PT, cfg });
  assert.equal(r.status, 'approved');
  assert.equal(r.reply.subject, 'Re: Cloud Administrator');
  assert.match(r.reply.body, /Best regards,\nAlex Doe\nalex\.doe@example\.com$/);
  assert.equal(r.reply.body.match(/Alex Doe/g).length, 1, 'the name is not doubled');
  const s = await inbox.sendTick({ gmail: g, now: TUE_10AM_PT, cfg });
  assert.equal(s.sent, id);
  assert.equal(g.sent.length, 1);
  assert.equal(g.sent[0].threadId, `t-k`);
  assert.match(g.sent[0].mime, /^To: "Kim Lee" <kim@contoso\.example>/m);
  assert.match(g.sent[0].mime, /^In-Reply-To: <k@mail\.example>/m);
  assert.match(g.sent[0].mime, /^References: <k@mail\.example>/m);
  assert.doesNotMatch(g.sent[0].mime, /application\/pdf/, 'no resume unless asked');
  assert.match(body(g.sent[0]), /^Hi Kim,/);
  assert.equal(inbox.get(id).status, 'sent');
  assert.equal((await inbox.sendTick({ gmail: g, now: TUE_10AM_PT + 10 * 60e3, cfg })).idle, 'empty');
});

test('anything about an interview time waits for you', async () => {
  const g = fakeGmail();
  g.add({ id: 'a', from: 'Ana <ana@co.example>', subject: 'Next steps', text: 'Could you share your availability for a call this week?' });
  g.add({ id: 'b', from: 'Bo <bo@co.example>', subject: 'Cloud role', text: 'Is your resume current?' });
  g.add({ id: 'c', from: 'Cy <cy@co.example>', subject: 'Phone interview', text: 'We would like to invite you to an interview.' });
  await inbox.poll({ gmail: g, now: TUE_10AM_PT, cfg });
  const a = inbox.saveReply(idOf('a'), { category: 'question', body: 'Hi Ana,\n\nThank you!\n\nBest regards,' }, { now: TUE_10AM_PT, cfg });
  assert.equal(a.status, 'held');
  assert.match(a.holdReason, /interview time or call/);
  const b = inbox.saveReply(idOf('b'), { category: 'question', body: 'Hi Bo,\n\nYes. I am free Tuesday at 10am for a quick call.\n\nBest regards,' }, { now: TUE_10AM_PT, cfg });
  assert.equal(b.status, 'held', 'times in our own reply');
  const c = inbox.saveReply(idOf('c'), { category: 'interview', body: 'Hi Cy,\n\nThank you, I would be glad to. I am available [DAY/TIME].\n\nBest regards,' }, { now: TUE_10AM_PT, cfg });
  assert.equal(c.status, 'held');
  assert.equal((await inbox.sendTick({ gmail: g, now: TUE_10AM_PT, cfg })).idle, 'empty');
  // You fill the time in and send it.
  assert.throws(() => inbox.approve(c.id, {}, { now: TUE_10AM_PT, cfg }), /unfinished line/);
  const ok = inbox.approve(c.id, { body: c.reply.body.replace('[DAY/TIME]', 'Wednesday 2-4pm PT') }, { now: TUE_10AM_PT, cfg });
  assert.equal(ok.status, 'approved');
  assert.equal((await inbox.sendTick({ gmail: g, now: TUE_10AM_PT, cfg })).sent, c.id);
  assert.match(body(g.sent[0]), /Wednesday 2-4pm PT/);
});

test('offers, sensitive data, unknown links and no-contact companies wait too', async () => {
  const cfg2 = { ...cfg, exclude: { ...cfg.exclude, no_contact_companies: ['Northwind'] }, _noContactCompact: undefined };
  const g = fakeGmail();
  g.add({ id: 'offer', from: 'Ana <ana@co.example>', subject: 'Great news', text: 'We are pleased to extend an offer.' });
  g.add({ id: 'ssn', from: 'Bo <bo@co.example>', subject: 'Onboarding', text: 'Please send your SSN and date of birth.' });
  g.add({ id: 'link', from: 'Cy <cy@co.example>', subject: 'Role', text: 'Interested?' });
  g.add({ id: 'nw', from: 'Dee <dee@northwind.example>', subject: 'Role at Northwind', text: 'Interested?' });
  g.add({ id: 'phone', from: 'Eve <eve@co.example>', subject: 'Number?', text: 'What is the best number to reach you?' });
  await inbox.poll({ gmail: g, now: TUE_10AM_PT, cfg: cfg2 });
  const say = (gid, b, category = 'question') => inbox.saveReply(idOf(gid), { category, body: b }, { now: TUE_10AM_PT, cfg: cfg2 });
  assert.match(say('offer', 'Thank you, I accept the offer.').holdReason, /job offer/);
  assert.match(say('ssn', 'Thanks, I will send it.').holdReason, /sensitive data or money/);
  assert.match(say('link', 'Yes, see https://evil.example/x').holdReason, /link that is not on your profile/);
  assert.equal(say('link', 'Yes, very interested.').status, 'approved');
  assert.match(say('nw', 'Yes, interested.', 'job_pitch').holdReason, /no-contact company/);
  assert.equal(say('phone', `Hi Eve,\n\nThe best number is ${cfg.candidate.phone}.\n\nBest regards,`).status, 'approved', 'your own phone is fine');
  assert.match(say('phone', 'Hi Eve,\n\nIt is 123-45-6789.').holdReason, /sensitive data/);
});

test('the sender skips a thread you answered yourself, waits outside hours, and stops on a Gmail sign-in error', async () => {
  const g = fakeGmail();
  g.add({ id: 'x', threadId: 'TX', from: 'Ana <ana@co.example>', subject: 'Hi', text: 'Thanks for applying.' });
  g.add({ id: 'y', threadId: 'TY', from: 'Bo <bo@co.example>', subject: 'Hi', text: 'Thanks for applying.' });
  await inbox.poll({ gmail: g, now: TUE_10AM_PT, cfg });
  inbox.saveReply(idOf('x'), { category: 'acknowledgment', body: 'Thank you!' }, { now: TUE_10AM_PT, cfg });
  inbox.saveReply(idOf('y'), { category: 'acknowledgment', body: 'Thank you!' }, { now: TUE_10AM_PT + 1, cfg });
  assert.equal((await inbox.sendTick({ gmail: g, now: TUE_11PM_PT, cfg })).idle, 'outside_hours');
  g.msgs.push({ id: 'mine', threadId: 'TX', internalDate: TUE_10AM_PT, labelIds: ['SENT'], headers: { from: ME }, text: '' });
  assert.equal((await inbox.sendTick({ gmail: g, now: TUE_10AM_PT, cfg })).superseded, idOf('x'));
  g.fail = Object.assign(new Error('invalid_grant'), { auth: true, status: 401 });
  const r = await inbox.sendTick({ gmail: g, now: TUE_10AM_PT, cfg });
  assert.match(r.error, /invalid_grant/);
  assert.equal(inbox.get(idOf('y')).status, 'approved', 'kept for later');
  assert.equal(inbox.isPaused(), true);
  assert.equal((await inbox.sendTick({ gmail: g, now: TUE_10AM_PT, cfg })).idle, 'paused');
});

test('more than two of our replies in one thread a day waits for you', async () => {
  const g = fakeGmail();
  for (const [i, gid] of ['p', 'q', 'r'].entries()) {
    const t = TUE_10AM_PT + i * H;
    g.add({ id: gid, threadId: 'TT', from: 'Ana <ana@co.example>', subject: 'Re: Role', text: `Question ${i}`, at: t });
    g.now = t + 60e3;
    await inbox.poll({ gmail: g, now: g.now, cfg });
    const r = inbox.saveReply(idOf(gid), { category: 'question', body: 'Answer.' }, { now: g.now, cfg });
    if (i < 2) {
      assert.equal(r.status, 'approved');
      mailer.setSetting('inbox.next_send_at', null);
      assert.ok((await inbox.sendTick({ gmail: g, now: g.now, cfg })).sent);
    } else {
      assert.match(r.holdReason, /already 2 replies in this thread today/);
    }
  }
});
