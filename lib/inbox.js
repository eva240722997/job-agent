/**
 * Inbox replies: answer the people who write to the job-search address.
 *
 *   poll()       files every new inbox message once. Triage keeps only mail a
 *                person may have written (candidate); job-board messages that
 *                must be answered on the board are notices (portal); the rest
 *                (no-reply senders, codes, auto-replies, team acknowledgments)
 *                is filed as automated and never shown to anyone.
 *   Claude       reads the candidates (listNew), then for each one saves a
 *                reply, ignores it, or raises a notice for you.
 *   guards()     a reply that touches an interview time, an offer, sensitive
 *                data, an unknown link or an unfinished line waits for you
 *                (status held) whatever Claude said; everything else is
 *                approved and goes out on its own.
 *   sendTick()   sends one approved reply at a time, in the sender's thread,
 *                and skips it if you already answered that thread yourself.
 *
 * Statuses: new → approved → sending → sent
 *           new → held → (you) approved | ignored | superseded
 *           new → ignored | notice → dismissed;  failed;  skipped (automated)
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { db, nowIso, logEvent } from './db.js';
import { refreshConfig, ROOT, isNoContactCompany } from './config.js';
import * as realGmail from './gmail.js';
import { getSetting, setSetting, mailCfg, inWindow } from './mailer.js';

const lc = (s) => String(s || '').trim().toLowerCase();

/* ------------------------------------------------------------- settings */

const DEFAULTS = {
  enabled: true,
  lookback_days: 3,        // how far back the very first poll looks
  poll_minutes: 5,
  send_hours: [7, 21],     // local hours, every day of the week
  spacing_minutes: [1, 3],
  daily_cap: 40,
  per_thread_per_day: 2,   // more than this in one thread waits for you
  max_body_chars: 12000,
  max_per_poll: 120,       // messages filed per poll (each costs Gmail quota)
};

export function inboxCfg(cfg = refreshConfig()) {
  return { ...DEFAULTS, ...(cfg.inbox || {}) };
}

export const isPaused = () => getSetting('inbox.paused') === '1';
export function setPaused(on) {
  setSetting('inbox.paused', on ? '1' : '0');
  logEvent(on ? 'inbox_paused' : 'inbox_resumed');
}

/* ----------------------------------------------------- address helpers */

/** "Ana Ruiz <ana@x.com>", "<a@x.com>", "a@x.com" → { name, email }. */
export function parseAddr(s) {
  const v = String(s || '').trim();
  const m = v.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>/);
  if (m) return { name: m[1].trim(), email: lc(m[2]) };
  const e = v.match(/[^\s<>,;"]+@[^\s<>,;"]+/);
  return { name: '', email: e ? lc(e[0]) : '' };
}

/** Every address in a header that may list several. */
function addrList(s) {
  return String(s || '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(parseAddr).filter((a) => a.email);
}

const ROBOT_ANY = /no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer-daemon|postmaster/i;
const ROBOT_LOCAL = /^(notifications?|notify|alerts?|system|bounces?|newsletters?|news|marketing|updates?|digest|support|techsupport|candidates|info|hello|admin|automated|auto)([+._-].*)?$/i;
const ROLE_LOCAL = /^(careers?|jobs?|recruit(ing|ment|ers?)?|talent(acquisition)?|ta|hr|humanresources|people(ops)?|hiring|resumes?|apply|applications?|staffing|team|employment)([+._-].*)?$/i;
const BOARD_DOMAINS = ['indeed.com', 'dice.com', 'linkedin.com', 'jobright.ai', 'glassdoor.com', 'ziprecruiter.com',
  'monster.com', 'myworkday.com', 'workday.com', 'litmos.com'];

const localPart = (email) => email.split('@')[0] || '';
const domainOf = (email) => email.split('@')[1] || '';
const onDomain = (email, list) => { const d = domainOf(email); return list.some((x) => d === x || d.endsWith(`.${x}`)); };

export const isRobot = (email) => !email || ROBOT_ANY.test(email) || ROBOT_LOCAL.test(localPart(email));
export const isRoleAddress = (email) => ROLE_LOCAL.test(localPart(email));

/* --------------------------------------------------------------- triage */

const AUTO_SUBJ = /^(automatic reply|auto[- ]?reply|autoreply|out of (the )?office|ooo\b)/i;
const CODE_SUBJ = /security code|verification code|verify your|use this code|one[- ]time (pass)?code|passcode|confirm your (email|account)|activate your|identity verification|login information|account (has been )?created|reset your password|sign[- ]in code/i;
const ACK_SUBJ = /thank(s| you)?( you)? for (applying|your (application|interest)|submitting|considering)|application (received|confirmation|submitted|update)|acknowledge?ment|we(['’]ve| have) received|received your (application|resume)|your (job )?application (to|for|has|was|is)|next steps for your application|self[- ]identification|\beeo\b|voluntary (self|eeo)/i;
const PORTAL_SUBJ = /^new message from|sent you a (new )?message|messaged you|new message (about|regarding|for)/i;

export const TRIAGE_HEADERS = ['Reply-To', 'Message-ID', 'References', 'In-Reply-To', 'List-Unsubscribe', 'Precedence'];

/**
 * Who could answer this message, and should anyone? Returns
 * { kind: 'candidate' | 'portal' | 'automated', why, replyTo: {name,email} }.
 */
export function triage(headers) {
  const h = headers || {};
  const from = parseAddr(h.from);
  const subj = String(h.subject || '');
  const replyTo = addrList(h['reply-to']).find((a) => !isRobot(a.email)) || (isRobot(from.email) ? null : from);
  const auto = lc(h['auto-submitted']);
  if ((auto && auto !== 'no') || AUTO_SUBJ.test(subj) || /auto_reply|auto-reply/i.test(h.precedence || '')) return { kind: 'automated', why: 'auto-reply', replyTo };
  if (/mailer-daemon|postmaster/i.test(from.email)) return { kind: 'automated', why: 'bounce', replyTo };
  if (CODE_SUBJ.test(subj)) return { kind: 'automated', why: 'code or account email', replyTo };
  if (onDomain(from.email, BOARD_DOMAINS)) {
    if (PORTAL_SUBJ.test(subj)) return { kind: 'portal', why: `answer on ${domainOf(from.email)}`, replyTo: null };
    if (!replyTo || onDomain(replyTo.email, BOARD_DOMAINS)) return { kind: 'automated', why: `job board (${domainOf(from.email)})`, replyTo };
  }
  if (!replyTo) return { kind: 'automated', why: 'no-reply sender', replyTo: null };
  // "We received your application" from a system or a team address. A named person's own note still counts.
  const system = isRobot(from.email) || onDomain(from.email, BOARD_DOMAINS) || /\.(rippling|workable|greenhouse|lever|ashbyhq)\b/i.test(domainOf(replyTo.email));
  if (ACK_SUBJ.test(subj) && (system || isRoleAddress(replyTo.email))) return { kind: 'automated', why: 'acknowledgment', replyTo };
  return { kind: 'candidate', why: null, replyTo };
}

/* ----------------------------------------------------------------- text */

export function htmlToPlain(h) {
  return String(h || '')
    .replace(/<(script|style|head|title)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/gi, '&').replace(/&shy;/gi, '')
    .replace(/[­͏​-‍⁠﻿]/g, '') // invisible preheader filler
    .replace(/[ \t ]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Split a message into what they wrote now and the quoted history under it. */
export function splitQuoted(t) {
  const lines = String(t || '').replace(/\r\n/g, '\n').split('\n');
  const cut = lines.findIndex((l, i) => {
    const s = l.trim();
    if (/^On\s.+/.test(s) && (/wrote:\s*$/.test(s) || /wrote:\s*$/.test((lines[i + 1] || '').trim()))) return true;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(s)) return true;
    if (/^From:\s/.test(s) && /^(Sent|Date):\s/.test((lines[i + 1] || '').trim())) return true;
    return /^>/.test(s) && lines.slice(i).every((x) => /^\s*(>.*)?$/.test(x));
  });
  if (cut <= 0) return { latest: lines.join('\n').trim(), quoted: '' };
  return { latest: lines.slice(0, cut).join('\n').trim(), quoted: lines.slice(cut).join('\n').trim() };
}

/* ---------------------------------------------------------------- guards */

const INTERVIEW_IN = /\b(schedul\w*|reschedul\w*|availabilit\w*|calendly|time ?slots?|book (a|some) time|what times?\b|when (are|would|will) you (be )?(available|free)|set up (a|an) (call|time|meeting|interview|chat)|phone screen\w*|video (call|interview)|zoom|microsoft teams|google meet|interview (invite|invitation|request|confirmation)|invite you (to|for) (an |a )?interview|confirmed: [\w ]*interview|next round)\b/i;
const INTERVIEW_OUT = /\b(interview\w*|schedul\w*|calendly|time ?slots?|(a|the|quick|short|brief|phone|video|zoom|teams|intro|introductory) (call|chat|meeting|screen)|meet (with|you)|\d{1,2}(:\d{2})?\s?(am|pm|a\.m\.|p\.m\.)|(mon|tues|wednes|thurs|fri|satur|sun)days?|tomorrow|next week|this week)\b|\bavailab\w*\b[^.\n]{0,40}\b(call|chat|talk|speak|meet|interview|times?)\b|\b(call|chat|talk|speak|meet|interview)\b[^.\n]{0,40}\bavailab/i;
const OFFER_IN = /\b(offer letter|job offer|offer of employment|pleased to (extend|offer)|extend (you )?an offer|accept (the|this|our) offer)\b/i;
const OFFER_OUT = /\baccept\w*\b[^.\n]{0,40}\boffer\b/i;
const SENSITIVE_IN = /\b(social security|ssn|date of birth|bank (account|details|information|info)|routing number|account number|passport (number|copy|details)|driver'?s licen[cs]e|direct deposit|password|gift cards?|wire transfer|purchase (the )?equipment|send (you )?a check)\b/i;
const SENSITIVE_OUT = /\b\d{3}-\d{2}-\d{4}\b|\b(password|social security|date of birth|routing number|bank account|passport)\b/i;
const PLACEHOLDER = /\[[^\]\n]{0,80}\]|\{\{|\bTODO\b|\bXX+\b|<[A-Z _]{3,}>/;
const URL_RE = /https?:\/\/[^\s)>\]"']+/gi;
export const HOLD_CATEGORIES = ['interview', 'offer'];

function allowedLinks(cfg) {
  const m = mailCfg(cfg);
  const pool = [...(m.signature || []), cfg.candidate.linkedin || '', cfg.candidate.github || ''].join(' ');
  return new Set((pool.match(URL_RE) || []).map((u) => lc(u).replace(/\/+$/, '')));
}

function repliesInThread(threadId, sinceIso) {
  return db.prepare(`SELECT COUNT(*) n FROM inbound WHERE thread_id = ? AND reply_by = 'claude' AND status IN ('approved','sending','sent') AND COALESCE(sent_at, approved_at) >= ?`)
    .get(threadId, sinceIso).n;
}

/**
 * Why a reply should wait for you, as short reasons. Empty = it can go out.
 * `byUser` drops the checks that exist only to keep Claude from deciding
 * things you decide (you approving your own text is that decision).
 */
export function guards(row, { subject, body, category }, { cfg = refreshConfig(), now = Date.now(), byUser = false } = {}) {
  const why = [];
  const them = `${row.subject || ''}\n${splitQuoted(row.body_text || '').latest}`; // not the quoted history (our own email is in there)
  const text = `${subject || ''}\n${body || ''}`;
  const to = row.reply_to || row.from_email;
  if (!to || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to)) why.push('no address to reply to');
  if (!String(body || '').trim()) why.push('empty reply');
  if (PLACEHOLDER.test(text)) why.push('unfinished line (fill the [ ] part)');
  if (byUser) return why;
  const company = [row.company, row.from_name, domainOf(row.from_email || ''), domainOf(to || '')].filter(Boolean);
  if (company.some((c) => isNoContactCompany(c, cfg))) why.push('no-contact company: answer yourself if you want to');
  if (HOLD_CATEGORIES.includes(category)) why.push(category === 'offer' ? 'job offer' : 'interview');
  else if (INTERVIEW_IN.test(them) || INTERVIEW_OUT.test(text)) why.push('mentions an interview time or call');
  if (category !== 'offer' && (OFFER_IN.test(them) || OFFER_OUT.test(text))) why.push('job offer');
  if (SENSITIVE_IN.test(them)) why.push('asks for sensitive data or money (could be a scam)');
  const phone = String(cfg.candidate.phone || '').replace(/\D/g, '');
  const digits = text.replace(/[\s().-]/g, '');
  if (SENSITIVE_OUT.test(text) || (/\d{9,}/.test(phone ? digits.split(phone).join('') : digits))) why.push('reply holds sensitive data');
  const ok = allowedLinks(cfg);
  const links = (String(body || '').match(URL_RE) || []).map((u) => lc(u).replace(/[.,;:]+$/, '').replace(/\/+$/, ''));
  if (links.some((u) => !ok.has(u))) why.push('link that is not on your profile');
  if (String(body || '').length > 3000) why.push('long reply');
  const cap = inboxCfg(cfg).per_thread_per_day;
  if (repliesInThread(row.thread_id, new Date(now - 864e5).toISOString()) >= cap) why.push(`already ${cap} replies in this thread today`);
  return [...new Set(why)];
}

/* ------------------------------------------------------------------ poll */

const getRow = (id) => db.prepare(`SELECT * FROM inbound WHERE id = ?`).get(id);
const ts = () => nowIso();

function companyGuess(fromName, email) {
  const n = String(fromName || '').split(/\s+via\s+/i)[0];
  const bar = n.split(/\s+[|@]\s+|\s+at\s+/i);
  if (bar.length > 1) return bar[bar.length - 1].replace(/\s+(hiring team|recruit\w*|talent\w*( team)?|careers?)$/i, '').trim();
  const team = n.match(/^(.+?)\s+(hiring team|recruit\w*|talent( acquisition| team)?|careers?|people team|hr)$/i);
  if (team) return team[1].trim();
  const d = domainOf(email);
  if (!d || /^(gmail|googlemail|outlook|hotmail|yahoo|icloud|aol|proton(mail)?)\./.test(d)) return null;
  const relay = d.match(/^([^.]+)\.(breezy-mail\.com|hire\.trakstar\.com|bamboohr\.com|recruitee\.com)$/);
  const base = relay ? relay[1] : d.split('.').slice(-2, -1)[0];
  return base ? base.replace(/-(llc|inc|corp)$/i, '').replace(/-/g, ' ') : null;
}

/** Has the job-search address written in this thread after `afterMs`? */
async function iReplied(gmail, threadId, afterMs, me) {
  const msgs = await gmail.getThread(threadId);
  return msgs.some((m) => m.internalDate > afterMs && (m.labelIds.includes('SENT') || parseAddr(m.headers.from).email === me));
}

/**
 * File new inbox mail. Looks back `lookback_days` the first time, then from
 * the last check (with an hour of overlap; ids already filed are skipped).
 */
/** Run triage again on messages still waiting for Claude (rules improve; no Gmail calls). */
export function retriageNew() {
  let n = 0;
  for (const r of db.prepare(`SELECT id, from_name, from_email, reply_to, subject FROM inbound WHERE status = 'new'`).all()) {
    const t = triage({ from: r.from_name ? `"${r.from_name}" <${r.from_email}>` : r.from_email, 'reply-to': r.reply_to || '', subject: r.subject });
    if (t.kind === 'candidate') continue;
    db.prepare(`UPDATE inbound SET triage = ?, triage_why = ?, status = ?, updated_at = ? WHERE id = ?`)
      .run(t.kind, t.why, t.kind === 'portal' ? 'notice' : 'skipped', ts(), r.id);
    n++;
  }
  return n;
}

let polling = null;
export function poll(opts = {}) {
  // One poll at a time: the timer and "Check now" share the same run.
  polling ||= pollOnce(opts).finally(() => { polling = null; });
  return polling;
}

async function pollOnce({ gmail = realGmail, now = Date.now(), cfg = refreshConfig() } = {}) {
  const ic = inboxCfg(cfg);
  if (!ic.enabled) return { idle: 'disabled' };
  if (!gmail.isConnected()) return { idle: 'not_connected' };
  let since = Number(getSetting('inbox.since') || 0);
  if (!since) { since = now - ic.lookback_days * 864e5; setSetting('inbox.since', since); }
  const last = Number(getSetting('inbox.checked_at') || 0);
  const after = Math.floor(Math.max(since, last - 3600e3) / 1000);
  const me = lc(cfg.candidate.email);
  const known = db.prepare(`SELECT 1 FROM inbound WHERE gmail_id = ?`);
  const ins = db.prepare(`INSERT OR IGNORE INTO inbound (gmail_id, thread_id, received_at, from_name, from_email, reply_to, subject, body_text, snippet,
    message_id, refs, company, job_id, outreach_id, triage, triage_why, status, note, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const out = { filed: 0, candidates: 0, notices: 0, superseded: 0, retriaged: retriageNew() };
  // Oldest first, a batch at a time: Gmail allows only so many reads a minute.
  const fresh = (await gmail.listMessages(`in:inbox -from:me after:${after}`, 500)).filter((m) => !known.get(m.id)).reverse();
  const batch = fresh.slice(0, ic.max_per_poll);
  out.left = fresh.length - batch.length;
  for (const m of batch) {
    const meta = await gmail.getMessage(m.id, TRIAGE_HEADERS);
    if (meta.internalDate && meta.internalDate < since) continue;
    const from = parseAddr(meta.headers.from);
    if (from.email === me) continue;
    const t = triage(meta.headers);
    let body = null;
    if (t.kind !== 'automated') {
      const full = await gmail.getMessageFull(m.id);
      body = (full.text != null ? full.text.replace(/&shy;/gi, '').replace(/[\u00ad\u034f\u200b-\u200d\u2060\ufeff]/g, '') : htmlToPlain(full.html))
        .replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').slice(0, ic.max_body_chars);
    }
    const o = db.prepare(`SELECT id, job_id FROM outreach WHERE gmail_thread_id = ? ORDER BY id DESC LIMIT 1`).get(meta.threadId);
    const job = o?.job_id ? db.prepare(`SELECT company FROM jobs WHERE job_id = ?`).get(o.job_id) : null;
    let status = t.kind === 'candidate' ? 'new' : t.kind === 'portal' ? 'notice' : 'skipped';
    let note = t.kind === 'portal' ? `They wrote on ${domainOf(from.email)}: answer there.` : null;
    if (status === 'new' && await iReplied(gmail, meta.threadId, meta.internalDate || 0, me)) {
      status = 'superseded'; note = 'You already answered this thread.'; out.superseded++;
    }
    ins.run(m.id, meta.threadId, new Date(meta.internalDate || now).toISOString(), from.name || null, from.email || null,
      t.replyTo?.email || null, meta.headers.subject || '', body, meta.snippet || '',
      meta.headers['message-id'] || null, [meta.headers.references, meta.headers['in-reply-to']].filter(Boolean).join(' ').trim() || null,
      job?.company || companyGuess(from.name, t.replyTo?.email || from.email), o?.job_id || null, o?.id || null,
      t.kind, t.why, status, note, ts(), ts());
    out.filed++;
    if (status === 'new') out.candidates++;
    if (status === 'notice') out.notices++;
  }
  // Answer only the newest message of a conversation.
  const older = db.prepare(`
UPDATE inbound SET status = 'superseded', note = 'A newer message in this thread is answered instead.', updated_at = ?
 WHERE status IN ('new','held') AND EXISTS (SELECT 1 FROM inbound n WHERE n.thread_id = inbound.thread_id AND n.received_at > inbound.received_at AND n.triage = 'candidate')`).run(ts());
  out.superseded += older.changes;
  if (!out.left) setSetting('inbox.checked_at', now); // more to file: start from the same place next time
  setSetting('inbox.last_error', null);
  return out;
}

/* ------------------------------------------------------------- reading */

function shape(r, { full = false } = {}) {
  if (!r) return null;
  const { latest, quoted } = splitQuoted(r.body_text || '');
  const job = r.job_id ? db.prepare(`SELECT job_id, title, company, status FROM jobs WHERE job_id = ?`).get(r.job_id) : null;
  const out = {
    id: r.id, status: r.status, receivedAt: r.received_at, from: r.from_name ? `${r.from_name} <${r.from_email}>` : r.from_email,
    fromName: r.from_name, fromEmail: r.from_email, replyTo: r.reply_to, subject: r.subject, company: r.company,
    triage: r.triage, triageWhy: r.triage_why, category: r.category, holdReason: r.hold_reason, note: r.note,
    message: full ? latest : latest.slice(0, 6000), quoted: full ? quoted : quoted.slice(0, 1200),
    job, reply: r.reply_body ? { subject: r.reply_subject, body: r.reply_body, attachResume: Boolean(r.attach_resume), by: r.reply_by } : null,
    approvedAt: r.approved_at, sentAt: r.sent_at, error: r.error,
  };
  if (r.outreach_id) {
    const o = db.prepare(`SELECT subject, body_text, sent_at, kind FROM outreach WHERE id = ?`).get(r.outreach_id);
    if (o) out.ourEmail = { subject: o.subject, sentAt: o.sent_at, kind: o.kind, body: String(o.body_text || '').slice(0, 2000) };
  }
  return out;
}

/** What Claude has to answer: the newest message of each conversation. */
export function listNew() {
  return db.prepare(`SELECT * FROM inbound WHERE status = 'new' ORDER BY received_at`).all().map((r) => shape(r));
}

export function list({ status = ['held', 'notice', 'approved', 'failed'], limit = 100 } = {}) {
  const st = [].concat(status);
  return db.prepare(`SELECT * FROM inbound WHERE status IN (${st.map(() => '?').join(',')}) ORDER BY COALESCE(sent_at, updated_at) DESC LIMIT ?`)
    .all(...st, limit).map((r) => shape(r));
}

export const get = (id) => shape(getRow(id), { full: true });

export function status() {
  const counts = Object.fromEntries(db.prepare(`SELECT status, COUNT(*) n FROM inbound GROUP BY status`).all().map((r) => [r.status, r.n]));
  const day = new Date(Date.now() - 864e5).toISOString();
  return {
    enabled: inboxCfg().enabled, paused: isPaused(), counts,
    sent24h: db.prepare(`SELECT COUNT(*) n FROM inbound WHERE status = 'sent' AND sent_at >= ?`).get(day).n,
    checkedAt: Number(getSetting('inbox.checked_at') || 0) || null,
    since: Number(getSetting('inbox.since') || 0) || null,
    lastError: getSetting('inbox.last_error'),
  };
}

/* ------------------------------------------------------------- actions */

function must(id, allowed) {
  const r = getRow(id);
  if (!r) throw new Error(`No inbox message #${id}`);
  if (!allowed.includes(r.status)) throw new Error(`Message #${id} is ${r.status}`);
  return r;
}

const reSubject = (s) => (/^\s*re:/i.test(s || '') ? String(s).trim() : `Re: ${String(s || '').trim()}`);

/** Signature lines from config, after the body; a name line Claude added is not doubled. */
export function withSignature(body, cfg = refreshConfig()) {
  const sig = (mailCfg(cfg).signature || []).filter(Boolean);
  let b = String(body || '').replace(/\r\n/g, '\n').trimEnd();
  if (!sig.length) return b;
  const lines = b.split('\n');
  while (lines.length && sig.map(lc).includes(lc(lines[lines.length - 1]))) lines.pop();
  return `${lines.join('\n').trimEnd()}\n${sig.join('\n')}`;
}

/**
 * Claude's answer to one message. It goes out on its own unless a guard (or
 * Claude, with hold) says it needs you.
 */
export function saveReply(id, { category = 'other', subject, body, attachResume = false, hold = false, holdReason = '' } = {}, { now = Date.now(), cfg = refreshConfig() } = {}) {
  const r = must(id, ['new', 'held', 'failed', 'approved']);
  if (r.status === 'approved' && r.reply_by === 'user') throw new Error(`Message #${id}: you approved this reply yourself`);
  const subj = reSubject(subject || r.subject);
  const text = withSignature(body, cfg);
  const why = guards(r, { subject: subj, body: String(body || ''), category }, { cfg, now });
  if (hold) why.unshift(holdReason || 'Claude wants you to look');
  const held = why.length > 0;
  db.prepare(`UPDATE inbound SET status = ?, category = ?, reply_subject = ?, reply_body = ?, attach_resume = ?, reply_by = 'claude',
    hold_reason = ?, approved_at = ?, error = NULL, updated_at = ? WHERE id = ?`)
    .run(held ? 'held' : 'approved', category, subj, text, attachResume ? 1 : 0, held ? why.join('; ') : null,
      held ? null : new Date(now).toISOString(), ts(), id);
  logEvent(held ? 'inbox_held' : 'inbox_approved', { jobId: r.job_id, detail: { id, category, why } });
  return get(id);
}

export function ignore(id, { category = 'other', reason = '' } = {}) {
  must(id, ['new', 'held', 'failed', 'notice']);
  db.prepare(`UPDATE inbound SET status = 'ignored', category = COALESCE(?, category), note = ?, updated_at = ? WHERE id = ?`)
    .run(category, reason || null, ts(), id);
  return get(id);
}

/** Something you should see that needs no email from us (an interview confirmation, an assessment link). */
export function notice(id, { category = 'other', note = '' } = {}) {
  must(id, ['new', 'held']);
  db.prepare(`UPDATE inbound SET status = 'notice', category = ?, note = ?, updated_at = ? WHERE id = ?`).run(category, note || null, ts(), id);
  return get(id);
}

/** You send it (as written, or after your edits). */
export function approve(id, { subject, body, attachResume } = {}, { now = Date.now(), cfg = refreshConfig() } = {}) {
  const r = must(id, ['held', 'failed', 'approved']);
  const subj = subject != null ? reSubject(subject) : r.reply_subject;
  const text = body != null ? String(body).replace(/\r\n/g, '\n').trim() : r.reply_body;
  const why = guards(r, { subject: subj, body: text, category: r.category }, { cfg, now, byUser: true });
  if (why.length) throw new Error(why.join('; '));
  db.prepare(`UPDATE inbound SET status = 'approved', reply_subject = ?, reply_body = ?, attach_resume = ?, reply_by = 'user',
    hold_reason = NULL, approved_at = ?, error = NULL, updated_at = ? WHERE id = ?`)
    .run(subj, text, attachResume == null ? r.attach_resume : (attachResume ? 1 : 0), new Date(now).toISOString(), ts(), id);
  logEvent('inbox_approved', { jobId: r.job_id, detail: { id, by: 'user' } });
  return get(id);
}

/** Take a queued reply back so you can look at it first. */
export function unapprove(id) {
  must(id, ['approved']);
  db.prepare(`UPDATE inbound SET status = 'held', hold_reason = COALESCE(hold_reason, 'you took it back'), approved_at = NULL, updated_at = ? WHERE id = ?`).run(ts(), id);
  return get(id);
}

export function dismiss(id) {
  must(id, ['notice']);
  db.prepare(`UPDATE inbound SET status = 'dismissed', updated_at = ? WHERE id = ?`).run(ts(), id);
  return get(id);
}

/** You answered (or will answer) this one yourself. */
export function myself(id) {
  must(id, ['new', 'held', 'approved', 'failed', 'notice']);
  db.prepare(`UPDATE inbound SET status = 'superseded', note = 'You answer this one yourself.', approved_at = NULL, updated_at = ? WHERE id = ?`).run(ts(), id);
  return get(id);
}

/* ------------------------------------------------------------------ send */

function resumeFile(cfg) {
  const p = process.env.JOB_AGENT_RESUME || resolve(ROOT, cfg.candidate.resume || 'resume.pdf');
  if (!existsSync(p)) throw new Error(`Resume not found at ${p}`);
  return p;
}

const randBetween = ([a, b]) => a + Math.random() * (b - a);
let sending = false;

/** One reply per call at most. Runs every ~30 s. */
export async function sendTick({ gmail = realGmail, now = Date.now(), cfg = refreshConfig() } = {}) {
  if (sending) return { idle: 'busy' };
  sending = true;
  try {
    const ic = inboxCfg(cfg);
    const m = mailCfg(cfg);
    if (!ic.enabled) return { idle: 'disabled' };
    if (isPaused()) return { idle: 'paused' };
    if (!gmail.isConnected()) return { idle: 'not_connected' };
    if (lc(getSetting('mail.account')) !== lc(cfg.candidate.email)) return { idle: 'wrong_account' };
    if (!inWindow(now, { ...m, send_days: [0, 1, 2, 3, 4, 5, 6], send_hours: ic.send_hours })) return { idle: 'outside_hours' };
    if (now < Number(getSetting('inbox.next_send_at') || 0)) return { idle: 'spacing' };
    const day = new Date(now - 864e5).toISOString();
    if (db.prepare(`SELECT COUNT(*) n FROM inbound WHERE status = 'sent' AND sent_at >= ?`).get(day).n >= ic.daily_cap) return { idle: 'cap' };

    const r = db.prepare(`SELECT * FROM inbound WHERE status = 'approved' ORDER BY approved_at, id LIMIT 1`).get();
    if (!r) return { idle: 'empty' };
    if (r.reply_by !== 'user') {
      const why = guards(r, { subject: r.reply_subject, body: r.reply_body, category: r.category }, { cfg, now })
        .filter((w) => !/replies in this thread today/.test(w)); // it was counted when approved
      if (why.length) {
        db.prepare(`UPDATE inbound SET status = 'held', hold_reason = ?, approved_at = NULL, updated_at = ? WHERE id = ?`).run(why.join('; '), ts(), r.id);
        return { held: r.id, why };
      }
    }
    if (await iReplied(gmail, r.thread_id, Date.parse(r.received_at), lc(cfg.candidate.email))) {
      db.prepare(`UPDATE inbound SET status = 'superseded', note = 'You answered this thread yourself first.', updated_at = ? WHERE id = ?`).run(ts(), r.id);
      return { superseded: r.id };
    }
    const claim = db.prepare(`UPDATE inbound SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'approved'`).run(ts(), r.id);
    if (claim.changes !== 1) return { idle: 'raced' };
    try {
      const refs = [r.refs, r.message_id].filter(Boolean).join(' ').split(/\s+/).filter(Boolean).slice(-10).join(' ');
      const raw = gmail.buildRaw({
        fromName: cfg.candidate.name, from: cfg.candidate.email,
        to: r.reply_to || r.from_email, toName: r.from_name,
        subject: r.reply_subject, text: r.reply_body,
        attachments: r.attach_resume ? [{ filename: m.resume_filename, contentType: 'application/pdf', data: readFileSync(resumeFile(cfg)) }] : [],
        inReplyTo: r.message_id || undefined, references: refs || undefined,
      });
      const res = await gmail.send({ raw, threadId: r.thread_id });
      db.prepare(`UPDATE inbound SET status = 'sent', sent_at = ?, reply_gmail_id = ?, error = NULL, updated_at = ? WHERE id = ?`)
        .run(new Date(now).toISOString(), res.id, ts(), r.id);
      setSetting('inbox.next_send_at', now + randBetween(ic.spacing_minutes) * 60000);
      setSetting('inbox.last_error', null);
      logEvent('inbox_sent', { jobId: r.job_id, detail: { id: r.id, to: r.reply_to || r.from_email, category: r.category, by: r.reply_by } });
      return { sent: r.id };
    } catch (e) {
      const msg = String(e.message || e);
      setSetting('inbox.last_error', msg);
      if (e.auth || e.quota) {
        db.prepare(`UPDATE inbound SET status = 'approved', error = ?, updated_at = ? WHERE id = ?`).run(msg, ts(), r.id);
        setPaused(true);
      } else {
        const unknown = !e.status || e.status >= 500;
        db.prepare(`UPDATE inbound SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`)
          .run(unknown ? `Gmail didn't confirm (${msg}). Check Sent before sending again.` : msg, ts(), r.id);
        setSetting('inbox.next_send_at', now + 10 * 60000);
      }
      logEvent('inbox_failed', { jobId: r.job_id, detail: { id: r.id, error: msg } });
      return { error: msg, id: r.id };
    }
  } finally {
    sending = false;
  }
}

/** Replies left mid-send by a crash: they may have gone out. */
export function recoverInterrupted() {
  return db.prepare(`UPDATE inbound SET status = 'failed', error = 'Interrupted while sending. Check Sent before sending again.', updated_at = ? WHERE status = 'sending'`)
    .run(ts()).changes;
}
