/**
 * Outreach email for Dice posts: drafts, the safety checks, the send queue,
 * and reply/bounce tracking. Sends through the Gmail API as the job-search
 * address only (config candidate.email).
 *
 * Modes (setting mail.mode):
 *   review  you draft and approve each email; approved ones go out paced.
 *   auto    the sender also drafts+approves on its own, one at a time, but
 *           only for jobs that pass every auto check below.
 * Both: a pause switch, a daily cap, weekday business hours (PT), 3–8 min
 * spacing, an automatic pause on Gmail errors or a bounce spike.
 *
 * Statuses: drafted → approved → sending → sent → replied | bounced
 *           (failed: Gmail refused it or it was blocked at send time)
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { db, nowIso, logEvent } from './db.js';
import { refreshConfig, ROOT, isNoContactCompany } from './config.js';
import { outreachKey } from './migrations.js';
import * as realGmail from './gmail.js';
import { composeDice } from './mail-templates.js';
import { bump, roleRow } from './dice-store.js';
import * as referrals from './referrals.js';

const json = (v) => (v == null ? null : JSON.stringify(v));
const parse = (s, dflt = null) => { try { return s == null ? dflt : JSON.parse(s); } catch { return dflt; } };
const lc = (s) => String(s || '').trim().toLowerCase();

/* ------------------------------------------------------------- settings */

export function getSetting(key, dflt = null) {
  const r = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key);
  return r ? r.value : dflt;
}
export function setSetting(key, value) {
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, value == null ? null : String(value), nowIso());
}

const DEFAULTS = {
  daily_cap: 20,
  hard_max: 40,
  send_days: [1, 2, 3, 4, 5],
  send_hours: [8, 17],
  timezone: 'America/Los_Angeles',
  spacing_minutes: [3, 8],
  recruiter_cooldown_days: 14,
  auto_min_score: 70,
  auto_email_kinds: ['person', 'ats'],
  auto_max_age_days: 3,
  exclude_posters: [],
  resume_filename: 'Resume.pdf',
  reply_check_minutes: 10,
  bounce_pause: { window: 20, max_rate: 0.05, min_bounces: 2 },
  claim_skills: [],
  signature: [],
  pitch: {},
};

export function mailCfg(cfg = refreshConfig()) {
  const m = { ...DEFAULTS, ...(cfg.mail || {}) };
  m.daily_cap = Math.max(0, Math.min(Number(m.daily_cap) || 0, Number(m.hard_max) || 40));
  return m;
}

export const mode = () => (getSetting('mail.mode') === 'auto' ? 'auto' : 'review');
export const isPaused = () => getSetting('mail.paused') === '1';

export function pause(reason) {
  setSetting('mail.paused', '1');
  setSetting('mail.pause_reason', reason || 'Paused by you');
  logEvent('mail_paused', { detail: { reason } });
}
export function resume() {
  setSetting('mail.paused', '0');
  setSetting('mail.pause_reason', null);
  // The bounces on record now were looked at before resuming: the guard stops counting them.
  // A bounce that arrives later (even for an email sent earlier) still counts.
  const seen = db.prepare(`SELECT id FROM outreach WHERE status = 'bounced'`).all().map((r) => r.id);
  setSetting('mail.reviewed_bounces', JSON.stringify(seen));
}

/* ----------------------------------------------------------------- time */

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function zoned(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, weekday: 'short', hour: 'numeric', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(ms));
  const g = (t) => parts.find((p) => p.type === t)?.value;
  return { dow: DOW.indexOf(g('weekday')), hour: Number(g('hour')), day: `${g('year')}-${g('month')}-${g('day')}` };
}

export function inWindow(ms, m = mailCfg()) {
  const z = zoned(ms, m.timezone);
  return m.send_days.includes(z.dow) && z.hour >= m.send_hours[0] && z.hour < m.send_hours[1];
}

export function nextWindowStart(ms, m = mailCfg()) {
  let t = Math.ceil(ms / 300000) * 300000;
  for (let i = 0; i < 9 * 24 * 12; i++, t += 300000) if (inWindow(t, m)) return t;
  return null;
}

/** Emails this sender put through Gmail today (PT day), manual "mark sent" excluded. */
export function sentToday(now = Date.now(), m = mailCfg()) {
  const today = zoned(now, m.timezone).day;
  return db.prepare(`SELECT sent_at FROM outreach WHERE send_mode IN ('review','auto') AND sent_at >= ?`)
    .all(new Date(now - 36 * 3600e3).toISOString())
    .filter((r) => zoned(Date.parse(r.sent_at), m.timezone).day === today).length;
}

const randBetween = ([a, b]) => a + Math.random() * (b - a);

/* --------------------------------------------------------------- checks */

const SENT_LIKE = `('approved','sending','sent','replied','no_reply','bounced')`;

function jobRow(jobId) {
  return db.prepare(`
SELECT j.*, jc.contact_id, c.full_name AS rec_name, c.first_name AS rec_first, c.email_status AS c_email_status,
       c.do_not_contact, c.email AS c_email, c.email_kind AS c_email_kind, c.email_source AS c_email_source
  FROM jobs j
  LEFT JOIN job_contacts jc ON jc.job_id = j.job_id AND jc.source = 'dice'
  LEFT JOIN contacts c ON c.id = jc.contact_id
 WHERE j.job_id = ?`).get(jobId);
}

const daysAgo = (iso, now) => Math.floor((now - Date.parse(iso)) / 864e5);

/**
 * Where an email for this job goes: the post's own apply-to address first,
 * else the recruiter's address found elsewhere (their other Dice posts, or a
 * guess from colleagues' format, which is never sent automatically).
 */
export function targetOf(j) {
  if (!j) return null;
  if (j.apply_email) return { to: lc(j.apply_email), kind: j.apply_email_kind || 'person', source: 'dice_apply' };
  if (j.c_email && j.c_email_status !== 'bounced') return { to: lc(j.c_email), kind: j.c_email_kind || 'person', source: j.c_email_source || 'unknown' };
  return null;
}

/** SQL: the job has somewhere to send to. */
const HAS_TARGET = `(j.apply_email IS NOT NULL OR EXISTS (SELECT 1 FROM job_contacts jc JOIN contacts c ON c.id = jc.contact_id
   WHERE jc.job_id = j.job_id AND jc.source = 'dice' AND c.email IS NOT NULL AND c.email_status != 'bounced'))`;

/**
 * Why a job can't be emailed (blocks) and what to look at first (warns).
 * Auto mode turns most warnings into blocks.
 */
export function checks(jobId, { auto = false, ignoreId = null, now = Date.now(), cfg = refreshConfig() } = {}) {
  const m = mailCfg(cfg);
  const blocks = [], warns = [];
  const add = (hardBoth, autoOnly, code, text) => {
    if (hardBoth || (auto && autoOnly)) blocks.push({ code, text });
    else warns.push({ code, text });
  };
  const j = jobRow(jobId);
  if (!j) return { blocks: [{ code: 'unknown', text: 'Unknown job' }], warns, job: null, target: null };
  const target = targetOf(j);
  const to = target ? target.to : '';
  const kind = target ? target.kind : null;

  if (!to) blocks.push({ code: 'no_email', text: 'No email on this post' });
  if (j.status === 'skipped') blocks.push({ code: 'skipped', text: 'Job is skipped' });
  if (j.do_not_contact) blocks.push({ code: 'do_not_contact', text: 'Contact is marked do-not-contact' });
  if (!j.contact_id) blocks.push({ code: 'no_contact', text: 'No contact linked to this post' });
  if (isNoContactCompany(j.company, cfg) || isNoContactCompany(j.end_client, cfg))
    blocks.push({ code: 'no_contact_company', text: `Nobody at ${j.company} is contacted (do-not-contact list)` });

  if (to) {
    const bounced = db.prepare(`SELECT 1 FROM outreach WHERE lower(to_email) = ? AND status = 'bounced' LIMIT 1`).get(to);
    if (bounced || j.c_email_status === 'bounced') blocks.push({ code: 'bounced_before', text: `${to} bounced before` });
  }
  const again = db.prepare(`SELECT status FROM outreach WHERE job_id = ? AND channel = 'email' AND kind = 'initial' AND id IS NOT ? AND status IN ${SENT_LIKE} LIMIT 1`)
    .get(jobId, ignoreId);
  if (again) blocks.push({ code: 'already_emailed', text: `Already ${again.status === 'approved' ? 'queued' : 'emailed'} for this post` });

  if (j.cluster_id) {
    const sib = db.prepare(`
SELECT k.company, o.status FROM outreach o JOIN jobs k ON k.job_id = o.job_id
 WHERE k.cluster_id = ? AND k.job_id != ? AND o.channel = 'email' AND o.kind = 'initial' AND o.status IN ${SENT_LIKE} LIMIT 1`).get(j.cluster_id, jobId);
    if (sib) blocks.push({ code: 'same_role_sent', text: `Same role already ${sib.status === 'approved' ? 'queued' : 'sent'} via ${sib.company}: a second submission can disqualify you` });
  }

  const poster = lc(`${j.company} ${j.rec_name || ''} ${to}`);
  const ex = (m.exclude_posters || []).find((p) => poster.includes(lc(p)));
  if (ex) add(false, true, 'excluded_poster', `Poster matches your exclude list (${ex})`);

  if (kind === 'shared') add(false, true, 'shared_inbox', 'Shared inbox (info@/jobs@): may not reach the recruiter');
  if (kind === 'ats') warns.push({ code: 'ats_inbox', text: 'ATS inbox: this goes in as a formal application' });
  if (target && target.source === 'pattern') add(false, true, 'guessed', 'Guessed from colleagues\' email format, not confirmed: it may bounce');
  if (target && target.source === 'dice_other_post') warns.push({ code: 'other_post', text: 'Address from this recruiter\'s other Dice post' });
  if (target && target.source !== 'dice_apply' && j.apply_type === 'url') warns.push({ code: 'apply_on_site', text: 'This post applies on the company site: email the recruiter AND apply there' });
  if (j.w2 === 'no') add(false, true, 'no_w2', 'C2C/1099 only');
  else if (!['yes', 'fulltime'].includes(j.w2)) add(false, true, 'w2_unknown', 'W2 not stated');
  if (auto && (j.fit_score ?? 0) < m.auto_min_score) blocks.push({ code: 'low_score', text: `Score ${j.fit_score ?? '–'} < ${m.auto_min_score}` });
  if (auto && !m.auto_email_kinds.includes(kind)) blocks.push({ code: 'email_kind', text: `Auto doesn't send to ${kind || 'unknown'} inboxes` });
  if (auto && j.first_seen && daysAgo(j.first_seen, now) > m.auto_max_age_days) blocks.push({ code: 'stale', text: `Found ${daysAgo(j.first_seen, now)} days ago` });

  if (to || j.contact_id) {
    const since = new Date(now - m.recruiter_cooldown_days * 864e5).toISOString();
    const recent = db.prepare(`
SELECT o.sent_at, k.title FROM outreach o LEFT JOIN jobs k ON k.job_id = o.job_id
 WHERE o.channel = 'email' AND o.job_id IS NOT ? AND o.sent_at >= ? AND o.status IN ('sent','replied','no_reply')
   AND (lower(o.to_email) = ? OR o.contact_id = ?)
 ORDER BY o.sent_at DESC LIMIT 1`).get(jobId, since, to, j.contact_id ?? -1);
    if (recent) add(false, true, 'cooldown', `You emailed this recruiter ${daysAgo(recent.sent_at, now)}d ago (${recent.title || 'another role'})`);
  }
  return { blocks, warns, job: j, target };
}

/** What stops this email going out: referral emails have their own rules (lib/referrals.js). */
function blocksFor(o, { auto = false, now = Date.now(), cfg = refreshConfig() } = {}) {
  if (o.kind === 'referral') return referrals.sendBlocks(o, { now, cfg });
  return checks(o.job_id, { auto, ignoreId: o.id, now, cfg }).blocks;
}

/* --------------------------------------------------------------- drafts */

/** Who an email is from, as the templates need it (also the Settings page preview). */
export function me(cfg = refreshConfig()) {
  const m = mailCfg(cfg);
  return { name: cfg.candidate.name, email: cfg.candidate.email, claimSkills: m.claim_skills, signature: m.signature, pitch: m.pitch,
    onResume: cfg.candidate.on_resume || {} };
}

const rowFor = (jobId) => roleRow(jobId);

const OUT_SQL = `SELECT o.*, j.title AS job_title, j.company AS job_company, j.original_url AS job_url FROM outreach o LEFT JOIN jobs j ON j.job_id = o.job_id`;
/** The newest email (drafted, queued or sent), for "Send test to me" on the Settings page. */
export function latestDraftId() {
  const r = db.prepare(`SELECT id FROM outreach WHERE channel = 'email' AND status IN ('drafted','approved','sent') ORDER BY id DESC LIMIT 1`).get();
  return r ? r.id : null;
}

export function getOutreach(id) { return shapeOutreach(db.prepare(`${OUT_SQL} WHERE o.id = ?`).get(id)); }

export function shapeOutreach(o) {
  if (!o) return null;
  return {
    id: o.id, jobId: o.job_id, contactId: o.contact_id, status: o.status, mode: o.send_mode, template: o.template,
    to: o.to_email, toName: o.to_name, subject: o.subject, body: o.body_text, warnings: parse(o.warnings, []),
    error: o.error, createdAt: o.created_at, approvedAt: o.approved_at, sentAt: o.sent_at, repliedAt: o.replied_at,
    bouncedAt: o.bounced_at, threadId: o.gmail_thread_id, jobTitle: o.job_title, company: o.job_company, jobUrl: o.job_url,
  };
}

/**
 * Make (or return) the email for a Dice job. Review drafts start as 'drafted';
 * auto drafts go straight to 'approved'.
 */
export function createDraft(jobId, { sendMode = 'review', now = Date.now() } = {}) {
  const cfg = refreshConfig();
  const ck = checks(jobId, { auto: sendMode === 'auto', now, cfg });
  const existing = ck.job && ck.job.contact_id
    ? db.prepare(`SELECT id, status FROM outreach WHERE key = ?`).get(outreachKey(jobId, ck.job.contact_id, 'email', 'initial'))
    : null;
  if (existing && ['drafted', 'approved', 'failed'].includes(existing.status)) return { ok: true, outreach: getOutreach(existing.id), warns: ck.warns };
  if (ck.blocks.length) return { ok: false, blocks: ck.blocks, warns: ck.warns };
  if (existing) return { ok: false, blocks: [{ code: 'exists', text: `Already ${existing.status}` }] };

  const row = { ...rowFor(jobId), emailKind: ck.target.kind };
  const mail = composeDice(row, me(cfg));
  const ts = new Date(now).toISOString();
  const status = sendMode === 'auto' ? 'approved' : 'drafted';
  const r = db.prepare(`
INSERT INTO outreach (key, job_id, contact_id, channel, kind, template, to_email, to_name, subject, body_text,
                      status, created_at, updated_at, approved_at, send_mode, warnings)
VALUES (?, ?, ?, 'email', 'initial', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    outreachKey(jobId, ck.job.contact_id, 'email', 'initial'), jobId, ck.job.contact_id, mail.template,
    ck.target.to, mail.toName, mail.subject, mail.text, status, ts, ts,
    status === 'approved' ? ts : null, sendMode, ck.warns.length ? json(ck.warns) : null,
  );
  const id = Number(r.lastInsertRowid);
  logEvent('outreach_drafted', { jobId, contactId: ck.job.contact_id, outreachId: id, detail: { mode: sendMode } });
  return { ok: true, outreach: getOutreach(id), warns: ck.warns };
}

/** Draft every match that has an email and nothing blocking it. */
export function draftAll({ now = Date.now() } = {}) {
  const ids = db.prepare(`
SELECT j.job_id FROM jobs j
 WHERE j.source = 'dice' AND j.status = 'shortlisted' AND ${HAS_TARGET}
   AND NOT EXISTS (SELECT 1 FROM outreach o WHERE o.job_id = j.job_id AND o.channel = 'email')
 ORDER BY j.fit_score DESC, j.first_seen DESC`).all().map((r) => r.job_id);
  let drafted = 0; const blocked = [];
  for (const id of ids) {
    const r = createDraft(id, { now });
    if (r.ok) drafted++; else blocked.push({ jobId: id, why: r.blocks.map((b) => b.text) });
  }
  return { drafted, blocked };
}

function mustBe(id, allowed) {
  const o = db.prepare(`SELECT * FROM outreach WHERE id = ?`).get(id);
  if (!o) throw new Error(`No email #${id}`);
  if (!allowed.includes(o.status)) throw new Error(`Email #${id} is ${o.status}`);
  return o;
}

export function editDraft(id, { subject, body, to }) {
  const o = mustBe(id, ['drafted', 'approved', 'failed']);
  const s = subject != null ? String(subject).replace(/[\r\n]+/g, ' ').trim() : o.subject;
  const b = body != null ? String(body).replace(/\r\n/g, '\n').trim() : o.body_text;
  const t = to != null ? lc(to) : o.to_email;
  if (!s) throw new Error('Subject is empty');
  if (!b) throw new Error('Body is empty');
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(t)) throw new Error(`Not an email address: ${t}`);
  db.prepare(`UPDATE outreach SET subject = ?, body_text = ?, to_email = ?, updated_at = ? WHERE id = ?`).run(s, b, t, nowIso(), id);
  return getOutreach(id);
}

export function approve(id, { now = Date.now() } = {}) {
  const o = mustBe(id, ['drafted', 'failed']);
  const blocks = blocksFor(o, { auto: false, now });
  if (blocks.length) throw new Error(blocks.map((b) => b.text).join('; '));
  db.prepare(`UPDATE outreach SET status = 'approved', approved_at = ?, error = NULL, updated_at = ? WHERE id = ?`)
    .run(new Date(now).toISOString(), nowIso(), id);
  logEvent('outreach_approved', { jobId: o.job_id, outreachId: id });
  return getOutreach(id);
}

export function approveAll({ now = Date.now() } = {}) {
  const ids = db.prepare(`SELECT id FROM outreach WHERE status = 'drafted' AND channel = 'email' ORDER BY id`).all().map((r) => r.id);
  let approved = 0; const blocked = [];
  for (const id of ids) {
    try { approve(id, { now }); approved++; } catch (e) { blocked.push({ id, why: e.message }); }
  }
  return { approved, blocked };
}

export function unapprove(id) {
  mustBe(id, ['approved']);
  db.prepare(`UPDATE outreach SET status = 'drafted', approved_at = NULL, updated_at = ? WHERE id = ? AND status = 'approved'`).run(nowIso(), id);
  return getOutreach(id);
}

/** Throw a draft away (never one that went out). */
export function discard(id) {
  const o = mustBe(id, ['drafted', 'approved', 'failed']);
  if (o.gmail_message_id) throw new Error('This one reached Gmail; it can\'t be discarded');
  db.prepare(`DELETE FROM outreach WHERE id = ?`).run(id);
  logEvent('outreach_discarded', { jobId: o.job_id, detail: { id } });
  return { ok: true };
}

export function queue() {
  return db.prepare(`${OUT_SQL} WHERE o.channel = 'email' AND o.status IN ('drafted','approved','sending','failed') ORDER BY o.status = 'approved' DESC, o.approved_at, o.id`)
    .all().map(shapeOutreach);
}

/* ---------------------------------------------------------------- send */

function resumeFile(cfg) {
  const p = process.env.JOB_AGENT_RESUME || resolve(ROOT, cfg.candidate.resume || 'resume.pdf');
  if (!existsSync(p)) throw new Error(`Resume not found at ${p}`);
  return p;
}

function rawFor(o, cfg, gmail, { to, subjectPrefix = '', note = '' } = {}) {
  const m = mailCfg(cfg);
  return gmail.buildRaw({
    fromName: cfg.candidate.name, from: cfg.candidate.email,
    to: to || o.to_email, toName: to ? null : o.to_name,
    subject: `${subjectPrefix}${o.subject}`, text: `${note}${o.body_text}`,
    attachments: [{ filename: m.resume_filename, contentType: 'application/pdf', data: readFileSync(resumeFile(cfg)) }],
  });
}

function accountOk(cfg) {
  const acct = lc(getSetting('mail.account'));
  return acct && acct === lc(cfg.candidate.email);
}

/** One auto pick: the best fresh match that passes every auto check. */
function autoDraftOne(now) {
  const m = mailCfg();
  const since = new Date(now - m.auto_max_age_days * 864e5).toISOString();
  const ids = db.prepare(`
SELECT j.job_id FROM jobs j
 WHERE j.source = 'dice' AND j.status = 'shortlisted' AND j.apply_email IS NOT NULL AND j.fit_score >= ? AND j.first_seen >= ?
   AND NOT EXISTS (SELECT 1 FROM outreach o WHERE o.job_id = j.job_id AND o.channel = 'email')
 ORDER BY j.fit_score DESC, j.first_seen DESC LIMIT 60`).all(m.auto_min_score, since).map((r) => r.job_id);
  for (const id of ids) {
    if (checks(id, { auto: true, now }).blocks.length) continue;
    const r = createDraft(id, { sendMode: 'auto', now });
    if (r.ok) return db.prepare(`SELECT * FROM outreach WHERE id = ?`).get(r.outreach.id);
  }
  return null;
}

let sending = false;

/**
 * One step of the sender: at most one email per call. Runs every ~20 s.
 * Returns what it did, for the log and the tests.
 */
export async function sendTick({ gmail = realGmail, now = Date.now() } = {}) {
  if (sending) return { idle: 'busy' };
  sending = true;
  try {
    const cfg = refreshConfig();
    const m = mailCfg(cfg);
    if (!gmail.isConnected()) return { idle: 'not_connected' };
    if (isPaused()) return { idle: 'paused' };
    if (!accountOk(cfg)) { pause(`Gmail is connected as ${getSetting('mail.account') || 'an unknown account'}, not ${cfg.candidate.email}`); return { idle: 'wrong_account' }; }
    if (!inWindow(now, m)) return { idle: 'outside_hours' };
    if (sentToday(now, m) >= m.daily_cap) return { idle: 'cap' };
    if (now < Number(getSetting('mail.next_send_at') || 0)) return { idle: 'spacing' };

    let o = db.prepare(`SELECT * FROM outreach WHERE status = 'approved' AND channel = 'email' ORDER BY approved_at, id LIMIT 1`).get();
    if (!o && mode() === 'auto') o = autoDraftOne(now);
    if (!o) return { idle: 'empty' };

    const blocks = blocksFor(o, { auto: o.send_mode === 'auto', now, cfg });
    if (blocks.length) {
      db.prepare(`UPDATE outreach SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`)
        .run(`Held back: ${blocks.map((b) => b.text).join('; ')}`, nowIso(), o.id);
      return { held: o.id, why: blocks };
    }
    const claim = db.prepare(`UPDATE outreach SET status = 'sending', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'approved'`)
      .run(nowIso(), o.id);
    if (claim.changes !== 1) return { idle: 'raced' };

    try {
      const res = await gmail.send({ raw: rawFor(o, cfg, gmail) });
      const ts = new Date(now).toISOString();
      db.prepare(`UPDATE outreach SET status = 'sent', sent_at = ?, gmail_message_id = ?, gmail_thread_id = ?, error = NULL, updated_at = ? WHERE id = ?`)
        .run(ts, res.id, res.threadId, nowIso(), o.id);
      db.prepare(`UPDATE jobs SET status = 'outreach_sent', status_at = ? WHERE job_id = ? AND status IN ('shortlisted','scored')`).run(ts, o.job_id);
      bump(`emails_sent_${o.send_mode || 'review'}`);
      logEvent('outreach_sent', { jobId: o.job_id, contactId: o.contact_id, outreachId: o.id, detail: { mode: o.send_mode, to: o.to_email } });
      setSetting('mail.next_send_at', now + randBetween(m.spacing_minutes) * 60000);
      setSetting('mail.last_error', null);
      return { sent: o.id };
    } catch (e) {
      const msg = String(e.message || e);
      setSetting('mail.last_error', msg);
      if (e.auth || e.quota) {
        // Gmail refused before sending: put it back and stop until you look.
        db.prepare(`UPDATE outreach SET status = 'approved', error = ?, updated_at = ? WHERE id = ?`).run(msg, nowIso(), o.id);
        pause(e.auth ? `Gmail sign-in expired or was revoked: reconnect (${msg})` : `Gmail limit reached: ${msg}`);
      } else if (!e.status || e.status >= 500) {
        // Unknown outcome: it may have gone out. Never resend on our own.
        db.prepare(`UPDATE outreach SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`)
          .run(`Gmail didn't confirm (${msg}). Check your Sent folder before pressing Retry.`, nowIso(), o.id);
        setSetting('mail.next_send_at', now + 10 * 60000);
      } else {
        db.prepare(`UPDATE outreach SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`).run(msg, nowIso(), o.id);
      }
      logEvent('outreach_failed', { jobId: o.job_id, outreachId: o.id, detail: { error: msg } });
      return { error: msg, id: o.id };
    }
  } finally {
    sending = false;
  }
}

/** Mark rows left in 'sending' by a crash: they may or may not have gone out. */
export function recoverInterrupted() {
  return db.prepare(`UPDATE outreach SET status = 'failed', error = 'Interrupted while sending. Check your Sent folder before pressing Retry.', updated_at = ? WHERE status = 'sending'`)
    .run(nowIso()).changes;
}

/** Send yourself a copy of a draft, to see it exactly as the recruiter would. */
export async function sendTest(id, { gmail = realGmail } = {}) {
  const cfg = refreshConfig();
  const o = db.prepare(`SELECT * FROM outreach WHERE id = ?`).get(id);
  if (!o) throw new Error(`No email #${id}`);
  if (!gmail.isConnected()) throw new Error('Gmail is not connected');
  if (!accountOk(cfg)) throw new Error(`Gmail is connected as ${getSetting('mail.account')}, not ${cfg.candidate.email}`);
  const note = `[Test copy. The real email goes to ${o.to_email}.]\n\n`;
  const res = await gmail.send({ raw: rawFor(o, cfg, gmail, { to: cfg.candidate.email, subjectPrefix: '[TEST] ', note }) });
  return { ok: true, sentTo: cfg.candidate.email, id: res.id };
}

/* ------------------------------------------------- replies and bounces */

const BOUNCE_FROM = /mailer-daemon|postmaster/i;
const BOUNCE_SUBJ = /delivery status notification|undeliver|delivery (has )?failed|delivery failure|returned mail|failure notice|mail delivery (failed|subsystem)|could not be delivered/i;
const AUTO_SUBJ = /^(automatic reply|auto[- ]?reply|autoreply|out of (the )?office|ooo\b)/i;
const NOREPLY = /no-?reply|do-?not-?reply|notifications?@/i;

export function classify(meta) {
  const from = meta.headers.from || '';
  const subj = meta.headers.subject || '';
  if (BOUNCE_FROM.test(from) || BOUNCE_SUBJ.test(subj)) return 'bounce';
  const autoSub = lc(meta.headers['auto-submitted']);
  if ((autoSub && autoSub !== 'no') || AUTO_SUBJ.test(subj) || NOREPLY.test(from)) return 'auto';
  return 'reply';
}

/** Look at Gmail for answers to what we sent. Runs every ~10 min. */
export async function pollReplies({ gmail = realGmail, now = Date.now() } = {}) {
  if (!gmail.isConnected()) return { idle: 'not_connected' };
  const open = db.prepare(`
SELECT id, job_id, contact_id, to_email, gmail_thread_id, sent_at FROM outreach
 WHERE gmail_thread_id IS NOT NULL AND status IN ('sent','no_reply') AND sent_at >= ?`)
    .all(new Date(now - 45 * 864e5).toISOString());
  if (!open.length) { setSetting('mail.reply_checked_at', now); return { checked: 0 }; }
  const byThread = new Map(open.map((o) => [o.gmail_thread_id, o]));
  const byTo = new Map(open.map((o) => [lc(o.to_email), o]));
  const oldest = Math.min(...open.map((o) => Date.parse(o.sent_at)));
  const last = Number(getSetting('mail.reply_checked_at') || 0);
  const after = Math.floor(Math.max(oldest, last - 3600e3) / 1000);

  const seen = new Set();
  const hits = [];
  for (const m of await gmail.listMessages(`-from:me after:${after}`, 300)) {
    if (byThread.has(m.threadId)) hits.push(m);
  }
  // Bounces from other servers don't always land in the original thread.
  for (const m of await gmail.listMessages(`from:(mailer-daemon OR postmaster) after:${after}`, 50)) {
    if (!hits.some((h) => h.id === m.id)) hits.push(m);
  }
  let replied = 0, bounced = 0, auto = 0;
  for (const h of hits) {
    if (seen.has(h.id)) continue;
    seen.add(h.id);
    const meta = await gmail.getMessage(h.id);
    let o = byThread.get(meta.threadId);
    const kind = classify(meta);
    if (!o && kind === 'bounce') {
      const failed = lc(meta.headers['x-failed-recipients'] || '');
      o = failed ? byTo.get(failed) : [...byTo.entries()].find(([to]) => to && meta.snippet.toLowerCase().includes(to))?.[1];
    }
    if (!o) continue;
    const at = new Date(meta.internalDate || now).toISOString();
    if (kind === 'bounce') {
      db.prepare(`UPDATE outreach SET status = 'bounced', bounced_at = ?, updated_at = ? WHERE id = ? AND status IN ('sent','no_reply')`).run(at, nowIso(), o.id);
      db.prepare(`UPDATE contacts SET email_status = 'bounced' WHERE id = ? AND lower(email) = ?`).run(o.contact_id, lc(o.to_email));
      bump('emails_bounced'); bounced++;
      logEvent('outreach_bounced', { jobId: o.job_id, outreachId: o.id, detail: { to: o.to_email } });
    } else if (kind === 'reply') {
      db.prepare(`UPDATE outreach SET status = 'replied', replied_at = ?, updated_at = ? WHERE id = ? AND status IN ('sent','no_reply')`).run(at, nowIso(), o.id);
      db.prepare(`UPDATE jobs SET status = 'replied', status_at = ? WHERE job_id = ? AND status = 'outreach_sent'`).run(at, o.job_id);
      bump('emails_replied'); replied++;
      logEvent('outreach_replied', { jobId: o.job_id, outreachId: o.id, detail: { from: meta.headers.from } });
    } else {
      auto++;
      logEvent('outreach_auto_reply', { jobId: o.job_id, outreachId: o.id, detail: { from: meta.headers.from, subject: meta.headers.subject } });
    }
    byThread.delete(meta.threadId);
  }
  setSetting('mail.reply_checked_at', now);
  bounceGuard();
  return { checked: open.length, replied, bounced, auto };
}

/** Pause sending when too many of the latest emails bounced. */
export function bounceGuard() {
  const b = mailCfg().bounce_pause;
  let reviewed = [];
  try { reviewed = JSON.parse(getSetting('mail.reviewed_bounces') || '[]'); } catch { reviewed = []; }
  const last = db.prepare(`SELECT id, status FROM outreach WHERE send_mode IN ('review','auto') AND sent_at IS NOT NULL ORDER BY sent_at DESC LIMIT ?`).all(b.window);
  const n = last.filter((r) => r.status === 'bounced' && !reviewed.includes(r.id)).length;
  if (n >= b.min_bounces && n / Math.max(1, last.length) > b.max_rate && !isPaused()) {
    pause(`${n} of the last ${last.length} emails bounced. Check the addresses before resuming.`);
    return true;
  }
  return false;
}

/* --------------------------------------------------------------- status */

export function mailStatus({ gmail = realGmail, now = Date.now() } = {}) {
  const cfg = refreshConfig();
  const m = mailCfg(cfg);
  const count = (s) => db.prepare(`SELECT COUNT(*) n FROM outreach WHERE channel = 'email' AND status = ?`).get(s).n;
  const nextAt = Number(getSetting('mail.next_send_at') || 0);
  const open = inWindow(now, m);
  return {
    clientConfigured: gmail.hasClient(),
    connected: gmail.isConnected(),
    account: getSetting('mail.account'),
    expectedAccount: cfg.candidate.email,
    mode: mode(),
    paused: isPaused(),
    pauseReason: getSetting('mail.pause_reason'),
    lastError: getSetting('mail.last_error'),
    inWindow: open,
    nextWindowAt: open ? null : nextWindowStart(now, m),
    nextSendAt: Math.max(nextAt, now),
    sentToday: sentToday(now, m),
    cap: m.daily_cap,
    drafted: count('drafted'),
    queued: count('approved'),
    failed: count('failed'),
    replyCheckedAt: Number(getSetting('mail.reply_checked_at') || 0) || null,
    window: { days: m.send_days, hours: m.send_hours, timezone: m.timezone },
  };
}

export function setMode(next, { gmail = realGmail } = {}) {
  if (!['review', 'auto'].includes(next)) throw new Error('mode must be review or auto');
  if (next === 'auto' && !gmail.isConnected()) throw new Error('Connect Gmail before turning on Auto');
  setSetting('mail.mode', next);
  logEvent('mail_mode', { detail: { mode: next } });
  return next;
}
