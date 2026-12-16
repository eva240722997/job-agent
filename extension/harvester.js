/*
 * JobRight Assistant — contact-harvester content script.
 *
 * Runs on jobright.ai so that fetches to /swan/* are same-origin and carry the
 * user's session cookies. It talks to JobRight's own JSON API rather than
 * scraping the DOM — the DOM is virtualised and the API is both complete and
 * stable.
 *
 * Endpoints used (reverse-engineered, see docs/JOBRIGHT-API.md):
 *   POST /swan/job/applied/jobs-v3   {pageSize:30, cursor?}  -> {list, cursor, hasMore}
 *   POST /swan/job/liked/jobs-v2     (same shape)
 *   GET  /swan/email/linkedin-to-email?url=<linkedin profile>  -> {result:[email]}
 *   GET  /swan/recommend/list/jobs?refresh=…&position=…&count=20   -> {jobList, impId}
 */
(() => {
  'use strict';
  if (window.__jrHarvester) return;
  window.__jrHarvester = true;

  const LOG = '[JR-Harvest]';
  // The server caps pageSize at 30; sending more silently truncates AND breaks
  // the hasMore/cursor loop, which is how you end up with a partial list.
  const PAGE_SIZE = 30;

  const LISTS = {
    applied: '/swan/job/applied/jobs-v3',
    liked: '/swan/job/liked/jobs-v2',
  };

  const api = async (path, init) => {
    const res = await fetch(path, {
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      ...init,
    });
    if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
    const j = await res.json();
    if (j && j.success === false) throw new Error(`${path} -> errorCode ${j.errorCode} ${j.errorMsg || ''}`);
    return j.result;
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Flatten JobRight's job payload into the shape our server ingests. */
  function normalizeJob(it, sourceList) {
    const jr = it.jobResult || {};
    const co = it.companyResult || {};
    const psc = jr.personalSocialConnections || {};

    const conn = (c, bucket) => ({
      linkedinUrl: c.linkedinUrl,
      fullName: c.fullName,
      firstName: c.firstName,
      jobTitle: c.jobTitle,
      companyName: c.companyName || co.companyName,
      logoUrl: c.logoUrl || null,
      sharedWith: c.matchCompanyName || c.matchSchoolName || null, // "Contoso", "Northwind University"
      bucket,
    });

    const connections = [
      ...(Array.isArray(jr.socialConnections) ? jr.socialConnections.map((c) => conn(c, 'beyond_network')) : []),
      ...(Array.isArray(psc.company) ? psc.company.map((c) => conn(c, 'previous_company')) : []),
      ...(Array.isArray(psc.school) ? psc.school.map((c) => conn(c, 'school')) : []),
    ].filter((c) => c.linkedinUrl);

    return {
      jobId: jr.jobId,
      title: jr.jobTitle,
      company: co.companyName || null,
      companyId: co.companyId || null,
      location: jr.jobLocation || null,
      workModel: jr.workModel || null,
      employment: jr.employmentType || null,
      salary: jr.salaryDesc || null,
      seniority: jr.jobSeniority || null,
      applyStatus: it.applyStatus ?? null,
      appliedAt: it.applyTime ? new Date(it.applyTime).toISOString() : null,
      originalUrl: jr.originalUrl || jr.applyLink || null,
      jobrightUrl: `https://jobright.ai/jobs/info/${jr.jobId}`,
      summary: it.jdResponsibilitySummary || jr.jobSummary || null,
      score: it.displayScore ?? null,
      sourceList,
      connections,
    };
  }

  /*
   * One page of the Recommended list, asked for exactly as the Recommended page
   * asks (position 0 takes a fresh snapshot). Only the fields the server scores
   * on (lib/jobright.js parseItem) are sent: the people JobRight lists for a job
   * stay in this tab.
   */
  const KEEP = {
    item: ['displayScore', 'rankDesc'],
    jobResult: ['jobId', 'jobTitle', 'jobSeniority', 'jobLocation', 'jobLocations', 'jobLocationWorkModels', 'isRemote',
      'workModel', 'publishTime', 'salaryDesc', 'minSalary', 'maxSalary', 'employmentType', 'jobSummary',
      'jdResponsibilitySummary', 'coreResponsibilities', 'qualifications', 'detailQualifications', 'skillSummaries',
      'jdCoreSkills', 'originalUrl', 'applyLink', 'isClearanceRequired', 'isCitizenOnly', 'isDeleted', 'applicantsCount',
      'repost'],
    companyResult: ['companyId', 'companyName'],
  };
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));

  async function recommendPage(position) {
    const qs = new URLSearchParams({
      refresh: position === 0 ? 'true' : 'false', sortCondition: '0', position: String(position), count: '20', syncRerank: 'false',
    });
    const res = await fetch(`/swan/recommend/list/jobs?${qs}`, { credentials: 'include' });
    if (res.status === 401 || res.status === 403) return { ok: false, signedOut: true, error: 'Signed out of JobRight: sign in again.' };
    if (!res.ok) return { ok: false, status: res.status, error: `JobRight answered HTTP ${res.status}` };
    const j = await res.json().catch(() => null);
    if (!j || j.success === false || !j.result || !Array.isArray(j.result.jobList)) {
      return { ok: false, error: `JobRight's list was not recognized${j && j.errorMsg ? `: ${j.errorMsg}` : ''} (signed out, or the format changed)` };
    }
    const items = j.result.jobList.map((it) => ({
      ...pick(it, KEEP.item),
      jobResult: pick(it.jobResult, KEEP.jobResult),
      companyResult: pick(it.companyResult, KEEP.companyResult),
    }));
    return { ok: true, items };
  }

  /** Walk every page of a job list via its cursor. */
  async function scanJobs(sourceList = 'applied', onProgress = () => {}, maxPages = 50) {
    const path = LISTS[sourceList] || LISTS.applied;
    const jobs = [];
    const seen = new Set();
    let cursor = null, hasMore = true, page = 0;

    while (hasMore && page < Math.min(50, maxPages || 50)) {
      const body = { pageSize: PAGE_SIZE };
      if (cursor != null) body.cursor = cursor;
      const result = await api(path, { method: 'POST', body: JSON.stringify(body) });
      const list = result.list || [];
      for (const it of list) {
        const id = it.jobResult && it.jobResult.jobId;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        jobs.push(normalizeJob(it, sourceList));
      }
      cursor = result.cursor;
      hasMore = !!result.hasMore;
      page++;
      onProgress({ page, jobs: jobs.length, hasMore });
      if (!list.length) break;
      await sleep(120); // be polite
    }
    console.log(LOG, `scanned ${jobs.length} ${sourceList} jobs over ${page} page(s)`);
    return jobs;
  }

  /**
   * Resolve work emails. Each lookup costs JobRight credits, so this is
   * throttled and capped by the caller.
   */
  async function lookupEmails(urls, { delayMs = 1200, onProgress = () => {} } = {}) {
    const results = [];
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      try {
        const r = await api(`/swan/email/linkedin-to-email?url=${encodeURIComponent(url)}`);
        // result is an array; empty means JobRight could not find an address.
        results.push({ linkedinUrl: url, email: Array.isArray(r) && r.length ? r[0] : null });
      } catch (e) {
        results.push({ linkedinUrl: url, email: null, error: String(e.message || e) });
      }
      onProgress({ done: i + 1, total: urls.length, found: results.filter((x) => x.email).length });
      if (i < urls.length - 1) await sleep(delayMs);
    }
    return results;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    // autoskip.js shares this tab and receives the same messages. Answer only
    // our own, and return undefined otherwise so we never steal its reply
    // channel (a listener that returns true owns the response).
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('HARVEST_')) return;

    (async () => {
      try {
        if (msg.type === 'HARVEST_PING') return sendResponse({ ok: true, url: location.href });

        if (msg.type === 'HARVEST_SCAN_JOBS') {
          const jobs = await scanJobs(msg.sourceList || 'applied', (p) =>
            chrome.runtime.sendMessage({ type: 'HARVEST_PROGRESS', phase: 'scan', ...p }).catch(() => {}), Number(msg.maxPages) || 50);
          return sendResponse({ ok: true, jobs });
        }

        if (msg.type === 'HARVEST_RECOMMEND_PAGE') return sendResponse(await recommendPage(Number(msg.position) || 0));

        if (msg.type === 'HARVEST_LOOKUP_EMAILS') {
          const results = await lookupEmails(msg.urls || [], {
            delayMs: msg.delayMs ?? 1200,
            onProgress: (p) => chrome.runtime.sendMessage({ type: 'HARVEST_PROGRESS', phase: 'email', ...p }).catch(() => {}),
          });
          return sendResponse({ ok: true, results });
        }

        sendResponse({ ok: false, error: `unknown message type: ${msg.type}` });
      } catch (e) {
        console.error(LOG, e);
        sendResponse({ ok: false, error: String(e && e.message || e) });
      }
    })();
    return true; // keep the channel open for the async reply
  });

  console.log(LOG, 'ready on', location.pathname);
})();
