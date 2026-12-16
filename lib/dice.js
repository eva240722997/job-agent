/**
 * Dice: parse the RSC payloads the extension fetches, then classify and score.
 *
 * Pure functions, no database, so they are unit-tested against fixtures.
 * How the endpoints work is in docs/DICE-API.md. In short:
 *   GET /jobs?…           + header `RSC: 1`  -> {"data":[…30 jobs],"meta":{…}} embedded
 *   GET /job-detail/<id>  + header `RSC: 1`  -> applicationDetail, initialData (recruiter),
 *                                               employmentDetail, skills, description (T chunk)
 * Every key and path Dice uses lives in this file, so a Dice change breaks here and nowhere else.
 */
import { normalize, compact, isExcludedCompany, skipsClearance, getConfig } from './config.js';

export const DICE_ORIGIN = 'https://www.dice.com';

/* ------------------------------------------------------------ RSC reading */

/** The balanced {...} or [...] starting at `start` (string-aware), or null. */
export function extractBalanced(t, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return t.slice(start, i + 1);
    }
  }
  return null;
}

/** Every JSON value that follows `"key":` in the text, parsed (strings, objects, arrays). */
export function valuesAfterKey(t, key) {
  const out = [];
  const needle = `"${key}":`;
  let i = -1;
  while ((i = t.indexOf(needle, i + 1)) >= 0) {
    const v = i + needle.length;
    const ch = t[v];
    try {
      if (ch === '{' || ch === '[') {
        const s = extractBalanced(t, v);
        if (s) out.push(JSON.parse(s));
      } else if (ch === '"') {
        let j = v + 1; // walk to the closing quote, skipping escaped characters
        for (; j < t.length; j++) { if (t[j] === '\\') { j++; continue; } if (t[j] === '"') break; }
        out.push(JSON.parse(t.slice(v, j + 1)));
      } else if (t.startsWith('null', v)) out.push(null);
      else if (t.startsWith('true', v)) out.push(true);
      else if (t.startsWith('false', v)) out.push(false);
      else {
        const m = /^-?\d+(\.\d+)?/.exec(t.slice(v, v + 30));
        if (m) out.push(Number(m[0]));
      }
    } catch { /* not JSON at this spot: skip */ }
  }
  return out;
}

/**
 * RSC "T" rows hold long text (the description HTML): `\n<id>:T<hexByteLength>,<text>`.
 * The length is in UTF-8 bytes, so slice the bytes, not the JS string.
 */
export function rscTextChunks(rsc) {
  // TextEncoder/TextDecoder rather than Buffer, so this also runs in a browser.
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const chunks = new Map();
  const bytes = enc.encode(rsc);
  const re = /(?:^|\n)([0-9a-f]+):T([0-9a-f]+),/g;
  let m;
  while ((m = re.exec(rsc))) {
    const id = m[1];
    const len = parseInt(m[2], 16);
    const startChar = m.index + m[0].length;
    const startByte = enc.encode(rsc.slice(0, startChar)).length;
    const text = dec.decode(bytes.subarray(startByte, startByte + len));
    chunks.set(id, text);
    re.lastIndex = startChar + text.length;
  }
  return chunks;
}

/* ----------------------------------------------------------------- search */

/** Parse a search page. Returns { jobs, meta } or null if the payload has no result list. */
export function parseSearch(rsc) {
  let best = null;
  const needle = '{"data":[';
  let i = -1;
  while ((i = rsc.indexOf(needle, i + 1)) >= 0) {
    const s = extractBalanced(rsc, i);
    if (!s) continue;
    try {
      const o = JSON.parse(s);
      if (o && o.meta && Array.isArray(o.data) && (!best || o.data.length > best.data.length)) best = o;
    } catch { /* not the result list */ }
  }
  if (!best) return null;
  const m = best.meta;
  return {
    jobs: best.data.filter((j) => j && j.guid).map(searchJob),
    meta: {
      currentPage: m.currentPage ?? 1,
      pageCount: m.pageCount ?? 1,
      pageSize: m.pageSize ?? best.data.length,
      totalResults: m.totalResults ?? best.data.length,
      searchId: m.searchId ?? null,
    },
  };
}

function searchJob(j) {
  const loc = j.jobLocation || {};
  return {
    guid: j.guid,
    title: j.title || '',
    company: j.companyName || '',
    companyProfileId: j.companyProfileId || null,
    summary: j.summary || '',
    postedAt: j.postedDate || null,
    modifiedAt: j.modifiedDate || null,
    location: loc.displayName || [loc.city, loc.region || loc.state].filter(Boolean).join(', ') || null,
    city: loc.city || null,
    region: loc.region || loc.state || null,
    workplaceTypes: Array.isArray(j.workplaceTypes) ? j.workplaceTypes : [],
    isRemote: j.isRemote === true || j.isRemote === 'true',
    employmentType: j.employmentType || null,
    employerType: j.employerType || null,
    salary: j.salary || null,
    easyApply: j.easyApply === true || j.easyApply === 'true',
    positionId: j.positionId || null,
    url: `${DICE_ORIGIN}/job-detail/${j.guid}`,
  };
}

/* ----------------------------------------------------------------- detail */

/** Parse a job-detail payload. Never throws; missing parts come back null/empty. */
export function parseDetail(rsc) {
  const app = valuesAfterKey(rsc, 'applicationDetail').find((v) => v && typeof v === 'object' && 'type' in v) || null;
  const rec = valuesAfterKey(rsc, 'initialData').find((v) => v && typeof v === 'object' && v.firstName !== undefined && v.id) || null;
  const emp = valuesAfterKey(rsc, 'employmentDetail').find((v) => v && typeof v === 'object') || null;
  const skills = valuesAfterKey(rsc, 'skills').find((v) => Array.isArray(v) && v.every((s) => typeof s === 'string')) || [];

  // Two __html props point at T chunks ("$9a", "$ab"): the schema.org JobPosting
  // JSON-LD (description + numeric baseSalary) and the description HTML itself.
  // Other T chunks (SVG paths, a session token) are never read.
  const chunks = rscTextChunks(rsc);
  const refs = valuesAfterKey(rsc, '__html').filter((v) => typeof v === 'string' && v.startsWith('$')).map((v) => v.slice(1));
  let html = '';
  let ld = null;
  for (const id of refs) {
    const c = chunks.get(id);
    if (!c) continue;
    if (/^\s*\{/.test(c)) {
      try { const o = JSON.parse(c); if (o && o['@type'] === 'JobPosting') ld = o; } catch { /* not JSON-LD */ }
      continue;
    }
    if (c.length > html.length) html = c;
  }
  if (!html && ld && ld.description) html = String(ld.description);
  const bs = ld && ld.baseSalary;
  const ldPay = bs && (bs.minValue != null || bs.maxValue != null || (bs.value && typeof bs.value === 'object'))
    ? (() => {
      const v = bs.value && typeof bs.value === 'object' ? bs.value : bs;
      const min = Number(v.minValue ?? v.value ?? v.maxValue), max = Number(v.maxValue ?? v.value ?? v.minValue);
      if (!Number.isFinite(max)) return null;
      const u = String(v.unitText || bs.unitText || '').toLowerCase();
      const unit = u.startsWith('hour') ? 'hour' : u.startsWith('year') ? 'year' : max < 500 ? 'hour' : max >= 10000 ? 'year' : null;
      return { min: Number.isFinite(min) ? min : max, max, unit };
    })()
    : null;

  const recruiter = rec ? {
    id: rec.id,
    firstName: rec.firstName || null,
    lastName: rec.lastName || null,
    fullName: rec.fullName || [rec.firstName, rec.lastName].filter(Boolean).join(' ') || null,
    title: rec.jobTitle || null,
    company: (rec.company && rec.company.name) || null,
  } : null;

  return {
    applyType: app ? (app.type === 'APPLY_TO_EMAIL' ? 'email' : app.type === 'APPLY_TO_URL' ? 'url' : String(app.type).toLowerCase()) : null,
    applyEmail: app && app.email ? String(app.email).trim().toLowerCase() : null,
    applyCc: app && app.ccEmail ? String(app.ccEmail).trim().toLowerCase() : null,
    applyUrl: app && app.url ? app.url : null,
    recruiter,
    contractTypes: (emp && emp.contract && Array.isArray(emp.contract.types)) ? emp.contract.types : [],
    contractTerm: (emp && emp.contract && emp.contract.term) || null,
    employmentDetail: emp,
    skills,
    pay: ldPay,
    employer: (ld && ld.hiringOrganization && typeof ld.hiringOrganization === 'object' && ld.hiringOrganization.name) || null,
    ldEmploymentType: (ld && ld.employmentType) || null,
    descriptionHtml: html,
    descriptionText: htmlText(html),
  };
}

/** Description HTML -> readable text with line breaks. */
export function htmlText(html) {
  return String(html || '')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ---------------------------------------------------------- classification */

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+?1[-. ]?)?\(?\b([2-9]\d{2})\)?[-. ]?([2-9]\d{2})[-. ]?(\d{4})\b/g;

/** person | ats (software inbox) | shared (jobs@, hr@ …) | null */
export function emailKind(email, cfg = getConfig()) {
  if (!email) return null;
  const [local, domain = ''] = String(email).toLowerCase().split('@');
  const d = cfg.dice || {};
  const ats = d.ats_email_domains || [];
  if (ats.some((x) => domain === x || domain.endsWith('.' + x))) return 'ats';
  if (/routing|resumeinbox|applicant|jobdiva|bullhorn/.test(domain)) return 'ats';
  const shared = d.shared_email_prefixes || [];
  const head = local.split(/[._+-]/)[0];
  if (shared.includes(local) || shared.includes(head)) return 'shared';
  return 'person';
}

/** Other emails in the description (not the apply address, not Dice, not no-reply). */
export function emailsInText(text, exclude = []) {
  const skip = new Set(exclude.filter(Boolean).map((e) => e.toLowerCase()));
  return [...new Set((String(text).match(EMAIL_RE) || []).map((e) => e.toLowerCase()))]
    .filter((e) => !skip.has(e) && !/@(dice\.com|example\.com)$|no-?reply|donotreply/.test(e));
}

/** First US phone number in the text, formatted (206) 555-0100, or null. */
export function phoneInText(text) {
  PHONE_RE.lastIndex = 0;
  const m = PHONE_RE.exec(String(text));
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : null;
}

/** "Client: Microsoft" / "End Client - T-Mobile" -> the client's name, or null. */
export function endClient(text) {
  const m = /\b(?:end[\s-]*client|direct client|client(?:\s+name)?)\s*[:\-–]\s*([A-Z][A-Za-z0-9&.' -]{1,40})/i.exec(String(text));
  if (!m) return null;
  const name = m[1].split(/\s{2,}|\s+(?:Location|Duration|Job|Title|Role|Position|Rate|Pay|Work|Type)\b/)[0].trim().replace(/[.,-]+$/, '');
  if (!name || /^(is|will|needs|requires|looking|seeking|the|our|a)\b/i.test(name)) return null;
  return name;
}

const AGENCY_TEXT = /\b(our client|end[\s-]*client|direct client|client\s*:|implementation partner|prime vendor|c2c|corp[\s-]*to[\s-]*corp|w2\s*\/\s*c2c|1099)\b/i;
const AGENCY_NAME = /\b(staffing|consult|consulting|consultants|solutions|technologies|infotech|info systems|it services|software services|talent|recruit|resourcing|workforce|tek\b|global services)/i;

/** True when the poster is a staffing agency / consultancy rather than the employer. */
export function isAgency({ company, employerType, text }) {
  if (employerType === 'Recruiter') return true;
  if (AGENCY_TEXT.test(String(text || ''))) return true;
  return AGENCY_NAME.test(String(company || ''));
}

/** "$70 - $80/hr", "USD 143,400.00 - 202,575.00 per year", "80 - 90", "DOE" -> {min,max,unit}. */
/**
 * The employer an apply link points at, for jobs Dice lists under its own name
 * (JobRight's Dice-syndicated jobs show "Dice" as the company): the Workday
 * tenant, the Greenhouse / Lever / Ashby board, Oracle's HCM, or the careers
 * site's domain ("metacareers.com" -> "Meta", "jobs.apple.com" -> "Apple").
 */
export function employerFromUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const seg = u.pathname.split('/').filter(Boolean);
  const cap = (x) => (x ? x.charAt(0).toUpperCase() + x.slice(1) : null);
  if (host.endsWith('myworkdayjobs.com')) return cap(host.split('.')[0]);
  if (/(^|\.)greenhouse\.io$|^jobs\.lever\.co$|^jobs\.ashbyhq\.com$/.test(host)) return cap(seg[0] && seg[0] !== 'embed' ? seg[0] : null);
  if (host.endsWith('oraclecloud.com') && /^eeho\./.test(host)) return 'Oracle';
  if (/appcast\.io$|dice\.com$|icims\.com$|smartrecruiters\.com$|jobvite\.com$|taleo\.net$|successfactors\.com$|indeed\.com$|linkedin\.com$/.test(host)) return null;
  const labels = host.split('.');
  if (labels.length < 2) return null;
  const sld = labels[labels.length - 2].replace(/careers?$|jobs$/, '').replace(/^careers?|^jobs/, '');
  return sld.length >= 2 ? cap(sld) : null;
}

/** True when the company field is only the job board's own name. */
export const isBoardName = (company) => /^(dice|jobright|indeed)$/.test(compact(company));

export function parsePay(salary) {
  const s = String(salary || '');
  const nums = [...s.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k)?\b/gi)]
    .map((m) => parseFloat(m[1].replace(/,/g, '')) * (m[2] ? 1000 : 1))
    .filter((n) => n >= 10);
  if (!nums.length) return { min: null, max: null, unit: null };
  const min = Math.min(...nums), max = Math.max(...nums);
  let unit = /hour|hr\b|hourly|\/h\b/i.test(s) ? 'hour' : /year|yr\b|annum|annual|salary/i.test(s) ? 'year' : null;
  if (!unit) unit = max < 500 ? 'hour' : max >= 10000 ? 'year' : null;
  return { min, max, unit };
}

/**
 * Can the job be done on W2?  yes | no (C2C/1099 only) | fulltime | unknown
 */
export function w2Status({ contractTypes = [], employmentType = '', text = '' }) {
  const et = String(employmentType).toLowerCase();
  const t = String(text).toLowerCase();
  if (contractTypes.includes('CONTRACT_W2')) return 'yes';
  if (/\b(no w-?2|not (?:on )?w-?2|c2c only|corp[\s-]*to[\s-]*corp only|1099 only)\b/.test(t)) return 'no';
  // Dice's aggregated listings (JobRight jobs that link to Dice) can carry a stray
  // CORP_TO_CORP tag on a plain full-time job: "Full-time" alone wins over the tag.
  if (contractTypes.length && !(/full/.test(et) && !/third party|contract|c2c|corp/.test(et))) return 'no';
  if (/\bw-?2\b/.test(t)) return 'yes';
  if (et.includes('full')) return 'fulltime';
  return 'unknown';
}

/* --------------------------------------------------------- filters + score */

const LOOSE_DOMAINS = ['cloud', 'devops', 'sre', 'platform', 'infrastructure', 'kubernetes', 'aws', 'azure', 'gcp', 'reliability', 'terraform', 'mlops'];

/**
 * The include phrase the title contains, or, failing that, "~<word>" when it
 * is an engineer title with a domain word anywhere ("AWS Migration Engineer",
 * "DEVOPS SYSTEM ENGINEER", "Security Engineer (DevOps)"). Loose matches score lower.
 */
export function titleMatch(title, cfg = getConfig(), company = null) {
  const t = normalize(title).replace(/\bsr\b/g, 'senior');
  if (cfg.titles.exclude.some((x) => t.includes(normalize(x)))) return null;
  const exact = cfg.titles.include.find((x) => t.includes(normalize(x)));
  if (exact) return exact;
  if (!/\bengineer\b/.test(t)) return null;
  const words = new Set(t.split(/[\s/]+/));
  const hit = (cfg.titles.loose_domains || LOOSE_DOMAINS).find((w) => words.has(normalize(w)));
  if (hit) return `~${hit}`;
  // titles.open_companies: any engineer title there counts (a past employer you would rejoin).
  const c = compact(company);
  const open = c && (cfg.titles.open_companies || []).find((x) => compact(x) && c.includes(compact(x)));
  return open ? `~${normalize(open)}` : null;
}

// Every state but Washington, so "Kent, OH", "Everett, MA", "Redmond, Oregon"
// or "Washington, DC" do not pass as a Seattle-area town of the same name.
const OTHER_STATES = {
  AL: 'alabama', AK: 'alaska', AZ: 'arizona', AR: 'arkansas', CA: 'california', CO: 'colorado', CT: 'connecticut',
  DE: 'delaware', FL: 'florida', GA: 'georgia', HI: 'hawaii', ID: 'idaho', IL: 'illinois', IN: 'indiana', IA: 'iowa',
  KS: 'kansas', KY: 'kentucky', LA: 'louisiana', ME: 'maine', MD: 'maryland', MA: 'massachusetts', MI: 'michigan',
  MN: 'minnesota', MS: 'mississippi', MO: 'missouri', MT: 'montana', NE: 'nebraska', NV: 'nevada', NH: 'new hampshire',
  NJ: 'new jersey', NM: 'new mexico', NY: 'new york', NC: 'north carolina', ND: 'north dakota', OH: 'ohio',
  OK: 'oklahoma', OR: 'oregon', PA: 'pennsylvania', RI: 'rhode island', SC: 'south carolina', SD: 'south dakota',
  TN: 'tennessee', TX: 'texas', UT: 'utah', VT: 'vermont', VA: 'virginia', WV: 'west virginia', WI: 'wisconsin',
  WY: 'wyoming', DC: 'district of columbia',
};

// Region names that carry no state: "San Francisco Bay Area", "Silicon Valley".
const REGION_STATE = { 'bay area': 'CA', 'silicon valley': 'CA', 'southern california': 'CA', 'northern california': 'CA', 'pacific northwest': 'WA' };

/** The US states a place names: "Kent, OH" -> {OH}; "Portland, Oregon, USA" -> {OR}; "Washington, DC" -> {DC}. */
function statesOf(place) {
  const out = new Set();
  for (const m of place.matchAll(/(?:^|,)\s*([A-Z]{2})(?=\s*(?:,|$|\d))/g)) if (m[1] === 'WA' || OTHER_STATES[m[1]]) out.add(m[1]);
  const n = ` ${normalize(place)} `;
  for (const [code, name] of Object.entries(OTHER_STATES)) if (n.includes(` ${name} `)) out.add(code);
  if (n.includes(' washington ') && !out.has('DC')) out.add('WA');
  for (const [region, code] of Object.entries(REGION_STATE)) if (n.includes(` ${region} `)) out.add(code);
  return out;
}

/**
 * How a job's place fits: 'remote', 'local' (a Seattle-area town, whole words,
 * not in another state), 'move' (in one of locations.relocation_states, e.g.
 * the West Coast), or null. A job with several places takes the best one.
 */
export function placeFit(j, cfg = getConfig()) {
  if (j.isRemote || (j.workplaceTypes || []).some((w) => /remote/i.test(w))) return 'remote';
  const places = [...String(j.location || '').split(/\s*[|;]\s*/), j.city || ''].filter(Boolean);
  const metros = cfg.locations.metros.map((m) => ` ${normalize(m)} `);
  const move = new Set((cfg.locations.relocation_states || []).map((s) => String(s).toUpperCase()));
  let fit = null;
  for (const p of places) {
    const st = statesOf(p);
    if ([...st].every((s) => s === 'WA') && metros.some((m) => ` ${normalize(p)} `.includes(m))) return 'local';
    if ([...st].some((s) => move.has(s))) fit = 'move';
  }
  return fit;
}

export const locationOk = (j, cfg = getConfig()) => placeFit(j, cfg) !== null;

/** The place a job would need a move to ("San Jose, CA"), or null when it is remote or local. */
export function moveTo(j, cfg = getConfig()) {
  if (placeFit(j, cfg) !== 'move') return null;
  const move = new Set((cfg.locations.relocation_states || []).map((s) => String(s).toUpperCase()));
  const p = String(j.location || '').split(/\s*[|;]\s*/).find((x) => [...statesOf(x)].some((s) => move.has(s))) || j.location;
  return String(p).replace(/,?\s*(USA|United States)$/i, '').replace(/\s+\d{5}(-\d{4})?$/, '').trim() || null;
}

function payBelowFloor(pay, cfg) {
  if (pay.max == null) return false;
  if (pay.unit === 'hour') return pay.max < cfg.pay.hourly_floor;
  if (pay.unit === 'year') return pay.max < cfg.pay.salary_floor;
  return false;
}

/** Cheap checks on the search card. Returns the reasons to skip ([] = fetch the detail). */
export function prefilter(j, cfg = getConfig()) {
  const why = [];
  if (!titleMatch(j.title, cfg, j.company)) why.push('title');
  if (isExcludedCompany(j.company, cfg)) why.push('excluded_company');
  if (!locationOk(j, cfg)) why.push('location');
  if (payBelowFloor(parsePay(j.salary), cfg)) why.push('pay_below_floor');
  return why;
}

/** Checks that need the description. Returns the reasons to skip. */
export function postfilter(j, d, cfg = getConfig()) {
  const why = [];
  const text = normalize(d.descriptionText);
  // A clearance requirement skips the job only while exclude.skip_clearance is on
  // (you can turn it off when you hold, or held, a clearance).
  const hit = skipsClearance(cfg) && cfg.exclude.clearance_keywords.find((k) => text.includes(normalize(k)));
  if (hit) why.push(`clearance:${hit}`);
  const w2 = w2Status({ contractTypes: d.contractTypes, employmentType: j.employmentType, text: d.descriptionText });
  if (w2 === 'no') why.push('no_w2');
  const client = endClient(d.descriptionText);
  if (client && isExcludedCompany(client, cfg)) why.push('excluded_client');
  if (j.pay && payBelowFloor(j.pay, cfg)) why.push('pay_below_floor');
  return why;
}

/** True when the text (or the board's own tag) asks for a security clearance. */
export function needsClearance(text, cfg = getConfig(), tagged = false) {
  if (tagged) return true;
  const t = normalize(text);
  return (cfg.exclude.clearance_keywords || []).some((k) => t.includes(normalize(k)));
}

/**
 * shortlisted or scored. A clearance job you chose not to skip
 * (exclude.skip_clearance off) needs exclude.clearance_min_score (default 70)
 * on either the fit score or the board's own match score.
 */
export function shortlistStatus(score, { clearance = false, boardScore = null } = {}, cfg = getConfig()) {
  const min = cfg.shortlist?.min_fit_score ?? 60;
  if (clearance) {
    const need = Math.max(min, cfg.exclude?.clearance_min_score ?? 70);
    return score >= need || (boardScore != null && boardScore >= need && score >= min) ? 'shortlisted' : 'scored';
  }
  return score >= min ? 'shortlisted' : 'scored';
}

/** Skills from targeting.json that the job mentions. */
export function matchedSkills(j, d, cfg = getConfig()) {
  const hay = ` ${normalize(`${j.title} ${(d.skills || []).join(' ')} ${d.descriptionText}`)} `;
  return (cfg.skills || []).filter((s) => hay.includes(` ${normalize(s)}`));
}

/**
 * Fit 0–100: title 30, skills 30, pay 15, employment 10, boosts 15.
 * Returns { score, why: [..], skills: [..] }.
 */
export function scoreJob(j, d, cfg = getConfig()) {
  const why = [];
  const t = titleMatch(j.title, cfg, j.company);
  const broad = ['systems engineer', 'infrastructure engineer', 'production engineer'];
  const title = !t ? 0 : t.startsWith('~') ? 15 : broad.includes(t) ? 20 : 30;
  if (t) why.push(t.startsWith('~') ? `title has "${t.slice(1)}"` : `title "${t}"`);

  const skills = matchedSkills(j, d, cfg);
  const sk = Math.min(30, skills.length * 5);
  if (skills.length) why.push(`${skills.length} skills match`);

  const pay = j.pay || parsePay(j.salary);
  let p = 7;
  if (pay.max != null && pay.unit) {
    const target = pay.unit === 'hour' ? (cfg.pay.hourly_target ?? 80) : cfg.pay.salary_target;
    const floor = pay.unit === 'hour' ? cfg.pay.hourly_floor : cfg.pay.salary_floor;
    p = pay.max >= target ? 15 : pay.max >= floor ? 10 : 0;
    why.push(`pay ${pay.min === pay.max ? pay.max : `${pay.min}–${pay.max}`}/${pay.unit}`);
  }

  const w2 = w2Status({ contractTypes: d.contractTypes, employmentType: j.employmentType, text: d.descriptionText });
  const emp = w2 === 'yes' || w2 === 'fulltime' ? 10 : w2 === 'unknown' ? 5 : 0;

  const hay = normalize(`${j.title} ${d.descriptionText}`);
  const boosts = (cfg.boost.keywords || []).filter((k) => new RegExp(`\\b${normalize(k)}\\b`).test(hay));
  const b = Math.min(15, boosts.length * 5);
  if (boosts.length) why.push(`boost: ${boosts.slice(0, 3).join(', ')}`);

  return { score: Math.round(title + sk + p + emp + b), why, skills, w2, boosts };
}

/* ------------------------------------------------------------- clustering */

/** 5-word shingles of the description, for spotting one role posted by many agencies. */
export function shingles(text, k = 5) {
  const w = normalize(text).split(' ').filter(Boolean);
  const out = new Set();
  for (let i = 0; i + k <= w.length; i++) out.add(w.slice(i, i + k).join(' '));
  return out;
}

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Same role? Same core title and either near-identical descriptions or the same named client. */
export function sameRole(a, b) {
  const core = (t) => compact(normalize(t).replace(/\b(senior|sr|junior|jr|lead|staff|principal|i{1,3}|iv|remote|hybrid|onsite|contract|w2|c2c)\b/g, ''));
  if (core(a.title) !== core(b.title)) return false;
  if (a.endClient && b.endClient && compact(a.endClient) === compact(b.endClient)) return true;
  return jaccard(a.shingles, b.shingles) >= 0.6;
}

/** The search URL path for a saved search and page. */
export function searchPath(s, cfg = getConfig(), page = 1) {
  const d = cfg.dice || {};
  const p = new URLSearchParams({ q: s.query, location: s.location || '' });
  p.set('radius', String(s.radius || d.radius || 30));
  p.set('filters.postedDate', s.posted || d.posted || 'ONE');
  for (const [k, v] of Object.entries(s.params || {})) p.set(k, v);
  if (page > 1) p.set('page', String(page));
  return `/jobs?${p.toString()}`;
}

/* ---------------------------------------------------------- apply links */

// Employer application systems seen behind Dice's "Apply" button. quick = a
// form with a résumé upload, no account; account = sign-up first (Workday & co).
const ATS_SITES = [
  [/greenhouse\.io|gh_jid=/i, 'Greenhouse', 'quick'],
  [/lever\.co/i, 'Lever', 'quick'],
  [/ashbyhq\.com/i, 'Ashby', 'quick'],
  [/smartrecruiters\.com/i, 'SmartRecruiters', 'quick'],
  [/bamboohr\.com/i, 'BambooHR', 'quick'],
  [/jobvite\.com/i, 'Jobvite', 'quick'],
  [/workable\.com/i, 'Workable', 'quick'],
  [/ceipal\.com/i, 'Ceipal', 'quick'],
  [/loxo\.co/i, 'Loxo', 'quick'],
  [/jazzhr|applytojob\.com/i, 'JazzHR', 'quick'],
  [/myworkdayjobs\.com|workday\.com/i, 'Workday', 'account'],
  [/icims\.com/i, 'iCIMS', 'account'],
  [/taleo\.net/i, 'Taleo', 'account'],
  [/ultipro\.com|ukg\.(com|net)/i, 'UKG', 'account'],
  [/successfactors|sapsf\./i, 'SuccessFactors', 'account'],
  [/oraclecloud\.com/i, 'Oracle HCM', 'account'],
  [/brassring\.com/i, 'BrassRing', 'account'],
  [/adp\.com/i, 'ADP', 'account'],
  [/dayforcehcm\.com/i, 'Dayforce', 'account'],
  [/paylocity\.com/i, 'Paylocity', 'account'],
];

/** { name, effort, host } for an apply URL; effort is quick | account | unknown. */
export function applySite(url) {
  if (!url) return null;
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
  for (const [re, name, effort] of ATS_SITES) if (re.test(url)) return { name, effort, host };
  return { name: host, effort: 'unknown', host };
}

export const easyApplyUrl = (guid) => `${DICE_ORIGIN}/job-applications/${guid}/wizard`;
