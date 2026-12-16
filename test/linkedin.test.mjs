/*
 * LinkedIn outreach on a throwaway database: three people per company, who is
 * left out (excluded companies, do-not-contact, already emailed, people who
 * left), the connection note, the marks, and the roles-sheet summary.
 */
import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'job-agent-li-'));
process.env.JOB_AGENT_DB = join(tmp, 'li.db');
const { db, upsertJob, upsertContact, linkJobContact } = await import('../lib/db.js');
const li = await import('../lib/linkedin.js');
const { refreshConfig } = await import('../lib/config.js');
const cfg = refreshConfig();
// The example config: on_resume lists Contoso and Northwind University (NU).
const opts = { pitch: cfg.mail.pitch, onResume: cfg.candidate.on_resume };
after(() => rmSync(tmp, { recursive: true, force: true }));

let seq = 0;
function person(jobId, title, bucket = 'beyond_network', extra = {}) {
  seq++;
  const id = upsertContact({
    linkedinUrl: `https://www.linkedin.com/in/li${seq}`, fullName: extra.name || `Pat${seq} Lee`, jobTitle: title,
    company: extra.company === undefined ? 'Acme' : extra.company, sharedWith: extra.sharedWith || null,
  });
  linkJobContact(jobId, id, bucket);
  return id;
}
function job(jobId, company = 'Acme', applied = true, title = 'Senior Site Reliability Engineer') {
  upsertJob({ jobId, title, company, sourceList: applied ? 'applied' : 'recommend', appliedAt: applied ? '2026-12-14T17:00:00Z' : null,
    originalUrl: `https://boards.example/${jobId}` });
}

test('three per company: a recruiter, a manager and a peer first, former colleagues ahead', () => {
  job('a1');
  const rec = person('a1', 'Senior Technical Recruiter');
  const peer = person('a1', 'Staff Site Reliability Engineer');
  const ex = person('a1', 'Platform Engineer', 'previous_company', { sharedWith: 'Contoso' });
  const mgr = person('a1', 'Engineering Manager, Infrastructure');
  person('a1', 'Senior Product Manager');            // not a referrer
  person('a1', 'Cloud Engineer', 'beyond_network', { company: 'Wonka' }); // has left Acme
  const ids = li.pick('Acme').map((c) => c.id);
  assert.equal(ids.length, 3);
  assert.deepEqual(new Set(ids), new Set([rec, mgr, ex]), 'one of each role; the ex-Contoso peer beats the plain peer');
  assert.ok(!ids.includes(peer));
});

test('people already emailed for a referral, do-not-contact, and excluded companies are left out', () => {
  job('b1', 'Hooli');
  const emailed = person('b1', 'Technical Recruiter', 'beyond_network', { company: 'Hooli' });
  const dnc = person('b1', 'SRE Manager', 'beyond_network', { company: 'Hooli' });
  const ok = person('b1', 'DevOps Engineer', 'beyond_network', { company: 'Hooli' });
  db.prepare(`UPDATE contacts SET do_not_contact = 1 WHERE id = ?`).run(dnc);
  db.prepare(`INSERT INTO outreach (key, job_id, contact_id, channel, kind, body_text, status, created_at, updated_at)
              VALUES ('e1', 'b1', ?, 'email', 'referral', 'x', 'sent', '2026-12-14', '2026-12-14')`).run(emailed);
  assert.deepEqual(li.pick('Hooli').map((c) => c.id), [ok]);
  job('s1', 'Initech');
  person('s1', 'Technical Recruiter', 'beyond_network', { company: 'Initech' });
  assert.deepEqual(li.pick('Initech'), [], 'excluded company (example config)');
  assert.equal(li.mark({ jobId: 's1', contactId: 1, status: 'sent' }).ok, false);
});

test('the note: under 200 characters, shared employer/school only when on the resume', () => {
  const j = { title: 'Senior Site Reliability Engineer - Remote', company: 'Acme, Inc.', applied: true };
  const ex = li.composeNote({ first_name: 'Kim', job_title: 'Director of Infrastructure', bucket: 'previous_company', shared_with: 'Contoso India Pvt. Ltd' }, j, opts);
  assert.match(ex, /^Hi Kim, we both worked at Contoso\. I just applied for the Senior Site Reliability Engineer role at Acme\./);
  assert.match(ex, /hear about the team/);
  const exShort = li.composeNote({ first_name: 'Kim', job_title: 'Staff SRE', bucket: 'previous_company', shared_with: 'Contoso' },
    { title: 'SRE', company: 'Acme', applied: true }, opts);
  assert.match(exShort, /working with AWS and Kubernetes/, 'note_intro_shared when note_intro names the shared employer');
  assert.doesNotMatch(exShort, /ex-Contoso/, 'Contoso is not said twice');
  assert.ok(ex.length <= 200, ex);
  const alum = li.composeNote({ first_name: 'Sam', job_title: 'Cloud Engineer', bucket: 'school', shared_with: 'Northwind University' }, j, opts);
  assert.match(alum, /^Hi Sam, fellow NU alum here\./);
  assert.match(alum, /ex-Contoso SRE/, 'note_intro');
  const old = li.composeNote({ first_name: 'Lee', job_title: 'Software Engineer', bucket: 'previous_company', shared_with: 'Globex' }, j, opts);
  assert.doesNotMatch(old, /Globex/, 'not on the resume');
  const long = li.composeNote({ first_name: 'Ann', job_title: 'Engineer', bucket: 'beyond_network' },
    { title: 'Principal Distributed Systems Engineer, Cloud Infrastructure Reliability and Observability Platform', company: 'Very Long Company Name Holdings', applied: true });
  assert.ok(long.length <= 200, long);
  const notYet = li.composeNote({ first_name: 'Bo', job_title: 'Engineer', bucket: 'beyond_network' }, { ...j, applied: false }, opts);
  assert.match(notYet, /^Hi Bo, I'm interested in the/);
});

test('marks: sent fills a slot, skipped frees it for the next person, undo removes it; never on the email channel', () => {
  job('c1', 'Umbrella');
  const p1 = person('c1', 'Technical Recruiter', 'beyond_network', { company: 'Umbrella' });
  const p2 = person('c1', 'Engineering Manager', 'beyond_network', { company: 'Umbrella' });
  const p3 = person('c1', 'Site Reliability Engineer', 'beyond_network', { company: 'Umbrella' });
  const p4 = person('c1', 'Cloud Engineer', 'beyond_network', { company: 'Umbrella' });
  const now = Date.parse('2026-12-15T20:00:00Z');
  assert.equal(li.mark({ jobId: 'c1', contactId: p1, status: 'sent', note: 'Hi there, hand-edited.' }, { now }).ok, true);
  const row = db.prepare(`SELECT * FROM outreach WHERE contact_id = ? AND channel = 'linkedin'`).get(p1);
  assert.equal(row.status, 'sent');
  assert.equal(row.body_text, 'Hi there, hand-edited.');
  assert.ok(row.sent_at);
  assert.equal(li.mark({ jobId: 'c1', contactId: p2, status: 'skipped' }, { now }).ok, true);
  const ids = li.pick('Umbrella').map((c) => c.id);
  assert.deepEqual(new Set(ids), new Set([p1, p3, p4]), 'the skipped manager makes room');
  assert.equal(li.mark({ jobId: 'c1', contactId: p1, status: 'replied' }, { now }).status, 'replied');
  assert.ok(db.prepare(`SELECT replied_at FROM outreach WHERE contact_id = ? AND channel = 'linkedin'`).get(p1).replied_at);
  assert.equal(li.counts({ now }).today, 1);
  assert.equal(li.mark({ jobId: 'c1', contactId: p2, status: 'none' }).removed, true);
  assert.equal(li.mark({ jobId: 'c1', contactId: p2, status: 'bogus' }).ok, false);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM outreach WHERE channel = 'email' AND contact_id IN (?,?,?,?)`).get(p1, p2, p3, p4).n, 0);
});

test('the dialog and the roles-sheet summary', () => {
  const d = li.forCompany('c1');
  assert.equal(d.company, 'Umbrella');
  assert.equal(d.applied, true);
  assert.equal(d.people.length, 3);
  assert.ok(d.people.every((p) => p.note && p.note.length <= 200 && p.linkedinUrl));
  assert.equal(d.people.find((p) => p.status === 'replied').note, 'Hi there, hand-edited.', 'a sent note shows what you sent');
  const rows = li.decorate([{ company: 'Umbrella' }, { company: 'UMBRELLA, Inc.' }, { company: 'Nobody Corp' }]);
  assert.equal(rows[0].linkedin.sent, 1);
  assert.equal(rows[0].linkedin.replied, 1);
  assert.equal(rows[0].linkedin.applied, true);
  assert.equal(rows[1].linkedin.people, rows[0].linkedin.people, 'same company, other spelling');
  assert.equal(rows[2].linkedin.people, 0);
  assert.equal(li.forCompany('nope').error, 'unknown job');
});

test("fill_gaps: LinkedIn only tops up what the referral emails left open; no recruiters; the note asks for a referral", async () => {
  const { refreshConfig } = await import('../lib/config.js');
  const base = refreshConfig();
  const cfg = { ...base, linkedin: { ...(base.linkedin || {}), mode: 'fill_gaps' } };
  job('g1', 'Globex');
  const e1 = person('g1', 'Staff SRE', 'beyond_network', { company: 'Globex' });
  const e2 = person('g1', 'DevOps Engineer', 'beyond_network', { company: 'Globex' });
  const bounced = person('g1', 'Cloud Engineer', 'beyond_network', { company: 'Globex' });
  const rec = person('g1', 'Senior Technical Recruiter', 'beyond_network', { company: 'Globex' });
  const mgr = person('g1', 'Engineering Manager, Platform', 'beyond_network', { company: 'Globex' });
  const peer = person('g1', 'Platform Engineer', 'previous_company', { company: 'Globex', sharedWith: 'Contoso' });
  const email = (id, k, status) => db.prepare(`INSERT INTO outreach (key, job_id, contact_id, channel, kind, body_text, status, created_at, updated_at)
              VALUES (?, 'g1', ?, 'email', 'referral', 'x', ?, '2026-12-15', '2026-12-15')`).run(k, id, status);
  email(e1, 'g-e1', 'sent'); email(e2, 'g-e2', 'approved'); email(bounced, 'g-b', 'bounced');
  assert.equal(li.emailedFor('Globex'), 2, 'the bounced email does not count');
  const ids = li.pick('Globex', { cfg }).map((c) => c.id);
  assert.equal(ids.length, 1, '3 per company minus 2 emailed');
  assert.ok(!ids.includes(rec), 'no recruiters');
  assert.ok([mgr, peer].includes(ids[0]));
  email(peer, 'g-e3', 'drafted');
  assert.deepEqual(li.pick('Globex', { cfg }), [], 'three emailed: nothing left for LinkedIn');
  const note = li.composeNote({ first_name: 'Kim', job_title: 'Site Reliability Engineer', bucket: 'beyond_network' },
    { title: 'SRE', company: 'Globex', applied: true }, { referral: true });
  assert.match(note, /open to referring me\?$/);
  assert.ok(note.length <= 200);
  const mnote = li.composeNote({ first_name: 'Kim', job_title: 'Engineering Manager', bucket: 'beyond_network' },
    { title: 'SRE', company: 'Globex', applied: true }, { referral: true });
  assert.match(mnote, /hear about the team\.$/);
});

test('queue: applied companies with people still to reach, within the daily cap; marks by Claude are recorded', async () => {
  const { refreshConfig } = await import('../lib/config.js');
  const base = refreshConfig();
  const cfg = { ...base, linkedin: { ...(base.linkedin || {}), mode: 'fill_gaps' }, caps: { ...(base.caps || {}), linkedin_invites_per_day: 2, linkedin_invites_per_week: 50 } };
  const now = Date.parse('2026-12-15T21:00:00Z');
  job('q1', 'Soylent');
  const a = person('q1', 'Site Reliability Engineer', 'beyond_network', { company: 'Soylent' });
  person('q1', 'Engineering Manager', 'beyond_network', { company: 'Soylent' });
  person('q1', 'Cloud Engineer', 'beyond_network', { company: 'Soylent' });
  const q = li.queue({ now, cfg });
  assert.equal(q.mode, 'fill_gaps');
  const total = q.items.reduce((s, i) => s + i.people.length, 0);
  assert.ok(total <= q.left && q.left <= 2, `capped: ${total} of ${q.left}`);
  assert.ok(q.items.every((i) => i.people.every((p) => p.note && p.linkedinUrl && p.role !== 'recruiter')));
  assert.equal(li.mark({ jobId: 'q1', contactId: a, status: 'sent', by: 'claude' }, { now, cfg }).ok, true);
  assert.equal(db.prepare(`SELECT send_mode FROM outreach WHERE channel = 'linkedin' AND contact_id = ?`).get(a).send_mode, 'claude');
  assert.ok(li.queue({ now, cfg }).left < q.left, 'a sent invite uses the day');
  const w = li.awaiting().find((x) => x.contactId === a);
  assert.ok(w && w.linkedinUrl && w.company === 'Soylent', 'listed until accepted');
  li.mark({ jobId: 'q1', contactId: a, status: 'accepted' }, { now, cfg });
  assert.ok(!li.awaiting().some((x) => x.contactId === a), 'accepted drops off the list');
});
