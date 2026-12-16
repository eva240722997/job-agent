/*
 * JobRight Assistant — service worker.
 *
 * Two jobs, merged from the two former extensions:
 *  1. Auto-skip: mirror the skip counter onto the toolbar badge.
 *  2. Harvester: orchestrate a sync run. This is the only place allowed to talk
 *     to the local Job Agent server — MV3 forbids cross-origin fetch from
 *     content scripts, and Chrome's Private Network Access blocks an HTTPS page
 *     from reaching 127.0.0.1 anyway.
 *
 * Long work is deliberately chunked: every chunk is a short round-trip to the
 * content script, which keeps resetting the service-worker idle timer instead
 * of betting on one multi-minute await surviving.
 */

/* ----------------------------------------------------------------- config */

const SKIP_DEFAULTS = {
  skipEnabled: true,
  skipIntervalMs: 5000,
  skipAutoConfirm: true,
  skipShowBadge: true,
  skipPhrases: [
    'autofill only on the application site',
    'open the application site in a new tab',
    'our extension pops up automatically',
  ],
};

const HARVEST_DEFAULTS = {
  serverUrl: 'http://127.0.0.1:8787',
  sourceList: 'applied',
  emailLimit: 25,   // max linkedin-to-email lookups per run (they cost credits)
  delayMs: 1200,    // throttle between lookups
  chunkSize: 5,     // lookups per round-trip to the content script
  autoDrafts: true,
  template: 'referral',
};

const DEFAULTS = { ...SKIP_DEFAULTS, ...HARVEST_DEFAULTS };

/* ------------------------------------------------------------------ badge */

const BADGE_GREEN = '#0a7d4f';
const BADGE_BLUE = '#1f6feb';

function paintSkipBadge() {
  chrome.storage.local.get({ skipCount: 0 }, (d) => {
    if (state.running) return; // a sync is showing its own badge
    const n = d.skipCount || 0;
    chrome.action.setBadgeText({ text: n > 0 ? String(n) : '' });
    chrome.action.setBadgeBackgroundColor({ color: BADGE_GREEN });
  });
}

function paintSyncBadge(text) {
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: BADGE_BLUE });
}

/* ------------------------------------------------------------ sync engine */

const state = {
  running: false, phase: 'idle', message: '', error: null,
  scanned: 0, ingested: 0, lookedUp: 0, emailsFound: 0, draftsWritten: 0,
  startedAt: null, finishedAt: null,
};

const save = () => chrome.storage.local.set({ syncState: { ...state } });
function set(patch) { Object.assign(state, patch); save(); }

const getOpts = async () => ({ ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) });

async function server(opts, path, init) {
  let res;
  try {
    res = await fetch(opts.serverUrl + path, { headers: { 'Content-Type': 'application/json' }, ...init });
  } catch {
    throw new Error(`Cannot reach the Job Agent server at ${opts.serverUrl} — is it running? (npm start)`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`server ${path} -> HTTP ${res.status} ${body.error || ''}`);
  return body;
}

/** Find a jobright.ai tab with our content script live, or open one. */
async function jobrightTab() {
  const tabs = await chrome.tabs.query({ url: ['https://jobright.ai/*', 'https://*.jobright.ai/*'] });
  for (const t of tabs) {
    try {
      const r = await chrome.tabs.sendMessage(t.id, { type: 'HARVEST_PING' });
      if (r && r.ok) return t.id;
    } catch { /* content script not live in that tab */ }
  }
  const tab = await chrome.tabs.create({ url: 'https://jobright.ai/jobs/applied', active: false });
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const r = await chrome.tabs.sendMessage(tab.id, { type: 'HARVEST_PING' });
      if (r && r.ok) return tab.id;
    } catch { /* still loading */ }
  }
  throw new Error('Opened jobright.ai but the content script never became ready. Are you signed in?');
}

async function runSync() {
  if (state.running) return;
  const opts = await getOpts();
  set({
    running: true, phase: 'starting', message: 'Locating a JobRight tab…', error: null,
    scanned: 0, ingested: 0, lookedUp: 0, emailsFound: 0, draftsWritten: 0,
    startedAt: Date.now(), finishedAt: null,
  });
  paintSyncBadge('···');

  try {
    await server(opts, '/health');
    const tabId = await jobrightTab();

    // 1) Scan the job list (free, fast).
    set({ phase: 'scan', message: 'Reading applied jobs from JobRight…' });
    const scan = await chrome.tabs.sendMessage(tabId, { type: 'HARVEST_SCAN_JOBS', sourceList: opts.sourceList });
    if (!scan || !scan.ok) throw new Error(scan?.error || 'scan failed');
    set({ scanned: scan.jobs.length, message: `Scanned ${scan.jobs.length} jobs.` });

    // 2) Push jobs + connections to the server.
    set({ phase: 'ingest', message: 'Saving jobs and contacts…' });
    const ing = await server(opts, '/api/ingest', { method: 'POST', body: JSON.stringify({ jobs: scan.jobs }) });
    set({ ingested: ing.ingestedJobs, message: `Saved ${ing.ingestedJobs} jobs, ${ing.stats.contacts} contacts.` });

    // 3) Resolve emails for contacts never checked, most-connected first.
    if (opts.emailLimit > 0) {
      set({ phase: 'email', message: 'Resolving work emails…' });
      const { contacts } = await server(opts, `/api/contacts/pending?limit=${opts.emailLimit}`);
      const urls = contacts.map((c) => c.linkedinUrl);

      for (let i = 0; i < urls.length; i += opts.chunkSize) {
        const chunk = urls.slice(i, i + opts.chunkSize);
        const r = await chrome.tabs.sendMessage(tabId, {
          type: 'HARVEST_LOOKUP_EMAILS', urls: chunk, delayMs: opts.delayMs,
        });
        if (!r || !r.ok) throw new Error(r?.error || 'email lookup failed');
        const rec = await server(opts, '/api/contacts/email', {
          method: 'POST', body: JSON.stringify({ results: r.results }),
        });
        set({
          lookedUp: state.lookedUp + chunk.length,
          emailsFound: state.emailsFound + rec.found,
          message: `Resolved ${state.lookedUp + chunk.length}/${urls.length} — ${state.emailsFound + rec.found} email(s) found.`,
        });
        paintSyncBadge(String(state.emailsFound));
      }
    }

    // 4) Draft the outreach emails.
    if (opts.autoDrafts) {
      set({ phase: 'drafts', message: 'Generating drafts…' });
      const d = await server(opts, '/api/drafts/generate', { method: 'POST', body: JSON.stringify({ template: opts.template }) });
      set({ draftsWritten: d.written });
    }

    set({
      running: false, phase: 'done', finishedAt: Date.now(),
      message: `Done — ${state.scanned} jobs, ${state.emailsFound} new email(s), ${state.draftsWritten} draft(s).`,
    });
  } catch (e) {
    set({ running: false, phase: 'error', error: String(e && e.message || e), finishedAt: Date.now() });
    console.error('[JR-Assistant bg]', e);
  } finally {
    paintSkipBadge(); // hand the badge back to the skip counter
  }
}

/* ---------------------------------------------------------------- wiring */

chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;

  // --- auto-skip ---
  if (msg.type === 'SKIP_COUNT') {
    if (!state.running) {
      chrome.action.setBadgeText({ text: msg.skipCount > 0 ? String(msg.skipCount) : '' });
      chrome.action.setBadgeBackgroundColor({ color: BADGE_GREEN });
    }
    return;
  }

  // --- harvester ---
  if (msg.type === 'HARVEST_PROGRESS') {
    if (msg.phase === 'scan') set({ message: `Scanning… page ${msg.page}, ${msg.jobs} jobs` });
    if (msg.phase === 'email') set({ message: `Resolving emails… ${state.lookedUp + msg.done} done` });
    return;
  }
  if (msg.type === 'HARVEST_START_SYNC') { runSync(); sendResponse({ ok: true }); return true; }
  if (msg.type === 'HARVEST_GET_STATE') { sendResponse({ ok: true, state }); return true; }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.skipCount) paintSkipBadge();
});

chrome.runtime.onInstalled.addListener(async () => {
  const cur = await chrome.storage.sync.get(DEFAULTS);
  await chrome.storage.sync.set({ ...DEFAULTS, ...cur });
  paintSkipBadge();
});
chrome.runtime.onStartup.addListener(paintSkipBadge);

/* ======================================================================
 * Dice agent (README: How it works)
 *
 * A one-shot alarm fires every poll_minutes ± jitter during active hours.
 * Each tick: for every enabled saved search, ask the content script in a
 * dice.com tab to fetch the search page (RSC), hand it to the server, then
 * fetch the detail page of each new job that passed the cheap filters.
 * The server parses, filters, scores and stores; this file only moves bytes.
 * Any sign of a block stops polling until you press Resume in the panel.
 * ==================================================================== */

const DICE_URLS = ['https://www.dice.com/*'];
const DICE_ALARM = 'dice-tick';

const diceState = {
  running: false, phase: 'idle', message: '', error: null, blocked: false,
  lastRun: null, nextAt: null, progress: null,
};

const diceReady = chrome.storage.local.get({ diceState: null }).then((d) => {
  if (d.diceState) Object.assign(diceState, d.diceState, { running: false, progress: null });
});

function diceSet(patch) {
  Object.assign(diceState, patch);
  chrome.storage.local.set({ diceState: { ...diceState } });
  chrome.runtime.sendMessage({ type: 'DICE_STATE_CHANGED', state: { ...diceState } }).catch(() => {});
}

const diceSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const diceRand = (a, b) => a + Math.random() * (b - a);
const diceEnabled = async () => (await chrome.storage.sync.get({ diceEnabled: true })).diceEnabled;

/**
 * A dice.com tab with our content script live: { tabId, opened } or null.
 * With none open, a background tab is opened for the run and closed after it
 * (same as JobRight and Indeed), so no Dice tab has to stay open.
 */
async function diceTab() {
  const tabs = await chrome.tabs.query({ url: DICE_URLS });
  tabs.sort((a, b) => Number(b.active) - Number(a.active));
  for (const t of tabs) {
    try {
      const r = await chrome.tabs.sendMessage(t.id, { type: 'DICE_PING' });
      if (r && r.ok) return { tabId: t.id, opened: false };
    } catch { /* content script not live */ }
  }
  const t = await chrome.tabs.create({ url: 'https://www.dice.com/', active: false });
  for (let i = 0; i < 40; i++) {
    await diceSleep(500);
    try { const r = await chrome.tabs.sendMessage(t.id, { type: 'DICE_PING' }); if (r && r.ok) return { tabId: t.id, opened: true }; } catch { /* loading */ }
  }
  chrome.tabs.remove(t.id).catch(() => {});
  return null;
}

async function diceSchedule(poll, minutes) {
  const p = poll || { pollMinutes: 20, jitterMinutes: 5 };
  const m = minutes ?? Math.max(1, p.pollMinutes + diceRand(-p.jitterMinutes, p.jitterMinutes));
  await chrome.alarms.create(DICE_ALARM, { delayInMinutes: m });
  diceSet({ nextAt: Date.now() + m * 60000 });
}

function inActiveHours(poll) {
  const h = new Date().getHours();
  const [from, to] = poll.activeHours || [7, 21];
  return h >= from && h < to;
}

async function diceBadge(opts) {
  try {
    const s = await server(opts, '/api/dice/stats');
    const n = s.today.matched;
    for (const t of await chrome.tabs.query({ url: DICE_URLS })) {
      chrome.action.setBadgeText({ tabId: t.id, text: n ? String(n) : '' });
      chrome.action.setBadgeBackgroundColor({ tabId: t.id, color: '#7c3aed' });
    }
  } catch { /* server down: leave the badge */ }
}

async function diceTick(trigger) {
  await diceReady;
  if (diceState.running) return;
  const opts = await getOpts();

  let cfg;
  try { cfg = await server(opts, '/api/dice/config'); }
  catch (e) { diceSet({ phase: 'error', error: e.message, message: e.message }); await diceSchedule(null, 5); return; }
  const poll = cfg.poll;

  if (trigger !== 'manual') {
    if (!(await diceEnabled())) { diceSet({ phase: 'paused', message: 'Paused', nextAt: null }); return; }
    if (diceState.blocked) { diceSet({ phase: 'blocked' }); return; }
    if (!inActiveHours(poll)) {
      diceSet({ phase: 'off-hours', message: `Sleeping outside ${poll.activeHours[0]}:00–${poll.activeHours[1]}:00` });
      await diceSchedule(poll);
      return;
    }
  }

  diceSet({ running: true, phase: 'search', error: null, message: 'Opening Dice…' });
  const tab = await diceTab().catch(() => null);
  if (!tab) {
    diceSet({ running: false, phase: 'no-tab', message: 'Dice did not load in a background tab. Trying again in 5 min.' });
    await diceSchedule(poll, 5);
    return;
  }
  const tabId = tab.tabId;

  const run = { trigger, startedAt: new Date().toISOString(), searches: 0, pages: 0, found: 0, newJobs: 0, details: 0, matched: 0, error: null };
  diceSet({ running: true, phase: 'search', error: null, blocked: false, message: 'Checking saved searches…', progress: run });

  const fetchRsc = async (path) => {
    const r = await chrome.tabs.sendMessage(tabId, { type: 'DICE_FETCH', path });
    if (!r) throw Object.assign(new Error('The Dice tab stopped answering (closed or reloaded?)'), { block: false });
    return r;
  };

  try {
    for (const s of cfg.searches.filter((x) => x.enabled)) {
      run.searches++;
      let page = 1, pageCount = 1;
      do {
        diceSet({ message: `Searching “${s.name}”${page > 1 ? ` · page ${page}` : ''}`, progress: run });
        const r = await fetchRsc(page === 1 ? s.path : `${s.path}&page=${page}`);
        if (!r.ok) throw Object.assign(new Error(r.error || 'Dice search failed'), { block: r.block });
        const ing = await server(opts, '/api/dice/search-result', { method: 'POST', body: JSON.stringify({ searchId: s.id, page, rsc: r.text }) });
        if (!ing.ok) throw new Error(ing.error);
        run.pages++; run.found += ing.found; run.newJobs += ing.new;
        pageCount = Math.min(ing.pageCount || 1, s.maxPages || poll.maxPages);
        page++;
        await diceSleep(diceRand(1500, 3500));
      } while (page <= pageCount);
    }

    const { guids } = await server(opts, `/api/dice/pending-details?limit=${poll.maxDetailsPerTick}`);
    for (let i = 0; i < guids.length; i++) {
      diceSet({ phase: 'detail', message: `Reading new job ${i + 1} of ${guids.length}…`, progress: run });
      await diceSleep(diceRand(poll.detailDelayMs[0], poll.detailDelayMs[1]));
      const r = await fetchRsc(`/job-detail/${guids[i]}`);
      if (!r.ok && r.status === 404) {
        // the post was taken down: record it as unreadable and move on
        await server(opts, '/api/dice/detail', { method: 'POST', body: JSON.stringify({ guid: guids[i], rsc: '' }) });
        continue;
      }
      if (!r.ok) throw Object.assign(new Error(r.error || 'Dice job page failed'), { block: r.block });
      const d = await server(opts, '/api/dice/detail', { method: 'POST', body: JSON.stringify({ guid: guids[i], rsc: r.text }) });
      run.details++;
      if (d.status === 'shortlisted') run.matched++;
    }

    // Recruiters with no email on these posts: look at their other Dice posts
    // (their profile lists them; an Easy Apply one carries their address).
    const { lookups = [] } = await server(opts, '/api/dice/recruiter-lookups?limit=4').catch(() => ({}));
    for (let i = 0; i < lookups.length; i++) {
      const lk = lookups[i];
      diceSet({ phase: 'detail', message: `Looking for ${lk.name || 'a recruiter'}'s email (${i + 1} of ${lookups.length})…`, progress: run });
      await diceSleep(diceRand(poll.detailDelayMs[0], poll.detailDelayMs[1]));
      const prof = await fetchRsc(`/recruiter-profile/${lk.diceId}`);
      if (!prof.ok) { if (prof.block) throw Object.assign(new Error(prof.error || 'Dice recruiter page failed'), { block: true }); continue; }
      const step = await server(opts, '/api/dice/recruiter-profile', { method: 'POST', body: JSON.stringify({ contactId: lk.contactId, rsc: prof.text }) });
      for (const guid of step.fetch || []) {
        await diceSleep(diceRand(poll.detailDelayMs[0], poll.detailDelayMs[1]));
        const post = await fetchRsc(`/job-detail/${guid}`);
        if (!post.ok) { if (post.block) throw Object.assign(new Error(post.error || 'Dice job page failed'), { block: true }); continue; }
        const got = await server(opts, '/api/dice/recruiter-post', { method: 'POST', body: JSON.stringify({ contactId: lk.contactId, rsc: post.text }) });
        if (got.found) { run.emailsFound = (run.emailsFound || 0) + 1; break; }
      }
    }
  } catch (e) {
    run.error = String((e && e.message) || e);
    if (e && e.block) diceSet({ blocked: true });
  }
  if (tab.opened) chrome.tabs.remove(tabId).catch(() => {});

  run.finishedAt = new Date().toISOString();
  await server(opts, '/api/dice/poll-run', { method: 'POST', body: JSON.stringify(run) }).catch(() => {});
  const blocked = diceState.blocked;
  diceSet({
    running: false, progress: null, lastRun: run, error: run.error,
    phase: run.error ? (blocked ? 'blocked' : 'error') : 'idle',
    message: run.error || `Last run: ${run.found} seen · ${run.newJobs} new · ${run.matched} matched${run.emailsFound ? ` · ${run.emailsFound} recruiter email${run.emailsFound > 1 ? 's' : ''} found` : ''}`,
  });
  if (blocked) { await chrome.alarms.clear(DICE_ALARM); diceSet({ nextAt: null }); }
  else if (await diceEnabled()) await diceSchedule(poll);
  await diceBadge(opts);
  chrome.runtime.sendMessage({ type: 'DICE_UPDATED' }).catch(() => {});
}

/* --- the toolbar icon opens the side panel on every tab. The panel shows
 * Dice, JobRight and Indeed together; the old popup's tools (Auto-Skip,
 * Applied sync) sit folded at the bottom of it. Before 1.5.3 only those three
 * sites got the panel and every other tab got the old popup. ------------- */

async function panelEverywhere() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    await chrome.sidePanel.setOptions({ path: 'sidepanel.html', enabled: true });
    // Undo the per-tab popup and panel settings older versions left on open tabs.
    for (const t of await chrome.tabs.query({})) {
      await chrome.action.setPopup({ tabId: t.id, popup: '' }).catch(() => {});
      await chrome.sidePanel.setOptions({ tabId: t.id, path: 'sidepanel.html', enabled: true }).catch(() => {});
    }
  } catch { /* best effort */ }
}
panelEverywhere();

/* --- alarms + messages from the panel ------------------------------------ */

chrome.alarms.onAlarm.addListener((a) => { if (a.name === DICE_ALARM) diceTick('alarm'); });

async function diceEnsureAlarm() {
  await diceReady;
  if (diceState.blocked || !(await diceEnabled())) return;
  const a = await chrome.alarms.get(DICE_ALARM);
  // A reload clears alarms: keep the planned time if it is still ahead.
  const at = Number(diceState.nextAt) || 0;
  if (!a) await chrome.alarms.create(DICE_ALARM, at > Date.now() + 60000 ? { when: at } : { delayInMinutes: 1 });
}
chrome.runtime.onInstalled.addListener(diceEnsureAlarm);
chrome.runtime.onStartup.addListener(diceEnsureAlarm);

chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('DICE_')) return undefined;
  const reply = (p) => { p.then(sendResponse, (e) => sendResponse({ ok: false, error: String(e.message || e) })); return true; };

  if (msg.type === 'DICE_GET_STATE') {
    return reply((async () => {
      await diceReady;
      const opts = await getOpts();
      return { ok: true, state: { ...diceState }, enabled: await diceEnabled(), serverUrl: opts.serverUrl };
    })());
  }
  if (msg.type === 'DICE_RUN_NOW') { diceTick('manual'); sendResponse({ ok: true }); return undefined; }
  if (msg.type === 'DICE_SET_ENABLED') {
    return reply((async () => {
      await chrome.storage.sync.set({ diceEnabled: !!msg.enabled });
      if (msg.enabled) { diceSet({ blocked: false, phase: 'idle', error: null, message: 'Resumed' }); await chrome.alarms.create(DICE_ALARM, { delayInMinutes: 0.1 }); }
      else { await chrome.alarms.clear(DICE_ALARM); diceSet({ phase: 'paused', message: 'Paused', nextAt: null }); }
      return { ok: true };
    })());
  }
  if (msg.type === 'DICE_API') {
    return reply((async () => {
      const opts = await getOpts();
      const init = { method: msg.method || 'GET' };
      if (msg.body !== undefined) init.body = JSON.stringify(msg.body);
      return server(opts, msg.path, init);
    })());
  }
  if (msg.type === 'DICE_OPEN') { chrome.tabs.create({ url: msg.url, active: true }); sendResponse({ ok: true }); return undefined; }
  return undefined;
});

/* ======================================================================
 * JobRight Recommended list and Indeed search (docs/JOBRIGHT-API.md §5,
 * docs/INDEED-API.md). Same shape as the Dice agent: a one-shot alarm every
 * poll_minutes ± jitter during active hours; each run reads pages in your own
 * tab and posts them to the server. If no tab of that site is open, one is
 * opened in the background and closed after the run. Anything that looks like
 * a block stops that site until you press Run (or Resume) in the panel.
 * ==================================================================== */

const SITE_STATES = {};   // key -> live state, so auto-reload can wait for a run to end

function makeSite({ key, label, alarm, enabledKey, urls, ping, openUrl, firstDelay, run }) {
  const st = { running: false, phase: 'idle', message: '', error: null, stopped: false, lastRun: null, nextAt: null };
  SITE_STATES[key] = st;
  const ready = chrome.storage.local.get({ [`${key}State`]: null }).then((d) => {
    if (d[`${key}State`]) Object.assign(st, d[`${key}State`], { running: false });
  });
  const set = (patch) => {
    Object.assign(st, patch);
    chrome.storage.local.set({ [`${key}State`]: { ...st } });
    chrome.runtime.sendMessage({ type: 'SITE_STATE_CHANGED', site: key, state: { ...st } }).catch(() => {});
  };
  const enabled = async () => (await chrome.storage.sync.get({ [enabledKey]: true }))[enabledKey];
  const schedule = async (poll, minutes) => {
    const m = minutes ?? Math.max(5, poll.pollMinutes + diceRand(-poll.jitterMinutes, poll.jitterMinutes));
    await chrome.alarms.create(alarm, { delayInMinutes: m });
    set({ nextAt: Date.now() + m * 60000 });
  };

  /** A tab of this site with our content script live: { tabId, opened } or null. */
  async function tab() {
    for (const t of await chrome.tabs.query({ url: urls })) {
      try { const r = await chrome.tabs.sendMessage(t.id, { type: ping }); if (r && r.ok) return { tabId: t.id, opened: false }; } catch { /* not live */ }
    }
    const t = await chrome.tabs.create({ url: openUrl, active: false });
    for (let i = 0; i < 40; i++) {
      await diceSleep(500);
      try { const r = await chrome.tabs.sendMessage(t.id, { type: ping }); if (r && r.ok) return { tabId: t.id, opened: true }; } catch { /* loading */ }
    }
    chrome.tabs.remove(t.id).catch(() => {});
    return null;
  }

  async function tick(trigger) {
    await ready;
    if (st.running) return;
    const opts = await getOpts();
    let poll;
    try { ({ poll } = await server(opts, `/api/${key}/config`)); }
    catch (e) { set({ phase: 'error', error: e.message, message: e.message }); await chrome.alarms.create(alarm, { delayInMinutes: 10 }); return; }
    if (trigger !== 'manual') {
      if (!poll.enabled || !(await enabled())) { set({ phase: 'paused', message: 'Paused', nextAt: null }); return; }
      if (st.stopped) { set({ phase: 'stopped' }); return; }
      if (!inActiveHours(poll)) { set({ phase: 'off-hours', message: `Sleeping outside ${poll.activeHours[0]}:00–${poll.activeHours[1]}:00` }); await schedule(poll); return; }
    }
    const r = { trigger, startedAt: new Date().toISOString(), searches: 0, pages: 0, found: 0, newJobs: 0, details: 0, matched: 0, error: null };
    set({ running: true, phase: 'search', error: null, stopped: false, message: `Opening ${label}…` });
    let t = null, stop = false, summary = '', wait = 0;
    try {
      t = await tab();
      if (!t) throw Object.assign(new Error(`${label} did not load. Are you signed in?`), { stop: true });
      summary = await run({ tabId: t.tabId, poll, opts, r, say: (message) => set({ message }) });
    } catch (e) {
      r.error = String((e && e.message) || e);
      stop = !!(e && e.stop);
      wait = (e && e.waitMinutes) || 0;
    }
    if (t && t.opened) chrome.tabs.remove(t.tabId).catch(() => {});
    r.finishedAt = new Date().toISOString();
    await server(opts, `/api/${key}/poll-run`, { method: 'POST', body: JSON.stringify(r) }).catch(() => {});
    // Rate limits in a row: wait 1x, 2x, … the given time, and stop at MAX_WAITS.
    const waits = wait ? (st.waits || 0) + 1 : 0;
    if (wait && waits >= MAX_WAITS) { stop = true; r.error += ` ${waits} times in a row; stopped.`; }
    const waitMin = wait && !stop ? wait * waits : 0;
    set({
      running: false, lastRun: r, error: r.error, stopped: stop, waits,
      phase: r.error ? (stop ? 'stopped' : waitMin ? 'waiting' : 'error') : 'idle',
      message: waitMin ? `${r.error} Trying again in ${waitMin >= 60 ? `${Math.round(waitMin / 6) / 10} h` : `${waitMin} min`}.`
        : r.error || `Last run: ${r.found} seen · ${r.newJobs} new · ${r.matched} matched${summary}`,
    });
    if (stop) { await chrome.alarms.clear(alarm); set({ nextAt: null }); }
    else if (waitMin) await schedule(poll, waitMin);
    else if (await enabled()) await schedule(poll);
    chrome.runtime.sendMessage({ type: 'DICE_UPDATED' }).catch(() => {});
  }

  chrome.alarms.onAlarm.addListener((a) => { if (a.name === alarm) tick('alarm'); });
  const ensure = async () => {
    await ready;
    // Before 1.5.1 a rate limit (HTTP 429) stopped the site; now it waits. Turn such a stop into a wait.
    if (st.stopped && /HTTP 429/.test(st.error || '') && !/in a row/.test(st.error || '')) {
      const at = Math.max(Date.now() + 60000, Date.parse((st.lastRun && st.lastRun.finishedAt) || 0) + 120 * 60000);
      set({ stopped: false, waits: 1, phase: 'waiting', message: `${st.error.replace(/ Stopped; press Run later\./, '')} Trying again at ${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`, nextAt: at });
      await chrome.alarms.create(alarm, { when: at });
      return;
    }
    if (st.stopped || !(await enabled())) return;
    // A reload clears alarms. Keep the time already planned (a 429 wait above all) instead of running at once.
    if (!(await chrome.alarms.get(alarm))) {
      const at = Number(st.nextAt) || 0;
      await chrome.alarms.create(alarm, at > Date.now() + 60000 ? { when: at } : { delayInMinutes: firstDelay });
    }
  };
  chrome.runtime.onInstalled.addListener(ensure);
  chrome.runtime.onStartup.addListener(ensure);

  chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
    if (!msg || msg.site !== key) return undefined;
    if (msg.type === 'SITE_GET_STATE') { ready.then(async () => sendResponse({ ok: true, state: { ...st }, enabled: await enabled() })); return true; }
    if (msg.type === 'SITE_RUN_NOW') { tick('manual'); sendResponse({ ok: true }); return undefined; }
    if (msg.type === 'SITE_SET_ENABLED') {
      (async () => {
        await chrome.storage.sync.set({ [enabledKey]: !!msg.enabled });
        if (msg.enabled) { set({ stopped: false, phase: 'idle', error: null, message: 'Resumed' }); await chrome.alarms.create(alarm, { delayInMinutes: 0.1 }); }
        else { await chrome.alarms.clear(alarm); set({ phase: 'paused', message: 'Paused', nextAt: null }); }
        sendResponse({ ok: true });
      })();
      return true;
    }
    return undefined;
  });
}

const blockErr = (msg) => Object.assign(new Error(msg), { stop: true });
/** A site asked us to slow down: try again in `minutes` (doubling each time), stop after 3 in a row. */
const waitErr = (msg, minutes) => Object.assign(new Error(msg), { waitMinutes: minutes });
const MAX_WAITS = 3;

/*
 * Referrals (lib/referrals.js): read the people JobRight lists on your newest
 * applied jobs, look up the work email of the few the server picks (JobRight
 * charges credits per lookup, so the server caps how many), then have the
 * server draft the referral emails. LinkedIn itself is never touched.
 */
async function referralStep({ tabId, poll, opts, say }) {
  const ref = poll.referrals;
  say('Reading people on your applied jobs…');
  const scan = await chrome.tabs.sendMessage(tabId, { type: 'HARVEST_SCAN_JOBS', sourceList: 'applied', maxPages: ref.applied_pages || 2 });
  if (!scan || !scan.ok) throw new Error((scan && scan.error) || 'applied list read failed');
  await server(opts, '/api/ingest', { method: 'POST', body: JSON.stringify({ jobs: scan.jobs }) });
  const { contacts = [] } = await server(opts, `/api/referrals/lookups?limit=${ref.lookups_per_run ?? 30}`);
  let found = 0;
  for (let i = 0; i < contacts.length; i += 5) {
    say(`Looking up work emails · ${i + 1}–${Math.min(i + 5, contacts.length)} of ${contacts.length}`);
    const chunk = contacts.slice(i, i + 5).map((c) => c.linkedinUrl);
    const res = await chrome.tabs.sendMessage(tabId, { type: 'HARVEST_LOOKUP_EMAILS', urls: chunk, delayMs: opts.delayMs || 1200 });
    if (!res || !res.ok) throw new Error((res && res.error) || 'email lookup failed');
    const rec = await server(opts, '/api/contacts/email', { method: 'POST', body: JSON.stringify({ results: res.results }) });
    found += rec.found || 0;
  }
  const d = await server(opts, '/api/referrals/draft', { method: 'POST', body: '{}' });
  return ` · referrals: ${contacts.length} looked up, ${found} emails, ${d.drafted || 0} drafted`;
}

makeSite({
  key: 'jobright', label: 'JobRight', alarm: 'jobright-tick', enabledKey: 'jobrightEnabled', firstDelay: 2,
  urls: ['https://jobright.ai/*', 'https://*.jobright.ai/*'], ping: 'HARVEST_PING', openUrl: 'https://jobright.ai/jobs/applied',
  async run({ tabId, poll, opts, r, say }) {
    let diceNew = 0;
    for (let page = 0; page < poll.maxPages; page++) {
      say(`Reading your JobRight recommendations · page ${page + 1}`);
      const res = await chrome.tabs.sendMessage(tabId, { type: 'HARVEST_RECOMMEND_PAGE', position: page * 20 });
      if (!res) throw new Error('The JobRight tab stopped answering (closed or reloaded?)');
      if (!res.ok) throw blockErr(res.error);
      const ing = await server(opts, '/api/jobright/recommend', { method: 'POST', body: JSON.stringify({ items: res.items }) });
      r.pages++; r.found += ing.found; r.newJobs += ing.new + ing.diceNew; r.matched += ing.matched; diceNew += ing.diceNew;
      if (res.items.length < 20) break;
      await diceSleep(diceRand(poll.pageDelayMs[0], poll.pageDelayMs[1]));
    }
    r.details = diceNew; // Dice posts handed to the Dice agent
    let summary = diceNew ? ` · ${diceNew} Dice posts sent to the Dice agent` : '';
    if (poll.referrals && poll.referrals.enabled) {
      try { summary += await referralStep({ tabId, poll, opts, say }); }
      catch (e) { summary += ` · referrals: ${String((e && e.message) || e)}`; }
    }
    return summary;
  },
});

makeSite({
  key: 'indeed', label: 'Indeed', alarm: 'indeed-tick', enabledKey: 'indeedEnabled', firstDelay: 4,
  urls: ['https://www.indeed.com/*'], ping: 'INDEED_PING', openUrl: 'https://www.indeed.com/',
  async run({ tabId, poll, opts, r, say }) {
    const fetchPage = async (path) => {
      const res = await chrome.tabs.sendMessage(tabId, { type: 'INDEED_FETCH', path });
      if (!res) throw new Error('The Indeed tab stopped answering (closed or reloaded?)');
      return res;
    };
    // HTTP 429 is Indeed asking us to slow down: wait and try again (makeSite stops after the third in a row).
    const fail = (res) => (res.status === 429 ? waitErr(res.error, poll.rateLimitWaitMinutes || 120) : res.block ? blockErr(res.error) : new Error(res.error));
    for (const s of poll.searches) {
      r.searches++;
      let path = s.path, page = 1;
      while (path) {
        say(`Searching “${s.name}”${page > 1 ? ` · page ${page}` : ''}${poll.batch ? ` (batch ${poll.batch})` : ''}`);
        const res = await fetchPage(path);
        if (!res.ok) throw fail(res);
        const ing = await server(opts, '/api/indeed/search-result', { method: 'POST', body: JSON.stringify({ search: s.name, page, html: res.text }) });
        if (!ing.ok) throw ing.block ? blockErr(ing.error) : new Error(ing.error);
        r.pages++; r.found += ing.found; r.newJobs += ing.new;
        path = ing.nextPath; page++;
        await diceSleep(diceRand(poll.pageDelayMs[0], poll.pageDelayMs[1]));
      }
    }
    const { jks = [] } = await server(opts, `/api/indeed/pending-details?limit=${poll.maxDetailsPerTick}`);
    for (let i = 0; i < jks.length; i++) {
      say(`Reading new job ${i + 1} of ${jks.length}…`);
      await diceSleep(diceRand(poll.detailDelayMs[0], poll.detailDelayMs[1]));
      const res = await fetchPage(`/viewjob?jk=${jks[i]}`);
      if (!res.ok && !res.gone) throw fail(res);
      const d = await server(opts, '/api/indeed/detail', { method: 'POST', body: JSON.stringify({ jk: jks[i], html: res.ok ? res.text : '' }) });
      r.details++;
      if (d.status === 'shortlisted') r.matched++;
    }
    return '';
  },
});

/* ======================================================================
 * Auto-reload, as in live-odds-scanner and the MyOdds collector.
 *
 * The server watches extension/ and serves the newest file time at
 * GET /api/reload. When that moves past the stamp this copy loaded with, wait
 * for any Dice / JobRight / Indeed run (or Applied sync) to finish, refresh
 * the dice.com, jobright.ai and indeed.com tabs so they get the new content
 * scripts, and reload. Checked every 5 s while the worker is awake and by a
 * 1-minute alarm that wakes it; the stamp seen is kept in storage, so a change
 * made while the worker slept is still caught. After 15 min of waiting on a
 * run that never ends, it reloads anyway.
 * ==================================================================== */

const RELOAD_ALARM = 'auto-reload';
let reloadWaitingSince = 0;
let reloadChecking = false;

const anyRunInProgress = () => state.running || diceState.running || Object.values(SITE_STATES).some((s) => s.running);

async function checkReload() {
  if (reloadChecking) return;
  reloadChecking = true;
  try {
    const { serverUrl } = await getOpts();
    let stamp;
    try {
      const r = await fetch(`${serverUrl}/api/reload`, { signal: AbortSignal.timeout(3000) });
      stamp = (await r.json()).reload;
    } catch { return; }   // server not running
    if (!stamp) return;
    const { reloadSeen } = await chrome.storage.local.get('reloadSeen');
    // First check since install / reload: this copy is the code on disk.
    if (!reloadSeen) { await chrome.storage.local.set({ reloadSeen: stamp }); return; }
    if (stamp <= reloadSeen) { reloadWaitingSince = 0; return; }
    if (anyRunInProgress()) {
      if (!reloadWaitingSince) { reloadWaitingSince = Date.now(); console.log('[Job Agent] new code: reloading when this run ends'); }
      if (Date.now() - reloadWaitingSince < 15 * 60000) return;
    }
    console.log('[Job Agent] new extension code: reloading');
    await chrome.storage.local.set({ reloadSeen: stamp });   // the reloaded copy must not reload again for this stamp
    chrome.runtime.reload();   // the new copy refreshes the site tabs (refreshDeadSiteTabs)
  } finally {
    reloadChecking = false;
  }
}

/*
 * Chrome doesn't put content scripts into tabs that were already open when the
 * extension loads, and the old copy's scripts die with it. So after an install
 * or reload, refresh each site tab whose script doesn't answer. (Before 1.5.4
 * tabs were refreshed just *before* the reload, and a page could pick up the
 * dying copy's script: "No Dice tab" with a dice.com tab open.)
 */
const SITE_PINGS = [
  [['https://www.dice.com/*'], 'DICE_PING'],
  [['https://jobright.ai/*', 'https://*.jobright.ai/*'], 'HARVEST_PING'],
  [['https://www.indeed.com/*'], 'INDEED_PING'],
];
async function refreshDeadSiteTabs() {
  for (const [urls, ping] of SITE_PINGS) {
    for (const t of await chrome.tabs.query({ url: urls }).catch(() => [])) {
      if (t.discarded) continue;   // loads fresh when you open it
      try { const r = await chrome.tabs.sendMessage(t.id, { type: ping }); if (r && r.ok) continue; } catch { /* no live script */ }
      chrome.tabs.reload(t.id).catch(() => {});
    }
  }
}

// A fresh install or reload loaded the current code: forget the old stamp, the next check records the new one.
chrome.runtime.onInstalled.addListener(() => { chrome.storage.local.remove('reloadSeen'); refreshDeadSiteTabs(); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === RELOAD_ALARM) checkReload(); });
chrome.alarms.get(RELOAD_ALARM).then((a) => a || chrome.alarms.create(RELOAD_ALARM, { periodInMinutes: 1 }));
setInterval(checkReload, 5000);
checkReload();
