/**
 * Dice <-> database. The extension fetches Dice pages (RSC payloads) in your
 * signed-in tab and posts them here; everything else happens server-side:
 * parse, filter, enrich, classify, score, cluster, and serve the panel + sheet.
 */
import { db, nowIso, logEvent } from './db.js';
import { refreshConfig, dedupeKey, skipsClearance } from './config.js';
import { outreachKey } from './migrations.js';
import * as dice from './dice.js';
import { LEAD, rejudge } from './leads.js';

const SITE = 'dice';
export const diceJobId = (guid) => `dice:${guid}`;

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

const json = (v) => (v == null ? null : JSON.stringify(v));
const parse = (s, dflt = null) => { try { return s == null ? dflt : JSON.parse(s); } catch { return dflt; } };

/** Midnight today in local time, as an ISO string comparable with stored timestamps. */
export function dayStartIso(d = new Date()) {
  const x = new Date(d); x.setHours(0, 0, 0, 0); return x.toISOString();
}
const dayKey = (d = new Date()) => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };

export function bump(kind, n = 1) {
  db.prepare(`INSERT INTO daily_counters (day, kind, n) VALUES (?,?,?)
              ON CONFLICT(day, kind) DO UPDATE SET n = n + excluded.n`).run(dayKey(), kind, n);
}

/* --------------------------------------------------------------- searches */

/**
 * The searches in targeting.json: dice.searches (Seattle area), each followed
 * by the same query in every dice.extra_locations entry ("Cloud Engineer · CA"
 * on "California, USA", Dice's statewide search), with its own posted window
 * and page cap.
 */
export function configSearches(cfg = refreshConfig()) {
  const d = cfg.dice || {};
  const out = [];
  for (const s of (d.searches || []).filter((x) => x && x.query)) {
    out.push({ name: s.name || s.query, query: s.query, location: s.location || '', params: s.params || null, maxPages: s.max_pages ?? null });
    for (const x of (d.extra_locations || []).filter((e) => e && e.location && e.enabled !== false)) {
      const params = { ...(s.params || {}), ...(x.posted ? { 'filters.postedDate': x.posted } : {}), ...(x.params || {}) };
      out.push({ name: `${s.name || s.query} · ${x.name || x.location}`, query: s.query, location: x.location, params: Object.keys(params).length ? params : null, maxPages: x.max_pages ?? null });
    }
  }
  return out;
}

/** Copy the searches from targeting.json into the table (new ones enabled; existing keep their switch). */
export function syncSearches(cfg = refreshConfig()) {
  const up = db.prepare(`
INSERT INTO searches (site, name, query, location, params, enabled, created_at) VALUES (?,?,?,?,?,1,?)
ON CONFLICT(site, query, location) DO UPDATE SET name = excluded.name, params = excluded.params`);
  for (const s of configSearches(cfg)) up.run(SITE, s.name, s.query, s.location, json(s.params), nowIso());
}

let refilteredFor = null;

/**
 * Re-run the cheap card filters on Dice jobs whose detail was never read, so a
 * change to targeting.json (titles, pay floor, locations) also applies to jobs
 * already seen. Your own skips ("manual") stay skipped. Runs once per config load.
 */
export function refilter(cfg = refreshConfig()) {
  if (refilteredFor === cfg) return { checked: 0, reopened: 0, closed: 0 };
  refilteredFor = cfg;
  const rows = db.prepare(`
SELECT job_id, title, company, location, work_model, salary, status, fit_flags FROM jobs
 WHERE source = ? AND detail_at IS NULL AND status IN ('skipped', 'discovered')`).all(SITE);
  const upd = db.prepare(`UPDATE jobs SET status = ?, status_at = ?, fit_flags = ? WHERE job_id = ?`);
  let reopened = 0, closed = 0;
  const ts = nowIso();
  tx(() => {
    for (const r of rows) {
      const flags = parse(r.fit_flags, []) || [];
      if (flags.includes('manual')) continue;
      const why = dice.prefilter({
        title: r.title, company: r.company, location: r.location, salary: r.salary,
        workplaceTypes: (r.work_model || '').split(', ').filter(Boolean), isRemote: /remote/i.test(r.work_model || ''),
      }, cfg);
      const status = why.length ? 'skipped' : 'discovered';
      const next = why.length ? json(why) : null;
      if (status === r.status && next === (r.fit_flags || null)) continue;
      upd.run(status, ts, next, r.job_id);
      if (status === 'discovered') reopened++; else closed++;
    }
  });
  return { checked: rows.length, reopened, closed };
}

export function listSearches() {
  const cfg = refreshConfig();
  syncSearches(cfg);
  refilter(cfg);
  rejudge(cfg);
  const caps = new Map(configSearches(cfg).map((c) => [`${c.query}\n${c.location}`, c.maxPages]));
  return db.prepare(`SELECT * FROM searches WHERE site = ? ORDER BY id`).all(SITE).map((s) => {
    const params = parse(s.params, {}) || {};
    return {
      id: s.id, name: s.name, query: s.query, location: s.location, enabled: !!s.enabled,
      lastRunAt: s.last_run_at, path: dice.searchPath({ query: s.query, location: s.location, params }, cfg),
      maxPages: caps.get(`${s.query}\n${s.location}`) ?? null,
    };
  });
}

export function setSearchEnabled(id, enabled) {
  return db.prepare(`UPDATE searches SET enabled = ? WHERE id = ? AND site = ?`).run(enabled ? 1 : 0, id, SITE).changes;
}

/** Poll settings for the extension (from targeting.json → dice). */
export function pollSettings(cfg = refreshConfig()) {
  const d = cfg.dice || {};
  return {
    pollMinutes: d.poll_minutes ?? 20,
    jitterMinutes: d.jitter_minutes ?? 5,
    activeHours: d.active_hours ?? [7, 21],
    detailDelayMs: d.detail_delay_ms ?? [2000, 5000],
    maxDetailsPerTick: d.max_details_per_tick ?? 40,
    maxPages: d.max_pages ?? 3,
  };
}

/* ------------------------------------------------------------ search page */

const findJob = db.prepare(`SELECT job_id, status FROM jobs WHERE job_id = ?`);
const touchJob = db.prepare(`UPDATE jobs SET last_seen = ?, salary = COALESCE(?, salary) WHERE job_id = ?`);
const touchSource = db.prepare(`UPDATE job_sources SET last_seen = ? WHERE source = ? AND external_id = ?`);
const insertJob = db.prepare(`
INSERT INTO jobs (job_id, title, company, company_id, location, work_model, employment, salary, summary,
                  posted_at, original_url, source_list, first_seen, last_seen, status, status_at, fit_flags,
                  dedupe_key, source, employer_type, pay_min, pay_max, pay_unit, easy_apply, search_name)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const insertSource = db.prepare(`
INSERT OR IGNORE INTO job_sources (source, external_id, job_id, url, list, source_score, first_seen, last_seen)
VALUES (?,?,?,?,?,NULL,?,?)`);

function workModel(j) {
  const w = [...new Set(j.workplaceTypes || [])];
  if (!w.length && j.isRemote) w.push('Remote');
  return w.join(', ') || null;
}

/**
 * Store one search page. New jobs get the cheap filters; the ones that pass
 * wait for their detail (status 'discovered'), the rest are 'skipped' with the reasons.
 */
export function ingestSearch({ searchId, rsc }) {
  const cfg = refreshConfig();
  const parsed = dice.parseSearch(String(rsc || ''));
  if (!parsed) return { ok: false, error: 'No result list in the Dice payload (format changed, or not a search page).' };
  const s = db.prepare(`SELECT * FROM searches WHERE id = ?`).get(searchId) || { name: 'manual' };
  let fresh = 0, passed = 0;
  const ts = nowIso();
  tx(() => {
    for (const j of parsed.jobs) {
      const id = diceJobId(j.guid);
      if (findJob.get(id)) {
        touchJob.run(ts, j.salary, id);
        touchSource.run(ts, SITE, j.guid);
        continue;
      }
      const why = dice.prefilter(j, cfg);
      const pay = dice.parsePay(j.salary);
      insertJob.run(
        id, j.title, j.company, j.companyProfileId, j.location, workModel(j), j.employmentType, j.salary,
        j.summary, j.postedAt, j.url, `dice:${s.name}`, ts, ts,
        why.length ? 'skipped' : 'discovered', ts, why.length ? json(why) : null,
        dedupeKey(j.company, j.title), SITE, j.employerType, pay.min, pay.max, pay.unit,
        j.easyApply ? 1 : 0, s.name,
      );
      insertSource.run(SITE, j.guid, id, j.url, s.name, ts, ts);
      fresh++;
      if (!why.length) passed++;
    }
    if (s.id) db.prepare(`UPDATE searches SET last_run_at = ? WHERE id = ?`).run(ts, s.id);
  });
  if (fresh) bump('dice_jobs_new', fresh);
  return {
    ok: true, found: parsed.jobs.length, new: fresh, passed,
    page: parsed.meta.currentPage, pageCount: parsed.meta.pageCount, totalResults: parsed.meta.totalResults,
  };
}

/**
 * A Dice post found on another site (JobRight links many). It gets the same
 * cheap filters as a search card; if it passes, the next Dice tick reads its
 * detail page (recruiter, apply-to email). p is lib/jobright.js parseItem output.
 */
export function addLead(p, { via = 'JobRight', cfg = refreshConfig() } = {}) {
  const id = diceJobId(p.diceGuid);
  const ts = nowIso();
  if (findJob.get(id)) {
    touchJob.run(ts, null, id);
    return { jobId: id, isNew: false, passed: null };
  }
  const workplaceTypes = String(p.workModel || '').split(', ').filter(Boolean);
  const j = { title: p.title, company: p.company, location: (p.locations || []).join(' | ') || p.location, isRemote: p.isRemote, workplaceTypes, salary: p.salary };
  const why = dice.prefilter(j, cfg);
  if (p.clearance && skipsClearance(cfg)) why.push('clearance:flag');
  const pay = p.pay || dice.parsePay(p.salary);
  const url = `${dice.DICE_ORIGIN}/job-detail/${p.diceGuid}`;
  tx(() => {
    insertJob.run(
      id, p.title, p.company, null, p.location, p.workModel, p.employment, p.salary, p.summary, p.postedAt, url,
      `dice:${via}`, ts, ts, why.length ? 'skipped' : 'discovered', ts, why.length ? json(why) : null,
      dedupeKey(p.company, p.title), SITE, null, pay.min, pay.max, pay.unit, null, via,
    );
    insertSource.run(SITE, p.diceGuid, id, url, via, ts, ts);
  });
  bump('dice_jobs_new');
  return { jobId: id, isNew: true, passed: !why.length };
}

/** Jobs that passed the cheap filters and still need their detail page, newest first. */
export function pendingDetails(limit = 40) {
  return db.prepare(`
SELECT job_id FROM jobs
 WHERE source = ? AND status = 'discovered' AND detail_at IS NULL
 ORDER BY first_seen DESC LIMIT ?`).all(SITE, limit).map((r) => r.job_id.slice(SITE.length + 1));
}

/* ------------------------------------------------------------ detail page */

const upsertRecruiter = db.prepare(`
INSERT INTO contacts (dice_profile_id, full_name, first_name, job_title, company, email, email_status,
                      email_kind, email_source, phone, first_seen, last_seen, role_tag)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'recruiter')
ON CONFLICT(dice_profile_id) DO UPDATE SET
  full_name = COALESCE(excluded.full_name, contacts.full_name),
  first_name = COALESCE(excluded.first_name, contacts.first_name),
  job_title = COALESCE(excluded.job_title, contacts.job_title),
  company = COALESCE(excluded.company, contacts.company),
  email = COALESCE(excluded.email, contacts.email),
  email_status = CASE WHEN excluded.email IS NOT NULL THEN 'found' ELSE contacts.email_status END,
  email_kind = COALESCE(excluded.email_kind, contacts.email_kind),
  email_source = COALESCE(excluded.email_source, contacts.email_source),
  phone = COALESCE(excluded.phone, contacts.phone),
  last_seen = excluded.last_seen`);

/** The person (or inbox) behind a job: the Dice recruiter, else the apply-to address. */
function contactFor(d, j, kind, phone, ts) {
  const personEmail = kind === 'person' ? d.applyEmail : null;
  if (d.recruiter && d.recruiter.id) {
    upsertRecruiter.run(
      d.recruiter.id, d.recruiter.fullName, d.recruiter.firstName, d.recruiter.title,
      d.recruiter.company || j.company, personEmail, personEmail ? 'found' : 'unknown',
      personEmail ? kind : null, personEmail ? 'dice_apply' : null, phone, ts, ts,
    );
    return db.prepare(`SELECT id FROM contacts WHERE dice_profile_id = ?`).get(d.recruiter.id).id;
  }
  if (!d.applyEmail) return null;
  const hit = db.prepare(`SELECT id FROM contacts WHERE email = ? ORDER BY id LIMIT 1`).get(d.applyEmail);
  if (hit) {
    if (phone) db.prepare(`UPDATE contacts SET phone = COALESCE(phone, ?), last_seen = ? WHERE id = ?`).run(phone, ts, hit.id);
    return hit.id;
  }
  const r = db.prepare(`
INSERT INTO contacts (full_name, company, email, email_status, email_kind, email_source, phone,
                      first_seen, last_seen, role_tag)
VALUES (NULL, ?, ?, 'found', ?, 'dice_apply', ?, ?, ?, ?)`)
    .run(j.company, d.applyEmail, kind, phone, ts, ts, kind === 'person' ? 'recruiter' : 'inbox');
  return Number(r.lastInsertRowid);
}

/** Find an earlier posting of the same role (same client, many agencies) in the last 14 days. */
function clusterFor(id, j, endClientName, text) {
  const since = new Date(Date.now() - 14 * 864e5).toISOString();
  const me = { title: j.title, endClient: endClientName, shingles: dice.shingles(text) };
  const rows = db.prepare(`
SELECT job_id, title, end_client, description, cluster_id FROM jobs
 WHERE source = ? AND job_id != ? AND detail_at IS NOT NULL AND first_seen >= ?
 ORDER BY first_seen ASC`).all(SITE, id, since);
  for (const r of rows) {
    if (dice.sameRole(me, { title: r.title, endClient: r.end_client, shingles: dice.shingles(r.description || '') })) {
      const cid = r.cluster_id || r.job_id;
      if (!r.cluster_id) db.prepare(`UPDATE jobs SET cluster_id = ? WHERE job_id = ?`).run(cid, r.job_id);
      return cid;
    }
  }
  return null;
}

const updateDetail = db.prepare(`
UPDATE jobs SET
  end_client = ?, agency = ?, w2 = ?, contract_types = ?, contract_term = ?,
  apply_type = ?, apply_email = ?, apply_email_kind = ?, apply_url = ?, other_emails = ?, poster_phone = ?,
  skills = ?, matched_skills = ?, description = ?, fit_score = ?, fit_why = ?, fit_flags = ?,
  status = ?, status_at = ?, detail_at = ?, cluster_id = COALESCE(?, cluster_id),
  pay_min = COALESCE(pay_min, ?), pay_max = COALESCE(pay_max, ?), pay_unit = COALESCE(pay_unit, ?),
  easy_apply = COALESCE(easy_apply, ?)
WHERE job_id = ?`);

/** Store one job-detail payload: enrich, classify, filter, score, cluster, link the recruiter. */
export function ingestDetail({ guid, rsc }) {
  const cfg = refreshConfig();
  const id = diceJobId(guid);
  const row = db.prepare(`SELECT * FROM jobs WHERE job_id = ?`).get(id);
  if (!row) return { ok: false, error: `unknown job ${id}` };
  const ts = nowIso();
  const d = dice.parseDetail(String(rsc || ''));

  if (!d.applyType && !d.descriptionText && !d.recruiter) {
    db.prepare(`UPDATE jobs SET detail_at = ?, fit_flags = ? WHERE job_id = ?`).run(ts, json(['detail_unparsed']), id);
    return { ok: false, error: 'Job detail not recognized (Dice format changed?)' };
  }

  // Jobs Dice lists under its own name (JobRight's Dice-syndicated ones): take the
  // employer from the JSON-LD or the apply link, so filters and dedupe see the real company.
  if (dice.isBoardName(row.company)) {
    const real = (d.employer && !dice.isBoardName(d.employer) && d.employer) || dice.employerFromUrl(d.applyUrl);
    if (real) {
      db.prepare(`UPDATE jobs SET company = ?, dedupe_key = ? WHERE job_id = ?`).run(real, dedupeKey(real, row.title), id);
      row.company = real;
    }
  }

  // Pay: the search card's text when it had numbers, else the detail's JSON-LD baseSalary.
  const pay = row.pay_max != null ? { min: row.pay_min, max: row.pay_max, unit: row.pay_unit } : (d.pay || null);
  const j = {
    title: row.title, company: row.company, employmentType: row.employment, salary: row.salary, pay,
    location: row.location, workplaceTypes: (row.work_model || '').split(', ').filter(Boolean),
    isRemote: /remote/i.test(row.work_model || ''),
  };
  const text = d.descriptionText;
  const client = dice.endClient(text);
  const agency = dice.isAgency({ company: row.company, employerType: row.employer_type, text }) ? 1 : 0;
  const kind = dice.emailKind(d.applyEmail, cfg);
  const others = dice.emailsInText(text, [d.applyEmail]);
  if (d.applyCc && !others.includes(d.applyCc)) others.unshift(d.applyCc);
  const phone = dice.phoneInText(text);
  const why = dice.postfilter(j, d, cfg);
  const sc = dice.scoreJob(j, d, cfg);
  const status = why.length ? 'skipped' : dice.shortlistStatus(sc.score, { clearance: dice.needsClearance(text, cfg) }, cfg);

  let contactId = null, cluster = null;
  tx(() => {
    cluster = clusterFor(id, j, client, text);
    updateDetail.run(
      client, agency, sc.w2, json(d.contractTypes), d.contractTerm,
      d.applyType, d.applyEmail, kind, d.applyUrl, others.length ? json(others) : null, phone,
      json(d.skills), json(sc.skills), text.slice(0, 20000), sc.score, json(sc.why), why.length ? json(why) : null,
      status, ts, ts, cluster,
      pay ? pay.min : null, pay ? pay.max : null, pay ? pay.unit : null,
      d.applyType === 'APPLY_TO_EMAIL' ? 1 : 0, id,
    );
    contactId = contactFor(d, row, kind, phone, ts);
    if (contactId) {
      db.prepare(`INSERT OR IGNORE INTO job_contacts (job_id, contact_id, bucket, source) VALUES (?, ?, 'poster', ?)`)
        .run(id, contactId, SITE);
    }
  });
  bump('dice_details');
  if (status === 'shortlisted') bump('dice_matched');
  return { ok: true, jobId: id, status, score: sc.score, applyType: d.applyType, emailKind: kind, cluster };
}

/* ------------------------------------------------------------ poll runs */

export function recordPollRun(r) {
  const out = db.prepare(`
INSERT INTO poll_runs (site, trigger, started_at, finished_at, searches, pages, found, new_jobs, details, matched, error)
VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    r.site || SITE, r.trigger ?? null, r.startedAt ?? nowIso(), r.finishedAt ?? nowIso(), r.searches ?? null,
    r.pages ?? null, r.found ?? null, r.newJobs ?? null, r.details ?? null, r.matched ?? null, r.error ?? null);
  if (r.error) logEvent(`${r.site || SITE}_poll_error`, { detail: { error: r.error, trigger: r.trigger } });
  return Number(out.lastInsertRowid);
}

export function pollRuns(limit = 50, site = SITE) {
  return db.prepare(`SELECT * FROM poll_runs WHERE site = ? ORDER BY id DESC LIMIT ?`).all(site, limit);
}

/* ------------------------------------------------- panel cards + sheet rows */


const ROW_SQL = `
SELECT j.*, c.id AS contact_id, c.full_name AS rec_name, c.first_name AS rec_first, c.job_title AS rec_title,
       c.company AS rec_company, c.phone AS rec_phone, c.dice_profile_id AS rec_dice_id,
       c.email AS rec_email, c.email_source AS rec_email_source, c.email_status AS rec_email_status,
       (SELECT COUNT(*) FROM jobs k WHERE j.cluster_id IS NOT NULL AND k.cluster_id = j.cluster_id) AS cluster_size,
       o.id AS out_id, o.status AS out_status, o.sent_at AS out_sent_at, o.replied_at AS out_replied_at, o.send_mode AS out_mode,
       o.to_email AS out_to, o.subject AS out_subject, o.body_text AS out_body, o.error AS out_error,
       o.warnings AS out_warnings, o.gmail_thread_id AS out_thread, o.bounced_at AS out_bounced_at,
       s.url AS jr_url, s.source_score AS jr_score,
       (SELECT COUNT(*) FROM outreach x WHERE x.job_id = j.job_id AND x.kind = 'referral' AND x.status IN ('sent','replied','no_reply','bounced')) AS ref_sent,
       (SELECT COUNT(*) FROM outreach x WHERE x.job_id = j.job_id AND x.kind = 'referral' AND x.status = 'replied') AS ref_replied,
       (SELECT COUNT(*) FROM outreach x WHERE x.job_id = j.job_id AND x.kind = 'referral' AND x.status IN ('drafted','approved','sending','failed')) AS ref_queued
  FROM jobs j
  LEFT JOIN job_contacts jc ON jc.job_id = j.job_id AND jc.source = 'dice'
  LEFT JOIN contacts c      ON c.id = jc.contact_id
  LEFT JOIN outreach o      ON o.id = (SELECT MAX(id) FROM outreach x WHERE x.job_id = j.job_id AND x.channel = 'email' AND x.kind = 'initial')
  LEFT JOIN job_sources s   ON s.rowid = (SELECT MIN(rowid) FROM job_sources y WHERE y.job_id = j.job_id AND y.source = 'jobright')
 WHERE ${LEAD('j.')}`;

function shape(r) {
  const sent = ['sent', 'replied', 'no_reply', 'bounced'].includes(r.out_status);
  const fromJr = r.source === 'jobright';
  const guid = r.source === SITE ? r.job_id.slice(SITE.length + 1) : null;
  // Indeed's apply buttons live on its job page: "Apply now" (Indeed Apply) or "Apply on company site".
  const site = r.source === 'indeed'
    ? (r.apply_type === 'INDEED_APPLY' ? { name: 'Indeed Apply', effort: 'quick' } : { name: r.apply_type === 'COMPANY_SITE' ? 'company site via Indeed' : 'Indeed', effort: 'unknown' })
    : r.source === 'linkedin'
      ? (r.easy_apply ? { name: 'LinkedIn Easy Apply', effort: 'quick' } : { name: r.apply_type === 'COMPANY_SITE' ? 'company site via LinkedIn' : 'LinkedIn', effort: 'unknown' })
      : dice.applySite(r.apply_url);
  return {
    jobId: r.job_id,
    source: r.source,
    guid,
    url: fromJr ? r.jobright_url : r.original_url,
    jobrightUrl: fromJr ? r.jobright_url : (r.jr_url || null),
    jobrightScore: fromJr ? r.score : (r.jr_score ?? null),
    title: r.title,
    company: r.company,
    agency: r.agency == null ? null : !!r.agency,
    employerType: r.employer_type,
    endClient: r.end_client,
    location: r.location,
    workplace: r.work_model,
    // where you would have to move to (a West Coast job outside the Seattle area), or null
    relocation: dice.moveTo({ location: r.location, workplaceTypes: (r.work_model || '').split(', ').filter(Boolean) }),
    employment: r.employment,
    w2: r.w2,
    contractTerm: r.contract_term,
    salary: r.salary,
    payMin: r.pay_min, payMax: r.pay_max, payUnit: r.pay_unit,
    postedAt: r.posted_at,
    foundAt: r.first_seen,
    status: r.status,
    skipReasons: parse(r.fit_flags, []),
    score: r.fit_score,
    why: parse(r.fit_why, []),
    matchedSkills: parse(r.matched_skills, []),
    skills: parse(r.skills, []),
    applyType: r.apply_type,
    email: r.apply_email,
    emailKind: r.apply_email_kind,
    otherEmails: parse(r.other_emails, []),
    phone: r.poster_phone || r.rec_phone || null,
    applyUrl: r.apply_url,
    recruiter: r.rec_name,
    recruiterFirst: r.rec_first,
    recruiterTitle: r.rec_title,
    recruiterCompany: r.rec_company,
    recruiterUrl: r.rec_dice_id ? `${dice.DICE_ORIGIN}/recruiter-profile/${r.rec_dice_id}` : null,
    recruiterEmail: r.rec_email && r.rec_email_status !== 'bounced' ? r.rec_email : null,
    recruiterEmailSource: r.rec_email ? r.rec_email_source : null,
    recruiterEmailStatus: r.rec_email_status || null,
    applySite: site ? site.name : null,
    applyEffort: site ? site.effort : null,
    easyApplyUrl: r.easy_apply && guid ? dice.easyApplyUrl(guid) : null,
    contactId: r.contact_id,
    clusterId: r.cluster_id,
    clusterSize: r.cluster_size || (r.cluster_id ? 1 : 0),
    search: r.search_name,
    detailFetched: !!r.detail_at,
    // Applied: marked by you (status 'applied', kept in applied_at even after you email them) or
    // read from JobRight's Applied list (applied_at = JobRight's apply time).
    applied: r.status === 'applied' || !!r.applied_at,
    appliedAt: r.applied_at || (r.status === 'applied' ? r.status_at : null),
    emailSent: sent,
    emailStatus: r.out_status || null,
    sentAt: r.out_sent_at,
    sendMode: r.out_mode,
    replied: r.out_status === 'replied',
    repliedAt: r.out_replied_at,
    referrals: { sent: r.ref_sent || 0, replied: r.ref_replied || 0, queued: r.ref_queued || 0 },
    outreach: r.out_id ? {
      id: r.out_id, status: r.out_status, mode: r.out_mode, to: r.out_to, subject: r.out_subject, body: r.out_body,
      error: r.out_error, warnings: parse(r.out_warnings, []), threadId: r.out_thread, bouncedAt: r.out_bounced_at,
    } : null,
  };
}

const TABS = {
  matches: `j.status = 'shortlisted' AND o.id IS NULL`,
  tosend: `o.status IN ('drafted','approved','sending','failed')`,
  sent: `o.status IN ('sent','replied','no_reply','bounced')`,
  low: `j.status = 'scored' AND o.id IS NULL`,
  pending: `j.status = 'discovered'`,
  applied: `(j.status = 'applied' OR j.applied_at IS NOT NULL)`,
  skipped: `j.status = 'skipped'`,
  all: `1 = 1`,
};

/** Cards for the side panel. */
export function cards({ tab = 'matches', limit = 200 } = {}) {
  const where = TABS[tab] || TABS.matches;
  const rows = db.prepare(`${ROW_SQL} AND ${where} ORDER BY j.first_seen DESC, j.fit_score DESC LIMIT ?`).all(limit);
  const counts = Object.fromEntries(Object.entries(TABS).map(([k, w]) => [
    k, db.prepare(`SELECT COUNT(*) n FROM (${ROW_SQL} AND ${w})`).get().n,
  ]));
  return { tab, counts, cards: rows.map(shape) };
}

/** One sheet row. */
export function roleRow(jobId) {
  const r = db.prepare(`${ROW_SQL} AND j.job_id = ?`).get(jobId);
  return r ? shape(r) : null;
}

/** Every Dice role, for the sheet. */
export function roles({ limit = 5000 } = {}) {
  return db.prepare(`${ROW_SQL} ORDER BY j.first_seen DESC LIMIT ?`).all(limit).map(shape);
}

/** Today's and all-time numbers for the panel header and the sheet's KPI strip. */
export function diceStats() {
  const day = dayStartIso();
  const one = (sql, ...a) => db.prepare(sql).get(...a).n;
  const block = (since) => ({
    pulled: one(`SELECT COUNT(*) n FROM jobs WHERE ${LEAD()} AND first_seen >= ?`, since),
    matched: one(`SELECT COUNT(*) n FROM jobs WHERE ${LEAD()} AND first_seen >= ? AND status NOT IN ('discovered','skipped','scored')`, since),
    withEmail: one(`SELECT COUNT(*) n FROM jobs WHERE source='dice' AND first_seen >= ? AND apply_email IS NOT NULL AND status NOT IN ('discovered','skipped')`, since),
    applied: one(`SELECT COUNT(*) n FROM jobs WHERE ${LEAD()} AND COALESCE(applied_at, CASE WHEN status = 'applied' THEN status_at END) >= ?`, since),
    emailsSent: one(`SELECT COUNT(*) n FROM outreach o JOIN jobs j ON j.job_id=o.job_id WHERE j.source='dice' AND o.channel='email' AND o.sent_at >= ?`, since),
    replies: one(`SELECT COUNT(*) n FROM outreach o JOIN jobs j ON j.job_id=o.job_id WHERE j.source='dice' AND o.channel='email' AND o.replied_at >= ?`, since),
  });
  const last = (site) => db.prepare(`SELECT * FROM poll_runs WHERE site = ? ORDER BY id DESC LIMIT 1`).get(site) || null;
  return { today: block(day), allTime: block('0000'), lastRun: last('dice'), lastJobrightRun: last('jobright'), lastIndeedRun: last('indeed'), lastLinkedinRun: last('linkedin') };
}

/* ---------------------------------------------------------------- actions */

/** Skip a job by hand, or put it back. */
export function setJobStatus(jobId, status) {
  const allowed = ['skipped', 'shortlisted', 'scored', 'applied'];
  if (!allowed.includes(status)) throw new Error(`status must be one of ${allowed.join(', ')}`);
  const row = db.prepare(`SELECT status, fit_flags, applied_at FROM jobs WHERE job_id = ? AND ${LEAD()}`).get(jobId);
  if (!row) return 0;
  const ts = nowIso();
  let flags = parse(row.fit_flags, []) || [];
  if (status === 'skipped' && !flags.includes('manual')) flags.push('manual');
  if (status !== 'skipped') flags = flags.filter((f) => f !== 'manual');
  if (status === 'skipped') db.prepare(`DELETE FROM outreach WHERE job_id = ? AND status IN ('drafted','approved','failed') AND gmail_message_id IS NULL`).run(jobId);
  // applied_at outlives the status, so emailing the recruiter afterwards does not hide the application.
  // Moving a job off 'applied' by hand ("Not applied") clears it.
  let appliedAt = row.applied_at;
  if (status === 'applied') appliedAt = appliedAt || ts;
  else if (row.status === 'applied') {
    appliedAt = null;
    if (status === 'shortlisted' && emailedStmt.get(jobId)) status = 'outreach_sent';
  }
  const n = db.prepare(`UPDATE jobs SET status = ?, status_at = ?, fit_flags = ?, applied_at = ? WHERE job_id = ?`)
    .run(status, ts, flags.length ? json(flags) : null, appliedAt, jobId).changes;
  logEvent(`job_${status}`, { jobId, detail: { by: 'user' } });
  return n;
}

const emailedStmt = db.prepare(`SELECT 1 FROM outreach WHERE job_id = ? AND channel = 'email' AND kind = 'initial' AND status IN ('sent','replied','no_reply','bounced') LIMIT 1`);

/** Mark a job applied (or not) from the sheet. Works on emailed jobs too: the email status is kept. */
export function markApplied(jobId, applied = true) {
  const row = db.prepare(`SELECT status, applied_at FROM jobs WHERE job_id = ? AND ${LEAD()}`).get(jobId);
  if (!row) return { ok: false, error: `unknown job ${jobId}` };
  if (applied) {
    if (row.status === 'applied' || row.applied_at) return { ok: true, applied: true };
    setJobStatus(jobId, 'applied');
    return { ok: true, applied: true };
  }
  if (row.status === 'applied') setJobStatus(jobId, 'shortlisted');
  else db.prepare(`UPDATE jobs SET applied_at = NULL WHERE job_id = ?`).run(jobId);
  return { ok: true, applied: false };
}

/** Record an email you sent yourself (outside Job Agent), so the sheet and metrics count it. */
export function markSent(jobId, sent = true) {
  const r = db.prepare(`
SELECT j.job_id, j.apply_email, jc.contact_id FROM jobs j
  LEFT JOIN job_contacts jc ON jc.job_id = j.job_id AND jc.source = 'dice'
 WHERE j.job_id = ? AND j.source = 'dice'`).get(jobId);
  if (!r) return { ok: false, error: `unknown job ${jobId}` };
  if (!r.contact_id) return { ok: false, error: 'This job has no contact.' };
  const to = r.apply_email || db.prepare(`SELECT email FROM contacts WHERE id = ?`).get(r.contact_id)?.email || null;
  const ts = nowIso();
  const key = outreachKey(jobId, r.contact_id, 'email', 'initial');
  if (!sent) {
    db.prepare(`DELETE FROM outreach WHERE key = ? AND send_mode = 'manual'`).run(key);
    db.prepare(`UPDATE jobs SET status = 'shortlisted', status_at = ? WHERE job_id = ? AND status = 'outreach_sent'`).run(ts, jobId);
    return { ok: true, sent: false };
  }
  db.prepare(`
INSERT INTO outreach (key, job_id, contact_id, channel, kind, template, to_email, subject, body_text, status,
                      created_at, updated_at, sent_at, send_mode)
VALUES (?, ?, ?, 'email', 'initial', 'manual', ?, NULL, '(sent outside Job Agent)', 'sent', ?, ?, ?, 'manual')
ON CONFLICT(key) DO UPDATE SET status = 'sent', sent_at = COALESCE(outreach.sent_at, excluded.sent_at),
  send_mode = CASE WHEN outreach.status IN ('drafted','approved','failed') THEN 'manual' ELSE outreach.send_mode END,
  updated_at = excluded.updated_at`).run(key, jobId, r.contact_id, to, ts, ts, ts);
  db.prepare(`UPDATE jobs SET status = 'outreach_sent', status_at = ? WHERE job_id = ? AND status != 'applied'`).run(ts, jobId);
  bump('emails_sent_manual');
  logEvent('outreach_sent', { jobId, contactId: r.contact_id, detail: { mode: 'manual' } });
  return { ok: true, sent: true };
}

/** For tests only. */
export const __test = { db, cfg: () => refreshConfig() };
