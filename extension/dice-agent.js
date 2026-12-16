/*
 * Job Agent — Dice content script.
 *
 * Runs in your signed-in dice.com tab and does one thing: fetch a Dice page as
 * its RSC payload (header `RSC: 1`) when the service worker asks, so every
 * request carries your real session and browser fingerprint. Parsing happens
 * in the local server (lib/dice.js), not here.
 *
 * Only three kinds of path are allowed: search pages, job-detail pages and
 * recruiter profiles (which list a recruiter's other posts).
 * Anything that looks like a block (401/403/429, a login redirect, or an HTML
 * page where data was expected, i.e. a challenge) is reported with block:true
 * so the agent stops polling instead of retrying.
 */
(() => {
  if (window.__jobAgentDice) return;
  window.__jobAgentDice = true;

  const ALLOWED = /^\/(jobs\?[^#]*|job-detail\/[0-9a-f-]{36}|recruiter-profile\/[0-9a-f-]{36})$/i;

  async function fetchRsc(path) {
    if (!ALLOWED.test(path)) return { ok: false, error: `path not allowed: ${path}` };
    let r;
    try {
      r = await fetch(path, { headers: { RSC: '1' }, credentials: 'same-origin' });
    } catch (e) {
      return { ok: false, error: `network error: ${e.message || e}` };
    }
    const ct = r.headers.get('content-type') || '';
    const isRsc = ct.includes('text/x-component');
    const toLogin = r.redirected && /log-?in|sign-?in/i.test(r.url);
    const block = [401, 403, 429].includes(r.status) || toLogin || (r.ok && !isRsc);
    const text = r.ok && isRsc && !toLogin ? await r.text() : '';
    let error = null;
    if (toLogin) error = 'Dice redirected to sign-in. Sign in to Dice, then press Resume.';
    else if (block && r.ok) error = 'Dice returned a web page instead of data (a challenge?). Open Dice, check it works, then press Resume.';
    else if (block) error = `Dice refused the request (HTTP ${r.status}). Polling stopped; press Resume later.`;
    else if (!r.ok) error = `Dice HTTP ${r.status}`;
    return { ok: !error, status: r.status, ct, block, text, error };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('DICE_')) return undefined;
    if (msg.type === 'DICE_PING') { sendResponse({ ok: true, href: location.href }); return undefined; }
    if (msg.type === 'DICE_FETCH') { fetchRsc(String(msg.path || '')).then(sendResponse); return true; }
    return undefined;
  });
})();
