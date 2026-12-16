/**
 * Finding a recruiter's email when the post doesn't carry one.
 *
 * 1. Their other Dice posts (reliable). A recruiter's profile page lists every
 *    job they posted; an Easy Apply one carries applicationDetail.email, which
 *    is usually their own inbox. The extension fetches the pages in your Dice
 *    tab; this module only parses them. Source: 'dice_other_post'.
 * 2. Colleagues' format (a guess). When we already know two or more
 *    people's addresses at the same company and they agree on a format
 *    (first.last@, flast@ ...), apply it, after checking the domain takes
 *    mail (MX record). Source: 'pattern', status 'guessed'. Never sent by Auto.
 * 3. Google, by hand. Ready-made searches you open yourself. Google closed
 *    its search API to new users (it ends 2027-01-01) and automated queries
 *    break its terms, so nothing here searches Google on its own.
 */
import { promises as dns } from 'node:dns';
import { db, nowIso, logEvent } from './db.js';
import { refreshConfig, compact } from './config.js';
import * as dice from './dice.js';

const lc = (s) => String(s || '').trim().toLowerCase();
const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|outlook|hotmail|live|msn|aol|icloud|me|proton(mail)?|gmx|zoho|mail|yandex)\.[a-z.]+$/;

/* ------------------------------------------- 1. recruiter's other posts */

/** Recruiters behind live matches who have no address yet; re-check weekly. */
export function recruiterLookups(limit = 5, now = Date.now()) {
  const since = new Date(now - 7 * 864e5).toISOString();
  return db.prepare(`
SELECT DISTINCT c.id AS contactId, c.dice_profile_id AS diceId, c.full_name AS name
  FROM contacts c
  JOIN job_contacts jc ON jc.contact_id = c.id AND jc.source = 'dice'
  JOIN jobs j ON j.job_id = jc.job_id
 WHERE c.dice_profile_id IS NOT NULL AND c.email IS NULL
   AND j.status IN ('shortlisted', 'scored') AND j.apply_email IS NULL
   AND (c.email_checked_at IS NULL OR c.email_checked_at < ?)
 LIMIT ?`).all(since, limit);
}

/**
 * The recruiter's profile page (RSC). Returns the Easy Apply posts worth
 * opening (at most 2), or settles it at once when one of their posts we
 * already hold has a personal address.
 */
export function ingestRecruiterProfile({ contactId, rsc }) {
  const c = db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(contactId);
  if (!c) return { ok: false, error: `unknown contact ${contactId}` };
  const jobs = dice.valuesAfterKey(String(rsc || ''), 'jobs').filter(Array.isArray).flat()
    .filter((x) => x && typeof x === 'object' && x.guid);
  const known = db.prepare(`
SELECT j.apply_email FROM jobs j JOIN job_contacts jc ON jc.job_id = j.job_id
 WHERE jc.contact_id = ? AND j.apply_email IS NOT NULL AND j.apply_email_kind = 'person' LIMIT 1`).get(contactId);
  if (known) {
    setFound(contactId, known.apply_email, 'dice_other_post');
    return { ok: true, found: known.apply_email, fetch: [] };
  }
  const mine = new Set(db.prepare(`SELECT j.job_id FROM jobs j JOIN job_contacts jc ON jc.job_id = j.job_id WHERE jc.contact_id = ?`)
    .all(contactId).map((r) => r.job_id.replace(/^dice:/, '')));
  const fetch = jobs.filter((x) => x.easyApply && !mine.has(x.guid)).map((x) => x.guid).slice(0, 2);
  if (!fetch.length) markChecked(contactId);
  return { ok: true, posts: jobs.length, fetch };
}

/** One of the recruiter's other posts (job-detail RSC). Keeps the address only if it's theirs. */
export function ingestRecruiterPost({ contactId, rsc }) {
  const cfg = refreshConfig();
  const c = db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(contactId);
  if (!c) return { ok: false, error: `unknown contact ${contactId}` };
  const d = dice.parseDetail(String(rsc || ''));
  markChecked(contactId);
  if (!d.applyEmail || !d.recruiter || d.recruiter.id !== c.dice_profile_id) return { ok: true, found: null };
  if (dice.emailKind(d.applyEmail, cfg) !== 'person') return { ok: true, found: null, kind: dice.emailKind(d.applyEmail, cfg) };
  setFound(contactId, d.applyEmail, 'dice_other_post');
  return { ok: true, found: lc(d.applyEmail) };
}

function setFound(contactId, email, source) {
  db.prepare(`UPDATE contacts SET email = ?, email_status = 'found', email_kind = 'person', email_source = ?, email_checked_at = ? WHERE id = ? AND email IS NULL`)
    .run(lc(email), source, nowIso(), contactId);
  logEvent('email_found', { contactId, detail: { source } });
}
const markChecked = (id) => db.prepare(`UPDATE contacts SET email_checked_at = ? WHERE id = ?`).run(nowIso(), id);

/* ------------------------------------------------- 2. colleagues' format */

const NAME_RE = /^[a-z][a-z'-]+$/;
function nameParts(full) {
  const p = lc(full).replace(/[^a-z\s'-]/g, ' ').split(/\s+/).filter(Boolean);
  if (p.length < 2 || !NAME_RE.test(p[0]) || !NAME_RE.test(p[p.length - 1])) return null;
  return { f: p[0].replace(/['-]/g, ''), l: p[p.length - 1].replace(/['-]/g, '') };
}

export const PATTERNS = {
  'first.last': ({ f, l }) => `${f}.${l}`,
  firstlast: ({ f, l }) => `${f}${l}`,
  flast: ({ f, l }) => `${f[0]}${l}`,
  'f.last': ({ f, l }) => `${f[0]}.${l}`,
  first_last: ({ f, l }) => `${f}_${l}`,
  firstl: ({ f, l }) => `${f}${l[0]}`,
  'first.l': ({ f, l }) => `${f}.${l[0]}`,
  'last.first': ({ f, l }) => `${l}.${f}`,
  lastf: ({ f, l }) => `${l}${f[0]}`,
  first: ({ f }) => f,
};

/** Which format(s) a known address follows. */
export function patternsOf(fullName, email) {
  const n = nameParts(fullName);
  const [local] = lc(email).split('@');
  if (!n || !local) return [];
  return Object.entries(PATTERNS).filter(([, fn]) => fn(n) === local).map(([k]) => k);
}

/** People at the same company whose address and name we both know. */
function colleagues(company, excludeId) {
  const key = compact(company);
  if (!key) return [];
  return db.prepare(`SELECT id, full_name, company, email FROM contacts WHERE email IS NOT NULL AND email_status IN ('found','verified') AND full_name IS NOT NULL AND id != ?`)
    .all(excludeId ?? -1).filter((r) => compact(r.company) === key);
}

/** Every mail domain seen for a company: its apply-to addresses and its people. */
export function companyDomains(company) {
  const key = compact(company);
  if (!key) return [];
  const doms = new Map();
  const add = (e) => { const d = lc(e).split('@')[1]; if (d && !FREE_MAIL.test(d)) doms.set(d, (doms.get(d) || 0) + 1); };
  for (const r of db.prepare(`SELECT company, apply_email FROM jobs WHERE apply_email IS NOT NULL`).all()) if (compact(r.company) === key) add(r.apply_email);
  for (const r of db.prepare(`SELECT company, email FROM contacts WHERE email IS NOT NULL`).all()) if (compact(r.company) === key) add(r.email);
  return [...doms.entries()].sort((a, b) => b[1] - a[1]).map(([d]) => d)
    .filter((d) => !refreshConfig().dice?.ats_email_domains?.some((a) => d === a || d.endsWith(`.${a}`)));
}

const mxCache = new Map(); // domain -> { ok, at }; a "no" is retried after an hour (DNS hiccups)
export async function takesMail(domain, resolver) {
  const hit = !resolver && mxCache.get(domain);
  if (hit && (hit.ok || Date.now() - hit.at < 3600e3)) return hit.ok;
  let ok = false;
  try { ok = (await (resolver || dns.resolveMx)(domain)).length > 0; } catch { ok = false; }
  if (!resolver) mxCache.set(domain, { ok, at: Date.now() });
  return ok;
}

/**
 * Guess a recruiter's address from colleagues' format. Needs two colleagues
 * that agree (one is too easy to get wrong) and a domain with an MX record.
 */
export async function guessFromColleagues(contactId, { resolver } = {}) {
  const c = db.prepare(`SELECT * FROM contacts WHERE id = ?`).get(contactId);
  if (!c) return { ok: false, error: `unknown contact ${contactId}` };
  if (c.email) return { ok: true, email: c.email, source: c.email_source, already: true };
  const n = nameParts(c.full_name);
  if (!n) return { ok: true, email: null, why: 'No usable first and last name' };
  const votes = new Map();
  for (const k of colleagues(c.company, c.id)) {
    const dom = lc(k.email).split('@')[1];
    if (!dom || FREE_MAIL.test(dom)) continue;
    for (const p of patternsOf(k.full_name, k.email)) {
      const key = `${p}@${dom}`;
      votes.set(key, (votes.get(key) || 0) + 1);
    }
  }
  const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!best || best[1] < 2) return { ok: true, email: null, why: best ? 'Only one colleague\'s address to go on' : 'No colleagues\' addresses known', votes: Object.fromEntries(votes) };
  const [pat, dom] = best[0].split('@');
  if (!(await takesMail(dom, resolver))) return { ok: true, email: null, why: `${dom} has no mail server` };
  const email = `${PATTERNS[pat](n)}@${dom}`;
  db.prepare(`UPDATE contacts SET email = ?, email_status = 'guessed', email_kind = 'person', email_source = 'pattern', email_checked_at = ? WHERE id = ? AND email IS NULL`)
    .run(email, nowIso(), contactId);
  logEvent('email_guessed', { contactId, detail: { pattern: pat, domain: dom, colleagues: best[1] } });
  return { ok: true, email, source: 'pattern', pattern: pat, colleagues: best[1] };
}

/* ------------------------------------------------------ 3. Google, by hand */

const g = (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`;

/** Searches to open yourself, most useful first. */
export function googleSearches({ recruiter, company, title, domains = [] }) {
  const out = [];
  const co = String(company || '').replace(/,?\s*(inc|llc|l\.l\.c|corp(oration)?|ltd|co)\.?$/i, '').trim();
  if (recruiter) {
    out.push({ label: 'Name + company + email', url: g(`"${recruiter}" "${co}" email`) });
    if (domains[0]) out.push({ label: `Name @${domains[0]}`, url: g(`"${recruiter}" "@${domains[0]}"`) });
    out.push({ label: 'LinkedIn profile', url: g(`"${recruiter}" "${co}" recruiter site:linkedin.com/in`) });
  } else {
    out.push({ label: 'Recruiter for this role', url: g(`"${co}" recruiter "${title}"`) });
  }
  if (domains[0]) out.push({ label: `Email format at ${domains[0]}`, url: g(`"@${domains[0]}" email format`) });
  else if (co) out.push({ label: 'Company email format', url: g(`"${co}" email format`) });
  return out;
}

/** Everything the panel's "Find email" shows for a job. */
export async function findForJob(jobId, opts = {}) {
  const r = db.prepare(`
SELECT j.job_id, j.title, j.company, j.apply_email, jc.contact_id, c.full_name, c.email, c.email_source, c.dice_profile_id
  FROM jobs j
  LEFT JOIN job_contacts jc ON jc.job_id = j.job_id AND jc.source = 'dice'
  LEFT JOIN contacts c ON c.id = jc.contact_id
 WHERE j.job_id = ?`).get(jobId);
  if (!r) return { ok: false, error: `unknown job ${jobId}` };
  const domains = companyDomains(r.company);
  let guess = null;
  if (r.contact_id && !r.email && !r.apply_email) guess = await guessFromColleagues(r.contact_id, opts);
  const now = r.contact_id ? db.prepare(`SELECT email, email_source, email_status FROM contacts WHERE id = ?`).get(r.contact_id) : null;
  return {
    ok: true,
    email: r.apply_email || now?.email || null,
    source: r.apply_email ? 'dice_apply' : now?.email_source || null,
    status: now?.email_status || null,
    guess,
    domains,
    pendingDiceLookup: Boolean(r.dice_profile_id && !now?.email),
    google: googleSearches({ recruiter: r.full_name, company: r.company, title: r.title, domains }),
  };
}
