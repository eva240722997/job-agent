/**
 * Referral outreach: for each job you applied to, up to three people who work
 * there (a recruiter, an engineering manager, an engineer in the same line of
 * work), their work email, and a short referral ask from your Gmail.
 *
 * People come from JobRight, which lists LinkedIn insiders with every job
 * (beyond your network, former colleagues, school alumni): the extension
 * reads your Applied list and posts them to /api/ingest. Nothing here touches
 * LinkedIn itself. Emails come from JobRight's linkedin-to-email lookup (it
 * costs JobRight credits, so only the people picked here are looked up, a few
 * per run). Someone with no email found is passed over and the next best
 * person takes the slot.
 *
 * Drafts are outreach rows of kind 'referral', one per (job, person), sent by
 * the same paced, capped Gmail sender as recruiter emails (lib/mailer.js).
 */
import { db, nowIso, logEvent } from './db.js';
import { refreshConfig } from './config.js';
import { outreachKey } from './migrations.js';
import { composeReferral, roleOf } from './mail-templates.js';

const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|outlook|hotmail|live|msn|aol|icloud|me|proton(mail)?|gmx|zoho|mail|yandex)\.[a-z.]+$/;
const GENERIC = new Set(['inc', 'llc', 'ltd', 'corp', 'company', 'group', 'the', 'and', 'technologies', 'technology', 'labs', 'systems', 'solutions', 'services', 'health', 'global', 'international', 'software', 'manufacturing']);

/**
 * Is this address at the company the person works for now? JobRight sometimes
 * returns an old employer's address (someone who moved from Globex to
 * Initech came back @globex.com). Personal inboxes don't count either.
 */
export function emailAtCompany(email, company) {
  const dom = lc(String(email || '').split('@')[1]);
  if (!dom || FREE_MAIL.test(dom)) return false;
  const label = dom.split('.').slice(0, -1).join('').replace(/[^a-z0-9]/g, '');
  const words = lc(company).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !GENERIC.has(w));
  const whole = lc(company).replace(/[^a-z0-9]/g, '');
  if (!label || !whole) return false;
  return label.includes(whole) || whole.includes(label) || words.some((w) => w.length >= 4 && label.includes(w)) || (words[0] && label.startsWith(words[0]));
}
import * as mailer from './mailer.js';

export const DEFAULTS = {
  enabled: true,
  per_job: 3,            // people per job
  max_age_days: 21,      // only jobs applied to in the last N days
  min_fit: 0,            // skip jobs scored below this (unscored jobs are kept)
  lookups_per_run: 30,   // JobRight email lookups per extension run (2 credits each)
  applied_pages: 2,      // pages of JobRight's Applied list read per run (30 jobs a page)
  cooldown_days: 90,     // never email the same person again within this
  auto_approve: false,   // true: drafts go straight to the send queue
};

const lc = (s) => String(s || '').trim().toLowerCase();
const parse = (s, d = null) => { try { return s == null ? d : JSON.parse(s); } catch { return d; } };
const SENT_LIKE = `('approved','sending','sent','replied','no_reply','bounced')`;

export function refCfg(cfg = refreshConfig()) {
  return { ...DEFAULTS, ...(cfg.referrals || {}) };
}

/** A job link worth pasting into an email: no JobRight / tracking parameters. */
export function jobLink(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/^(jr_id|utm_.*|ref|refs|source|src|gh_src|lever-source.*)$/i.test(k)) u.searchParams.delete(k);
    return u.toString();
  } catch { return null; }
}

/** "Acme, Inc." and "ACME" are the same company. */
function sameCompany(a, b) {
  const norm = (s) => lc(s).replace(/[,.]|\b(inc|llc|ltd|corp|corporation|co|company|group|holdings|technologies|technology)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const x = norm(a), y = norm(b);
  return !!x && !!y && (x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `));
}

const RELEVANT = /\bsre\b|reliability|devops|platform|infrastructure|cloud|kubernetes|systems|\bops\b|\bai\b|ml|machine learning/;

/** Higher is better: former colleagues and alumni first, then people in your own line of work. */
function rank(c) {
  let s = 0;
  if (c.bucket === 'previous_company') s += 4;
  if (c.bucket === 'school') s += 3;
  if (c.role !== 'recruiter' && RELEVANT.test(lc(c.job_title))) s += 2;
  if (c.role === 'recruiter' && /technical|engineering|tech\b/.test(lc(c.job_title))) s += 1;
  if (c.email_status === 'found') s += 2;
  return s;
}

/** Jobs that get referral outreach: applied recently, not excluded, scored high enough (or not scored). */
export function eligibleJobs({ now = Date.now(), cfg = refreshConfig() } = {}) {
  const r = refCfg(cfg);
  const since = new Date(now - r.max_age_days * 864e5).toISOString();
  return db.prepare(`
SELECT * FROM jobs
 WHERE status = 'applied' AND applied_at >= ? AND NOT no_contact(company)
   AND (fit_score IS NULL OR fit_score >= ?)
 ORDER BY applied_at DESC`).all(since, r.min_fit);
}

/** Everyone we could ask about this job, with role and current email state. */
function candidates(job) {
  const rows = db.prepare(`
SELECT c.*, jc.bucket FROM job_contacts jc JOIN contacts c ON c.id = jc.contact_id
 WHERE jc.job_id = ? AND c.linkedin_url IS NOT NULL`).all(job.job_id);
  // People at the same company found through other jobs (e.g. a Dice or Indeed job at a company JobRight also lists).
  const more = job.company ? db.prepare(`
SELECT c.*, MAX(jc.bucket) AS bucket FROM contacts c JOIN job_contacts jc ON jc.contact_id = c.id
 WHERE c.linkedin_url IS NOT NULL AND lower(c.company) = lower(?) AND jc.job_id != ?
 GROUP BY c.id`).all(job.company, job.job_id) : [];
  const seen = new Map();
  for (const c of [...rows, ...more]) {
    const prev = seen.get(c.id);
    if (!prev || (c.bucket !== 'beyond_network' && prev.bucket === 'beyond_network')) seen.set(c.id, c);
  }
  return [...seen.values()].map((c) => ({ ...c, role: roleOf(c.job_title) }));
}

/** Can this person be asked (again)? Not excluded, not opted out, reachable, not emailed recently for another job. */
function usable(c, job, { now, cfg }) {
  const r = refCfg(cfg);
  if (c.do_not_contact) return false;
  if (c.role === 'other') return false;
  if (['none', 'bounced'].includes(c.email_status)) return false;
  if (db.prepare(`SELECT no_contact(?) AS x`).get(c.company).x) return false;
  if (c.company && job.company && !sameCompany(c.company, job.company)) return false;
  // What you share with them must not be a company you keep the search away from (exclude.no_contact_companies).
  if (c.shared_with && c.bucket === 'previous_company' && db.prepare(`SELECT no_contact(?) AS x`).get(c.shared_with).x) return false;
  if (c.email_status === 'found' && !emailAtCompany(c.email, c.company || job.company)) return false;
  const since = new Date(now - r.cooldown_days * 864e5).toISOString();
  // One email per person at a time: not while another job's email to them is pending, nor within the cooldown.
  const recent = db.prepare(`
SELECT 1 FROM outreach WHERE contact_id = ? AND job_id IS NOT ? AND channel = 'email'
   AND (status IN ('drafted','approved','sending','failed') OR (sent_at >= ? AND status IN ('sent','replied','no_reply','bounced'))) LIMIT 1`)
    .get(c.id, job.job_id, since);
  return !recent;
}

/**
 * The people for one job, best first, at most per_job: whoever already has a
 * referral email for it, then one recruiter, one manager, one peer, then the
 * best of the rest.
 */
export function pick(job, { now = Date.now(), cfg = refreshConfig() } = {}) {
  const r = refCfg(cfg);
  if (typeof job === 'string') job = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(job);
  if (!job) return [];
  const all = candidates(job);
  const taken = new Set(db.prepare(`SELECT contact_id FROM outreach WHERE job_id = ? AND kind = 'referral'`).all(job.job_id).map((x) => x.contact_id));
  const out = all.filter((c) => taken.has(c.id));
  const pool = all.filter((c) => !taken.has(c.id) && usable(c, job, { now, cfg }))
    .map((c) => ({ ...c, score: rank(c) }))
    .sort((a, b) => b.score - a.score || a.id - b.id);
  for (const role of ['recruiter', 'manager', 'peer']) {
    if (out.length >= r.per_job) break;
    if (out.some((c) => c.role === role)) continue;
    const c = pool.find((x) => x.role === role && !out.includes(x));
    if (c) out.push(c);
  }
  for (const c of pool) {
    if (out.length >= r.per_job) break;
    if (!out.includes(c)) out.push(c);
  }
  return out.slice(0, Math.max(r.per_job, out.filter((c) => taken.has(c.id)).length));
}

/** People to look up on JobRight next (most recent applications first). */
export function lookups(limit, { now = Date.now(), cfg = refreshConfig() } = {}) {
  const r = refCfg(cfg);
  const n = Number.isFinite(limit) ? limit : r.lookups_per_run;
  const out = [];
  if (!r.enabled) return out;
  for (const job of eligibleJobs({ now, cfg })) {
    for (const c of pick(job, { now, cfg })) {
      if (c.email_status !== 'unknown' || out.some((x) => x.contactId === c.id)) continue;
      out.push({ contactId: c.id, linkedinUrl: c.linkedin_url, fullName: c.full_name, jobTitle: c.job_title, company: c.company, jobId: job.job_id });
      if (out.length >= n) return out;
    }
  }
  return out;
}

/** Make the referral email for one (job, person). */
export function createReferralDraft(job, person, { now = Date.now(), cfg = refreshConfig() } = {}) {
  const r = refCfg(cfg);
  const key = outreachKey(job.job_id, person.id, 'email', 'referral');
  const existing = db.prepare(`SELECT id, status FROM outreach WHERE key = ?`).get(key);
  if (existing) return { ok: false, exists: existing.status };
  if (!person.email || person.email_status !== 'found') return { ok: false, why: 'no email' };
  if (!emailAtCompany(person.email, person.company || job.company)) return { ok: false, why: 'email is not at their company' };
  const me = mailer.me(cfg);
  const mail = composeReferral(person, {
    title: job.title, company: job.company, url: jobLink(job.original_url || job.apply_url),
    matchedSkills: parse(job.matched_skills, []) || [],
  }, me);
  const ts = new Date(now).toISOString();
  const status = r.auto_approve ? 'approved' : 'drafted';
  const res = db.prepare(`
INSERT INTO outreach (key, job_id, contact_id, channel, kind, template, to_email, to_name, subject, body_text,
                      status, created_at, updated_at, approved_at, send_mode)
VALUES (?, ?, ?, 'email', 'referral', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'review')`).run(
    key, job.job_id, person.id, mail.template, lc(person.email), mail.toName, mail.subject, mail.text,
    status, ts, ts, status === 'approved' ? ts : null,
  );
  const id = Number(res.lastInsertRowid);
  logEvent('outreach_drafted', { jobId: job.job_id, contactId: person.id, outreachId: id, detail: { kind: 'referral', role: person.role } });
  return { ok: true, id, status };
}

/** Draft every referral email that has an address and nothing blocking it. */
export function draftAll({ limit = 200, now = Date.now(), cfg = refreshConfig() } = {}) {
  const r = refCfg(cfg);
  let drafted = 0, approved = 0, jobs = 0;
  if (!r.enabled) return { drafted, approved, jobs, disabled: true };
  for (const job of eligibleJobs({ now, cfg })) {
    let any = false;
    for (const c of pick(job, { now, cfg })) {
      if (drafted >= limit) break;
      const d = createReferralDraft(job, c, { now, cfg });
      if (!d.ok) continue;
      drafted++; any = true;
      if (d.status === 'approved') approved++;
    }
    if (any) jobs++;
  }
  return { drafted, approved, jobs };
}

/** Counts for the panel and the report. */
export function status({ now = Date.now(), cfg = refreshConfig() } = {}) {
  const jobs = eligibleJobs({ now, cfg });
  let people = 0, withEmail = 0, toLookUp = 0, noPeople = 0;
  for (const j of jobs) {
    const ps = pick(j, { now, cfg });
    if (!ps.length) noPeople++;
    people += ps.length;
    withEmail += ps.filter((c) => c.email_status === 'found').length;
    toLookUp += ps.filter((c) => c.email_status === 'unknown').length;
  }
  const out = Object.fromEntries(db.prepare(`SELECT status, COUNT(*) n FROM outreach WHERE kind = 'referral' GROUP BY status`).all().map((x) => [x.status, x.n]));
  return { config: refCfg(cfg), jobs: jobs.length, noPeople, people, withEmail, toLookUp, outreach: out };
}

/** The picks for one job, for the sheet. */
export function forJob(jobId, opts = {}) {
  return pick(jobId, opts).map((c) => ({
    contactId: c.id, name: c.full_name, title: c.job_title, role: c.role, bucket: c.bucket, sharedWith: c.shared_with,
    linkedinUrl: c.linkedin_url, email: c.email, emailStatus: c.email_status,
    outreach: db.prepare(`SELECT id, status, sent_at AS sentAt FROM outreach WHERE job_id = ? AND contact_id = ? AND kind = 'referral'`).get(jobId, c.id) || null,
  }));
}

/** Mailer hook: why a referral email can't go out now (empty when it can). */
export function sendBlocks(o, { now = Date.now(), cfg = refreshConfig() } = {}) {
  const r = refCfg(cfg);
  const blocks = [];
  const c = db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(o.contact_id);
  const job = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(o.job_id);
  if (!c) return [{ code: 'no_contact', text: 'Person no longer on file' }];
  if (!job) return [{ code: 'unknown', text: 'Unknown job' }];
  if (c.do_not_contact) blocks.push({ code: 'do_not_contact', text: 'Marked do-not-contact' });
  if (db.prepare(`SELECT no_contact(?) AS x`).get(c.company).x || db.prepare(`SELECT no_contact(?) AS x`).get(job.company).x)
    blocks.push({ code: 'excluded', text: 'Excluded company' });
  if (['skipped', 'rejected', 'closed'].includes(job.status)) blocks.push({ code: 'skipped', text: `Job is ${job.status}` });
  const to = lc(o.to_email);
  if (c.email_status === 'bounced' || db.prepare(`SELECT 1 FROM outreach WHERE lower(to_email) = ? AND status = 'bounced' LIMIT 1`).get(to))
    blocks.push({ code: 'bounced_before', text: `${to} bounced before` });
  const since = new Date(now - r.cooldown_days * 864e5).toISOString();
  const again = db.prepare(`
SELECT 1 FROM outreach WHERE id != ? AND channel = 'email' AND (contact_id = ? OR lower(to_email) = ?)
   AND (status IN ('sending') OR (sent_at >= ? AND status IN ('sent','replied','no_reply','bounced'))) LIMIT 1`).get(o.id, c.id, to, since);
  if (again) blocks.push({ code: 'cooldown', text: `Already emailed this person in the last ${r.cooldown_days} days` });
  const n = db.prepare(`SELECT COUNT(*) n FROM outreach WHERE job_id = ? AND kind = 'referral' AND id != ? AND status IN ('sending','sent','replied','no_reply','bounced')`).get(o.job_id, o.id).n;
  if (n >= r.per_job) blocks.push({ code: 'per_job', text: `${n} referral emails already sent for this job` });
  return blocks;
}
