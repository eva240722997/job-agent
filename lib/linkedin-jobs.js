/**
 * LinkedIn jobs from the public guest pages: the ones linkedin.com shows to a
 * visitor who is not signed in. No cookies and no account are involved, so
 * reading them cannot touch a LinkedIn account (the signed-in one was
 * restricted for automation on 2026-12-10). Applying with Easy Apply needs a
 * signed-in account and stays a hand (or browser-skill) step.
 *
 *   search: /jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=…&location=…&start=0
 *           ten <li> job cards per page
 *   detail: /jobs-guest/jobs/api/jobPosting/<id>
 *           description, criteria (seniority, employment type), and the apply
 *           button: "public_jobs_apply-link-onsite" is Easy Apply, "-offsite" the company site
 *
 * Shapes recorded 2026-12-15 (docs/LINKEDIN-JOBS.md).
 */
import * as dice from './dice.js';

export const LI_ORIGIN = 'https://www.linkedin.com';
export const jobUrl = (id) => `${LI_ORIGIN}/jobs/view/${id}/`;
export const detailUrl = (id) => `${LI_ORIGIN}/jobs-guest/jobs/api/jobPosting/${id}`;

const WT = { onsite: 1, remote: 2, hybrid: 3 };

/**
 * The guest search URL for one search at one place.
 * s: { query, location, distance?, workplace? ("remote" | "hybrid,remote"), postedHours?, easyApplyOnly? }
 */
export function searchUrl(s, start = 0) {
  const q = new URLSearchParams();
  q.set('keywords', s.query);
  q.set('location', s.location || 'United States');
  if (s.distance) q.set('distance', String(s.distance));
  const wt = String(s.workplace || '').split(/[,\s]+/).map((w) => WT[w.toLowerCase()]).filter(Boolean);
  if (wt.length) q.set('f_WT', wt.join(','));
  if (s.postedHours) q.set('f_TPR', `r${Math.round(s.postedHours * 3600)}`);
  if (s.easyApplyOnly) q.set('f_AL', 'true');
  q.set('sortBy', 'DD');
  q.set('start', String(start));
  return `${LI_ORIGIN}/jobs-guest/jobs/api/seeMoreJobPostings/search?${q}`;
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
export function decode(s) {
  return String(s ?? '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      }
      return ENT[e.toLowerCase()] ?? m;
    });
}
const text = (html) => decode(String(html ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const inner = (html, cls) => {
  const m = new RegExp(`<([a-z0-9]+)[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>([\\s\\S]*?)</\\1>`, 'i').exec(html);
  return m ? m[2] : null;
};

/**
 * One search page. Returns { jobs: [...], count } or null when the page is not
 * a job list (a check page, an error page). An empty string is the end of the
 * results: { jobs: [], count: 0 }.
 */
export function parseSearch(html) {
  const s = String(html ?? '');
  if (!s.trim()) return { jobs: [], count: 0 };
  if (!/jobPosting:\d+|base-search-card/.test(s)) return null;
  const jobs = [];
  const seen = new Set();
  for (const li of s.split(/<li[\s>]/i).slice(1)) {
    const id = (/urn:li:jobPosting:(\d+)/.exec(li) || /\/jobs\/view\/[^"?]*?-(\d{6,})\b/.exec(li) || [])[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title = text(inner(li, 'base-search-card__title'));
    const company = text(inner(li, 'base-search-card__subtitle'));
    const location = text(inner(li, 'job-search-card__location'));
    const salary = text(inner(li, 'job-search-card__salary-info')) || null;
    const date = (/<time[^>]*datetime="(\d{4}-\d{2}-\d{2})"/.exec(li) || [])[1] || null;
    const easy = /Easy Apply/i.test(text(inner(li, 'job-posting-benefits') || ''));
    if (!title) continue;
    jobs.push({
      id, title, company, location, salary, pay: dice.parsePay(salary),
      postedAt: date ? `${date}T00:00:00.000Z` : null, url: jobUrl(id), easyApply: easy || null,
      isRemote: /\bremote\b/i.test(`${title} ${location}`),
    });
  }
  return { jobs, count: jobs.length };
}

/**
 * One job page. Returns null when it is not a job page; { closed: true } for a
 * job that no longer takes applications.
 */
export function parseDetail(html) {
  const s = String(html ?? '');
  if (!/top-card-layout|show-more-less-html|description__job-criteria/.test(s)) return null;
  const closed = /No longer accepting applications/i.test(s);
  const descHtml = inner(s, 'show-more-less-html__markup') || inner(s, 'description__text') || '';
  const descriptionText = decode(descHtml
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|li|h\d|div)>/gi, '\n').replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  const criteria = {};
  for (const m of s.matchAll(/description__job-criteria-subheader[^>]*>([\s\S]*?)<\/h3>\s*<span[^>]*description__job-criteria-text[^>]*>([\s\S]*?)<\/span>/gi)) {
    criteria[text(m[1]).toLowerCase()] = text(m[2]);
  }
  const onsite = /public_jobs_apply-link-onsite/.test(s);
  const offsite = /public_jobs_apply-link-offsite/.test(s);
  const applyUrl = (/<code[^>]*id="applyUrl"[^>]*>\s*<!--\s*"([^"]+)"\s*-->/.exec(s) || [])[1] || null;
  const salary = text(inner(s, 'compensation__salary') || inner(s, 'salary') || '') || null;
  const applicants = text(inner(s, 'num-applicants__caption') || '') || null;
  const company = text(inner(s, 'topcard__org-name-link') || '') || null;
  const location = text((/topcard__flavor--bullet[^>]*>([\s\S]*?)<\/span>/.exec(s) || [])[1] || '') || null;
  return {
    closed,
    descriptionText,
    seniority: criteria['seniority level'] || null,
    employment: criteria['employment type'] || null,
    jobFunction: criteria['job function'] || null,
    industries: criteria.industries || null,
    easyApply: onsite ? true : offsite ? false : null,
    applyUrl: applyUrl ? decode(applyUrl) : null,
    salary, pay: dice.parsePay(salary), applicants, company, location,
    isRemote: /\bremote\b/i.test(location || ''),
  };
}
