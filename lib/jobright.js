/*
 * JobRight recommended-jobs adapter: the pure part (no database).
 *
 * The extension reads GET /swan/recommend/list/jobs in your signed-in
 * jobright.ai tab, exactly as the Recommended page does:
 *   ?refresh=true&sortCondition=0&position=0&count=20&syncRerank=false   (fresh snapshot)
 *   ?refresh=false&sortCondition=0&position=20&count=20&syncRerank=false (next pages)
 * and hands each page's result.jobList to the server, trimmed to the keys
 * parseItem reads (extension/harvester.js KEEP). See docs/JOBRIGHT-API.md §5.
 *
 * The list already carries what the Dice detail page gives us: the employer's
 * own apply link (applyLink), pay, work model, posted time, responsibilities,
 * qualifications and core skills. It has no recruiter and no email.
 */
import * as dice from './dice.js';

export const JR_ORIGIN = 'https://jobright.ai';
export const jobrightUrl = (id) => `${JR_ORIGIN}/jobs/info/${id}`;

const DICE_LINK = /^https?:\/\/(?:www\.)?dice\.com\/job-detail\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

/** The Dice guid when JobRight's apply link is a Dice post, else null. */
export function diceGuidOf(url) {
  const m = DICE_LINK.exec(String(url || ''));
  return m ? m[1].toLowerCase() : null;
}

/** "2026-12-14 17:42:22" is UTC ("2 hours ago" at 19:58Z). */
export function publishIso(s) {
  if (!s) return null;
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${String(s).trim().replace(' ', 'T')}Z`);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** Every string inside a nested value, in order. */
function strings(v, out = []) {
  if (v == null) return out;
  if (typeof v === 'string') { if (v.trim()) out.push(v.trim()); return out; }
  if (Array.isArray(v)) { for (const x of v) strings(x, out); return out; }
  if (typeof v === 'object') { for (const x of Object.values(v)) strings(x, out); }
  return out;
}

/** One jobList item -> the fields the store needs. Returns null when it has no id. */
export function parseItem(it) {
  const jr = (it && it.jobResult) || {};
  const co = (it && it.companyResult) || {};
  if (!jr.jobId) return null;
  const applyUrl = jr.applyLink || jr.originalUrl || null;
  const locs = [jr.jobLocation, ...(Array.isArray(jr.jobLocations) ? jr.jobLocations : [])].filter(Boolean);
  const models = new Set([jr.workModel, ...((jr.jobLocationWorkModels || []).flatMap((x) => x.workModel || []))].filter(Boolean));
  const remote = !!jr.isRemote || models.has('Remote');
  const pay = dice.parsePay(jr.salaryDesc);
  // minSalary/maxSalary are annualized ("$55/hr" comes as 114400): use them only
  // when the text gave no hourly rate, so an hourly job keeps its hourly numbers.
  if (pay.unit !== 'hour') {
    if (Number.isFinite(jr.minSalary) && jr.minSalary > 0) pay.min = jr.minSalary;
    if (Number.isFinite(jr.maxSalary) && jr.maxSalary > 0) pay.max = jr.maxSalary;
  }
  if (pay.max != null && !pay.unit) pay.unit = pay.max >= 10000 ? 'year' : 'hour';
  const skills = (jr.jdCoreSkills || []).map((s) => s && s.skill).filter(Boolean);
  const text = [
    jr.jobSummary, jr.jdResponsibilitySummary,
    ...strings(jr.coreResponsibilities), ...strings(jr.qualifications), ...strings(jr.detailQualifications),
    ...strings(jr.skillSummaries),
  ].filter(Boolean);
  return {
    jobId: String(jr.jobId),
    title: String(jr.jobTitle || '').trim(),
    company: co.companyName || null,
    companyId: co.companyId || null,
    location: jr.jobLocation || (remote ? 'Remote' : null),
    locations: locs,
    isRemote: remote,
    workModel: [...models].join(', ') || null,
    employment: jr.employmentType || null,
    seniority: jr.jobSeniority || null,
    salary: jr.salaryDesc || null,
    pay,
    postedAt: publishIso(jr.publishTime),
    applyUrl,
    diceGuid: diceGuidOf(applyUrl),
    summary: jr.jdResponsibilitySummary || jr.jobSummary || null,
    descriptionText: [...new Set(text)].join('\n'),
    skills,
    clearance: jr.isClearanceRequired === true,
    citizenOnly: jr.isCitizenOnly === true,
    deleted: jr.isDeleted === true,
    applicants: Number.isFinite(jr.applicantsCount) ? jr.applicantsCount : null,
    repost: jr.repost === true,
    jobrightScore: typeof it.displayScore === 'number' ? Math.round(it.displayScore) : null,
    url: jobrightUrl(jr.jobId),
  };
}
