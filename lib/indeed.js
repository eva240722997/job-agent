/*
 * Indeed adapter: the pure part (no database). See docs/INDEED-API.md.
 *
 * The extension fetches two kinds of page in your signed-in indeed.com tab,
 * as plain same-origin GETs, and posts the HTML here:
 *   /jobs?q=…&l=Seattle%2C+WA&radius=50&fromage=3&sort=date[&start=10]   (or l=Remote, no radius)
 *       jobs in  window.mosaic.providerData["mosaic-provider-jobcards"]={…};
 *       total + page links in  window._initialData={…};
 *   /viewjob?jk=<jk>
 *       everything in  window._rootProps = {…};  ->  .preloadedVJData
 * Each blob is found by its marker, cut out with a string-aware brace scan and
 * JSON.parse'd. Indeed has no recruiter and no apply-to email: it is a source
 * of leads to apply to, not of people to write to.
 */
import { extractBalanced, htmlText } from './dice.js';

export const INDEED_ORIGIN = 'https://www.indeed.com';
export const viewjobUrl = (jk) => `${INDEED_ORIGIN}/viewjob?jk=${jk}`;
export const JK = /^[0-9a-f]{16}$/i;

/** The JSON object assigned after `marker` (e.g. `window._rootProps =`), or null. */
export function assigned(html, marker) {
  const t = String(html || '');
  const i = t.indexOf(marker);
  if (i < 0) return null;
  const start = t.indexOf('{', i + marker.length);
  if (start < 0 || start - (i + marker.length) > 4) return null;
  const s = extractBalanced(t, start);
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

const labels = (attrs, kind) => ((attrs || []).find((a) => a && a.label === kind)?.attributes || []).map((x) => x.label).filter(Boolean);
const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);

const UNIT = { YEARLY: 'year', HOURLY: 'hour', MONTHLY: 'month', WEEKLY: 'week', DAILY: 'day' };

/** Indeed salary -> {min,max,unit}; only hourly and yearly are kept (the floors are in those units). */
function salary(min, max, type) {
  const unit = UNIT[String(type || '').toUpperCase()] || null;
  if (!unit || !['year', 'hour'].includes(unit) || !(max > 0 || min > 0)) return { min: null, max: null, unit: null };
  return { min: min > 0 ? min : max, max: max > 0 ? max : min, unit };
}

function card(r) {
  const tax = r.taxonomyAttributes || [];
  const remote = labels(tax, 'remote');
  const types = [...new Set([...labels(tax, 'job-types'), ...(r.jobTypes || [])])];
  const ex = r.extractedSalary || {};
  const workplace = r.remoteLocation ? ['Remote'] : remote.map((x) => (/hybrid/i.test(x) ? 'Hybrid' : /remote/i.test(x) ? 'Remote' : x));
  return {
    jk: String(r.jobkey || '').toLowerCase(),
    title: String(r.displayTitle || r.title || '').trim(),
    company: r.company || null,
    location: r.formattedLocation || [r.jobLocationCity, r.jobLocationState].filter(Boolean).join(', ') || null,
    isRemote: r.remoteLocation === true,
    workModel: [...new Set(workplace)].join(', ') || null,
    employment: types.join(', ') || null,
    salary: (r.salarySnippet && (r.salarySnippet.text || r.salarySnippet.salaryTextFormatted)) || null,
    pay: salary(ex.min, ex.max, ex.type),
    postedAt: iso(r.createDate),
    indeedApply: r.indeedApplyable === true || r.indeedApplyEnabled === true,
    sponsored: r.sponsored === true,
    expired: r.expired === true,
    url: viewjobUrl(String(r.jobkey || '').toLowerCase()),
  };
}

/**
 * A search page -> { jobs, total, nextStart, bot } or null when the page has
 * no job-card data (a challenge page, a sign-in page, or a format change).
 */
export function parseSearch(html) {
  const cards = assigned(html, 'window.mosaic.providerData["mosaic-provider-jobcards"]=');
  const model = cards && cards.metaData && cards.metaData.mosaicProviderJobCardsModel;
  if (!model || !Array.isArray(model.results)) return null;
  const init = assigned(html, 'window._initialData=') || {};
  const total = init.searchTitleBarModel ? Number(init.searchTitleBarModel.totalNumResults) : null;
  const pageNum = Number(init.pageNum || model.pageNumber || 1);
  // The page links carry start=…; a link labelled with a higher page number means there is a next page.
  let nextStart = null;
  for (const l of init.pageLinks || []) {
    const n = Number(l && l.label);
    const m = /[?&]start=(\d+)/.exec((l && l.href) || '');
    if (n === pageNum + 1 && m) nextStart = Number(m[1]);
  }
  const seen = new Set();
  const jobs = [];
  for (const r of model.results) {
    const c = card(r || {});
    if (!JK.test(c.jk) || seen.has(c.jk)) continue;
    seen.add(c.jk);
    jobs.push(c);
  }
  return { jobs, total, nextStart, pageNum, bot: model.bot === true };
}

/** A viewjob page -> the detail fields, or null when the page has no job data. */
export function parseDetail(html) {
  const root = assigned(html, 'window._rootProps =') || assigned(html, 'window._rootProps=');
  const v = root && root.preloadedVJData;
  if (!v) return null;
  const info = (v.jobInfoWrapperModel && v.jobInfoWrapperModel.jobInfoModel) || {};
  const head = info.jobInfoHeaderModel || {};
  const meta = info.jobMetadataHeaderModel || {};
  const descHtml = info.sanitizedJobDescription || '';
  const types = [...new Set([meta.jobType, ...(head.jobTypes || []).map((t) => (typeof t === 'string' ? t : t && t.label))].filter(Boolean))];
  const applyType = v.indeedApplyButtonContainer ? 'INDEED_APPLY'
    : (v.viewJobButtonLinkContainerModel && v.viewJobButtonLinkContainerModel.viewJobButtonLinkModel) ? 'COMPANY_SITE' : null;
  return {
    jk: String(v.jobKey || '').toLowerCase() || null,
    title: v.jobTitle || null,
    company: head.companyName || null,
    location: head.formattedLocation || v.jobLocation || null,
    isRemote: head.remoteLocation === true,
    remoteWorkModel: head.remoteWorkModel && (head.remoteWorkModel.text || head.remoteWorkModel.type || null),
    employment: types.join(', ') || null,
    pay: salary(head.salaryMin, head.salaryMax, head.salaryType),
    descriptionText: htmlText(descHtml),
    applyType,
  };
}

/**
 * Search path for one saved search; `start` pages by 10 (pages overlap, so dedupe by jk).
 * Location "Remote" is Indeed's nationwide remote search: no radius. It also
 * returns jobs listed under a city whose remote tag says "Remote". A state name
 * ("California") searches the whole state; with few hits Indeed pads the page
 * with nearby filler cards (checked 2026-12-14).
 */
export function searchPath(s, cfg, start = 0) {
  const i = cfg.indeed || {};
  const l = s.location || i.location || 'Seattle, WA';
  const qs = new URLSearchParams({ q: s.query, l });
  // A search with radius: null (a state, or Remote) sends none.
  const radius = s.radius === undefined ? (i.radius ?? 50) : s.radius;
  if (radius != null && !/^remote$/i.test(l)) qs.set('radius', String(radius));
  qs.set('fromage', String(s.fromage ?? i.fromage ?? 3));
  qs.set('sort', 'date');
  if (start) qs.set('start', String(start));
  return `/jobs?${qs}`;
}
