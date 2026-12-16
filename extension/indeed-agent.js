/*
 * Job Agent — Indeed content script.
 *
 * Runs in your signed-in indeed.com tab and fetches a page when the service
 * worker asks, so every request carries your real session. Parsing happens in
 * the local server (lib/indeed.js). Only search pages and job pages are allowed.
 * Anything that looks like a block (401/403/429, a sign-in redirect, or a page
 * without the job data every real one has) comes back with block:true so the
 * agent stops instead of retrying; for a 429 (slow down) it waits and retries,
 * and stops after the third in a row.
 */
(() => {
  if (window.__jobAgentIndeed) return;
  window.__jobAgentIndeed = true;

  const ALLOWED = /^\/(jobs\?[^#]*|viewjob\?jk=[0-9a-f]{16})$/i;
  const MARKER = { jobs: 'mosaic-provider-jobcards', viewjob: 'window._rootProps' };

  async function fetchPage(path) {
    if (!ALLOWED.test(path)) return { ok: false, error: `path not allowed: ${path}` };
    const kind = path.startsWith('/jobs') ? 'jobs' : 'viewjob';
    let r;
    try { r = await fetch(path, { credentials: 'include' }); }
    catch (e) { return { ok: false, error: `network error: ${e.message || e}` }; }
    const url = new URL(r.url, location.origin);
    const offPage = r.redirected && (url.hostname !== location.hostname || !url.pathname.startsWith(`/${kind}`));
    if (kind === 'viewjob' && (r.status === 404 || r.status === 410)) return { ok: false, gone: true, status: r.status, error: 'job taken down' };
    const text = r.ok && !offPage ? await r.text() : '';
    let error = null;
    if (offPage) error = 'Indeed sent the request to another page (sign-in or a check). Open Indeed in this tab, then press Run.';
    else if (r.status === 429) error = 'Indeed is limiting requests (HTTP 429).';
    else if ([401, 403].includes(r.status)) error = `Indeed refused the request (HTTP ${r.status}). Stopped; press Run later.`;
    else if (!r.ok) error = `Indeed HTTP ${r.status}`;
    else if (!text.includes(MARKER[kind])) error = 'Indeed sent a page without job data (a check page?). Open Indeed in this tab, make sure it works, then press Run.';
    const block = !!error && r.status !== 500 && r.status !== 502 && r.status !== 503;
    return { ok: !error, status: r.status, block, text: error ? '' : text, error };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('INDEED_')) return undefined;
    if (msg.type === 'INDEED_PING') { sendResponse({ ok: true, href: location.href }); return undefined; }
    if (msg.type === 'INDEED_FETCH') { fetchPage(String(msg.path || '')).then(sendResponse); return true; }
    return undefined;
  });
})();
