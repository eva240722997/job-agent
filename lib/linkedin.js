/**
 * LinkedIn outreach: for each company you applied to, up to three people who
 * work there (a recruiter, an engineering manager, an engineer in your line of
 * work), each with a short connection note.
 *
 * Nothing here touches LinkedIn. The agent only prepares: it picks the people
 * and writes the note. Someone presses Connect in the browser and pastes the
 * note (you, or Claude in Chrome during the hourly job-hunting run, which the
 * user approved on 2026-12-15 for referral asks only), then marks it sent here.
 * The marks are outreach rows with channel 'linkedin' (kind 'connect'), one
 * per person; the Gmail sender only ever reads channel 'email', so these rows
 * can never be emailed.
 *
 * Two modes (config linkedin.mode):
 *  - 'all' (default): three people per company, a recruiter, a manager and a peer.
 *  - 'fill_gaps': LinkedIn only fills what the referral emails left open. A
 *    company gets per_company people in all, counting everyone emailed for a
 *    referral there (bounced emails don't count), so it is LinkedIn only when
 *    an email was missing or bounced. Only people who can refer (managers and
 *    engineers, no recruiters), and the note asks for a referral.
 *
 * People come from JobRight's insider lists (contacts with a LinkedIn URL).
 * Someone already emailed for a referral is left out, so nobody hears from
 * you twice. A person marked "skipped" (profile gone, wrong person) frees the
 * slot for the next best one.
 */
import { db, nowIso, logEvent } from './db.js';
import { refreshConfig } from './config.js';
import { outreachKey } from './migrations.js';
import { roleOf, cleanTitle, shortCompany, tidyName, firstName, sharedOnResume, schoolShort } from './mail-templates.js';

export const DEFAULTS = {
  mode: 'all',        // 'all' | 'fill_gaps' (see the header)
  per_company: 3,     // people per company (in 'fill_gaps': emails + LinkedIn together)
  max_age_days: 30,   // companies you applied to in the last N days
  note_max: 200,      // LinkedIn's limit for a connection note on a free account
};
const ROLES = { all: ['recruiter', 'manager', 'peer'], fill_gaps: ['manager', 'peer'] };
const fillGaps = (r) => r.mode === 'fill_gaps';

/** What a row can be marked; 'none' removes the mark. */
export const MARKS = ['sent', 'accepted', 'replied', 'skipped', 'none'];
const COUNTED = ['sent', 'accepted', 'replied']; // reached out (fills one of the three slots)
const EMAILED = `('drafted','approved','sending','sent','replied','no_reply')`;

const lc = (s) => String(s || '').trim().toLowerCase();

export function liCfg(cfg = refreshConfig()) {
  const caps = cfg.caps || {};
  return {
    ...DEFAULTS, ...(cfg.linkedin || {}),
    per_day: caps.linkedin_invites_per_day ?? 20,
    per_week: caps.linkedin_invites_per_week ?? 80,
  };
}

/** "Acme, Inc." and "ACME" are the same company. */
export function companyKey(s) {
  return lc(s).replace(/[,.]|\b(inc|llc|ltd|corp|corporation|co|company|group|holdings)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
function sameCompany(a, b) {
  const x = companyKey(a), y = companyKey(b);
  return !!x && !!y && (x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `));
}
const excluded = (company) => !!company && !!db.prepare(`SELECT no_contact(?) AS x`).get(company).x;

const APPLIED = `(j.status = 'applied' OR j.applied_at IS NOT NULL)`;
const APPLIED_AT = `COALESCE(j.applied_at, j.status_at)`;

/** The job a note talks about: your latest application at the company, else the job itself. */
function companyJob(job) {
  const applied = db.prepare(`
SELECT j.* FROM jobs j WHERE ${APPLIED} AND lower(j.company) = lower(?) ORDER BY ${APPLIED_AT} DESC LIMIT 1`).get(job.company);
  return applied ? { job: applied, applied: true } : { job, applied: job.status === 'applied' || !!job.applied_at };
}

/** Everyone at the company with a LinkedIn profile, best bucket per person. */
function candidates(company) {
  const rows = db.prepare(`
SELECT c.*, jc.bucket FROM contacts c
  JOIN job_contacts jc ON jc.contact_id = c.id
  JOIN jobs j ON j.job_id = jc.job_id
 WHERE c.linkedin_url IS NOT NULL AND (lower(j.company) = lower(?) OR lower(c.company) = lower(?))`).all(company, company);
  const BEST = { previous_company: 3, school: 2, beyond_network: 1 };
  const seen = new Map();
  for (const c of rows) {
    if (c.company && !sameCompany(c.company, company)) continue; // insiders who have since left
    const prev = seen.get(c.id);
    if (!prev || (BEST[c.bucket] || 0) > (BEST[prev.bucket] || 0)) seen.set(c.id, c);
  }
  return [...seen.values()].map((c) => ({ ...c, role: roleOf(c.job_title) }));
}

const RELEVANT = /\bsre\b|reliability|devops|platform|infrastructure|cloud|kubernetes|systems|\bops\b|\bai\b|ml|machine learning/;
const onResumeOf = (cfg) => (cfg.candidate || {}).on_resume || {};
function rank(c, onResume) {
  let s = 0;
  if (c.bucket === 'previous_company' && sharedOnResume(c, onResume)) s += 4;
  if (c.bucket === 'school' && sharedOnResume(c, onResume)) s += 3;
  if (c.role !== 'recruiter' && RELEVANT.test(lc(c.job_title))) s += 2;
  if (c.role === 'recruiter' && /technical|engineering|tech\b/.test(lc(c.job_title))) s += 1;
  return s;
}

/** The LinkedIn mark for a person, if any (one per person, whatever the company). */
const markOf = (contactId) => db.prepare(`SELECT * FROM outreach WHERE channel = 'linkedin' AND contact_id = ? ORDER BY id DESC LIMIT 1`).get(contactId);

/** Can this person get a LinkedIn note? */
function usable(c) {
  if (c.do_not_contact) return false;
  if (c.role === 'other') return false;
  if (excluded(c.company)) return false;
  // A former colleague from a company the search keeps away from (exclude.no_contact_companies) is not one to lean on.
  if (c.shared_with && c.bucket === 'previous_company' && excluded(c.shared_with)) return false;
  // Already emailed (or about to be) for a referral: one channel per person.
  if (db.prepare(`SELECT 1 FROM outreach WHERE contact_id = ? AND channel = 'email' AND status IN ${EMAILED} LIMIT 1`).get(c.id)) return false;
  return true;
}

/** People at the company already asked for a referral by email (bounced ones don't count). */
export function emailedFor(company) {
  return db.prepare(`
SELECT COUNT(DISTINCT o.contact_id) n FROM outreach o JOIN jobs j ON j.job_id = o.job_id
 WHERE o.channel = 'email' AND o.kind = 'referral' AND o.status IN ${EMAILED} AND lower(j.company) = lower(?)`).get(company).n;
}

/**
 * The people for one company, best first: whoever you already reached on
 * LinkedIn, then a recruiter, a manager and a peer, then the best of the rest.
 * In 'fill_gaps' mode: no recruiters, and only as many as the emails left open.
 */
export function pick(company, { cfg = refreshConfig() } = {}) {
  const r = liCfg(cfg);
  if (!company || excluded(company)) return [];
  const roles = ROLES[r.mode] || ROLES.all;
  const slots = fillGaps(r) ? Math.max(0, r.per_company - emailedFor(company)) : r.per_company;
  const all = candidates(company).map((c) => ({ ...c, mark: markOf(c.id) || null }));
  const out = all.filter((c) => c.mark && COUNTED.includes(c.mark.status));
  const pool = all.filter((c) => !c.mark && usable(c) && roles.includes(c.role))
    .map((c) => ({ ...c, score: rank(c, onResumeOf(cfg)) }))
    .sort((a, b) => b.score - a.score || a.id - b.id);
  for (const role of roles) {
    if (out.length >= slots) break;
    if (out.some((c) => c.role === role)) continue;
    const c = pool.find((x) => x.role === role && !out.includes(x));
    if (c) out.push(c);
  }
  for (const c of pool) {
    if (out.length >= slots) break;
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

/**
 * A connection note of at most note_max characters. Shared employer or school
 * only when it is on the resume (candidate.on_resume). The intro is
 * mail.pitch.note_intro; when it already names the shared employer, the note
 * uses mail.pitch.note_intro_shared instead, so the employer isn't said twice.
 */
export function composeNote(person, { title, company, applied = true }, { pitch = {}, referral = false, onResume = {} } = {}, max = DEFAULTS.note_max) {
  const first = firstName(person.first_name || person.full_name);
  const co = shortCompany(tidyName(company)) || 'your company';
  const role = roleOf(person.job_title);
  const w = person.bucket === 'previous_company' ? shortCompany(person.shared_with) : String(person.shared_with || '').trim();
  const shared = !sharedOnResume(person, onResume) ? ''
    : person.bucket === 'school' ? `Fellow ${schoolShort(w, onResume)} alum here. `
      : `We both worked at ${w}. `;
  const intro = pitch.note_intro || `I'm a ${lc(pitch.role || 'engineer')}.`;
  const repeats = shared && person.bucket === 'previous_company' && lc(intro).includes(lc(w));
  const me = repeats && pitch.note_intro_shared ? pitch.note_intro_shared : intro;
  const ask = role === 'manager' ? 'Would love to connect and hear about the team.'
    : referral && applied ? 'Would you be open to referring me?' : 'Would love to connect.';
  const did = applied ? 'I just applied for' : "I'm interested in";
  const hi = first ? `Hi ${first}, ` : 'Hi, ';
  const full = cleanTitle(title) || 'an open';
  const short = full.length > 45 ? `${full.slice(0, 44).replace(/[\s,–-]+\S*$/, '')}…` : full;
  // After "Hi Sam, " the sentence goes on in lower case ("we both worked…"), except "I".
  const join = (body) => (first ? hi + (/^I\b/.test(body) ? body : body[0].toLowerCase() + body.slice(1)) : hi + body);
  const variants = [];
  for (const t of [full, short]) {
    variants.push(join(`${shared}${did} the ${t} role at ${co}. ${me} ${ask}`));
    variants.push(join(`${shared}${did} the ${t} role at ${co}. ${ask}`));
  }
  variants.push(join(`${shared}${did} a role at ${co}. ${ask}`));
  const note = variants.find((v) => v.length <= max) || variants[variants.length - 1].slice(0, max);
  return note.replace(/\s+/g, ' ').trim();
}

/** Notes marked sent today and in the last 7 days, against the caps. */
export function counts({ now = Date.now(), cfg = refreshConfig() } = {}) {
  const r = liCfg(cfg);
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  const n = (since) => db.prepare(`SELECT COUNT(*) n FROM outreach WHERE channel = 'linkedin' AND sent_at >= ?`).get(since).n;
  return { today: n(d.toISOString()), week: n(new Date(now - 7 * 864e5).toISOString()), perDay: r.per_day, perWeek: r.per_week };
}

/** The dialog: one company's three people with notes and marks. */
export function forCompany(jobId, { now = Date.now(), cfg = refreshConfig() } = {}) {
  const job0 = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
  if (!job0) return { error: 'unknown job' };
  if (excluded(job0.company)) return { company: job0.company, excluded: true, people: [], ...counts({ now, cfg }) };
  const { job, applied } = companyJob(job0);
  const r = liCfg(cfg);
  const pitch = ((cfg.mail || {}).pitch) || {};
  const people = pick(job0.company, { cfg }).map((c) => ({
    contactId: c.id, name: c.full_name, title: c.job_title, role: c.role, bucket: c.bucket,
    sharedWith: sharedOnResume(c, onResumeOf(cfg)) ? c.shared_with : null, linkedinUrl: c.linkedin_url,
    note: c.mark ? c.mark.body_text
      : composeNote(c, { title: job.title, company: job.company, applied }, { pitch, referral: fillGaps(r), onResume: onResumeOf(cfg) }, r.note_max),
    status: c.mark ? c.mark.status : null, sentAt: c.mark ? c.mark.sent_at : null,
  }));
  const skipped = db.prepare(`
SELECT COUNT(*) n FROM outreach o JOIN jobs j ON j.job_id = o.job_id
 WHERE o.channel = 'linkedin' AND o.status = 'skipped' AND lower(j.company) = lower(?)`).get(job0.company).n;
  return { company: job0.company, jobId: job.job_id, jobTitle: job.title, applied, people, skipped, ...counts({ now, cfg }) };
}

/**
 * Invites still to send, for the hourly run: one entry per company you applied
 * to in the last max_age_days (latest application first) with the people not
 * yet reached and their notes. Stops listing once the day's or week's cap is used.
 */
export function queue({ now = Date.now(), cfg = refreshConfig() } = {}) {
  const r = liCfg(cfg);
  const c = counts({ now, cfg });
  const left = Math.max(0, Math.min(r.per_day - c.today, r.per_week - c.week));
  const since = new Date(now - r.max_age_days * 864e5).toISOString();
  const jobs = db.prepare(`
SELECT j.job_id, j.company FROM jobs j WHERE ${APPLIED} AND ${APPLIED_AT} >= ? ORDER BY ${APPLIED_AT} DESC`).all(since);
  const seen = new Set(); const items = []; let n = 0;
  for (const j of jobs) {
    if (n >= left) break;
    const k = companyKey(j.company);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    const d = forCompany(j.job_id, { now, cfg });
    const todo = (d.people || []).filter((p) => !p.status);
    if (!todo.length) continue;
    items.push({ jobId: d.jobId, company: d.company, jobTitle: d.jobTitle, people: todo.slice(0, left - n) });
    n += Math.min(todo.length, left - n);
  }
  return { mode: r.mode, left, ...c, items };
}

/**
 * Invites still waiting for an answer (marked 'sent'), oldest first, with the
 * profile and the note, so a run can check who accepted. A note that starts
 * with "(no note)" was sent bare: its text is the referral ask to send as a
 * message once the person accepts.
 */
export function awaiting() {
  return db.prepare(`
SELECT o.id, o.job_id AS jobId, o.contact_id AS contactId, c.full_name AS name, c.linkedin_url AS linkedinUrl,
       j.company, j.title AS jobTitle, o.body_text AS note, o.sent_at AS sentAt
  FROM outreach o JOIN contacts c ON c.id = o.contact_id LEFT JOIN jobs j ON j.job_id = o.job_id
 WHERE o.channel = 'linkedin' AND o.status = 'sent' ORDER BY o.sent_at`).all();
}

/** Mark one person: sent / accepted / replied / skipped, or 'none' to undo. */
export function mark({ jobId, contactId, status, note, by = 'manual' }, { now = Date.now(), cfg = refreshConfig() } = {}) {
  if (!MARKS.includes(status)) return { ok: false, error: `status must be one of ${MARKS.join(', ')}` };
  const job0 = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(jobId);
  const c = db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(Number(contactId));
  if (!job0 || !c) return { ok: false, error: 'unknown job or person' };
  if (excluded(job0.company) || excluded(c.company)) return { ok: false, error: 'excluded company' };
  const ts = new Date(now).toISOString();
  const prev = markOf(c.id);
  if (status === 'none') {
    if (prev) db.prepare(`DELETE FROM outreach WHERE id = ?`).run(prev.id);
    return { ok: true, removed: !!prev };
  }
  if (prev) {
    db.prepare(`UPDATE outreach SET status = ?, updated_at = ?,
       sent_at = CASE WHEN ? IN ('sent','accepted','replied') THEN COALESCE(sent_at, ?) ELSE sent_at END,
       replied_at = CASE WHEN ? = 'replied' THEN COALESCE(replied_at, ?) ELSE replied_at END
     WHERE id = ?`).run(status, ts, status, ts, status, ts, prev.id);
    logEvent('linkedin_marked', { jobId: prev.job_id, contactId: c.id, outreachId: prev.id, detail: { status } });
    return { ok: true, id: prev.id, status };
  }
  const { job, applied } = companyJob(job0);
  const body = note || composeNote({ ...c, bucket: bucketOf(c.id, job0.company) }, { title: job.title, company: job.company, applied },
    { pitch: ((cfg.mail || {}).pitch) || {}, referral: fillGaps(liCfg(cfg)), onResume: onResumeOf(cfg) }, liCfg(cfg).note_max);
  const sent = COUNTED.includes(status) ? ts : null;
  const res = db.prepare(`
INSERT INTO outreach (key, job_id, contact_id, channel, kind, template, to_name, body_text, status,
                      created_at, updated_at, sent_at, replied_at, send_mode)
VALUES (?, ?, ?, 'linkedin', 'connect', 'linkedin_connect', ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    outreachKey(job.job_id, c.id, 'linkedin', 'connect'), job.job_id, c.id, c.full_name, body, status,
    ts, ts, sent, status === 'replied' ? ts : null, by === 'claude' ? 'claude' : 'manual',
  );
  const id = Number(res.lastInsertRowid);
  logEvent('linkedin_marked', { jobId: job.job_id, contactId: c.id, outreachId: id, detail: { status } });
  return { ok: true, id, status };
}

function bucketOf(contactId, company) {
  const c = candidates(company).find((x) => x.id === contactId);
  return c ? c.bucket : null;
}

/**
 * Per company, for the roles sheet: people on file, and how many were reached,
 * accepted, replied. Keyed by companyKey().
 */
export function summary() {
  const out = new Map();
  const get = (co) => { const k = companyKey(co); if (!out.has(k)) out.set(k, { people: 0, sent: 0, accepted: 0, replied: 0, skipped: 0, applied: false }); return out.get(k); };
  for (const r of db.prepare(`
SELECT j.company AS co, COUNT(DISTINCT c.id) AS n FROM jobs j
  JOIN job_contacts jc ON jc.job_id = j.job_id JOIN contacts c ON c.id = jc.contact_id
 WHERE c.linkedin_url IS NOT NULL AND c.do_not_contact = 0 GROUP BY lower(j.company)`).all()) get(r.co).people = Math.max(get(r.co).people, r.n);
  for (const r of db.prepare(`
SELECT j.company AS co, o.status, COUNT(*) AS n FROM outreach o JOIN jobs j ON j.job_id = o.job_id
 WHERE o.channel = 'linkedin' GROUP BY lower(j.company), o.status`).all()) {
    const s = get(r.co);
    if (r.status === 'skipped') s.skipped += r.n;
    else if (COUNTED.includes(r.status)) {
      s.sent += r.n;
      if (r.status === 'accepted' || r.status === 'replied') s.accepted += r.n;
      if (r.status === 'replied') s.replied += r.n;
    }
  }
  for (const r of db.prepare(`SELECT DISTINCT j.company AS co FROM jobs j WHERE ${APPLIED}`).all()) get(r.co).applied = true;
  return out;
}

/** Adds `linkedin` to each roles-sheet row. */
export function decorate(rows) {
  const s = summary();
  const blank = { people: 0, sent: 0, accepted: 0, replied: 0, skipped: 0, applied: false };
  for (const r of rows) {
    const x = s.get(companyKey(r.company)) || blank;
    r.linkedin = { ...x, excluded: r.company ? excluded(r.company) : false };
  }
  return rows;
}

export const _test = { candidates, usable, companyJob, nowIso };
