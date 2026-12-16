/*
 * Job Agent · Dice side panel. Everything it shows comes from the local
 * server (through the service worker), so the panel and the roles sheet
 * always agree. Emails are drafted, edited, approved and sent from here;
 * the server does the sending, paced, through Gmail.
 */
const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);
const api = async (path, method = 'GET', body) => {
  const r = await send({ type: 'DICE_API', path, method, body });
  if (r && r.ok === false && r.error) throw new Error(r.error);
  return r;
};

const TABS = [
  ['matches', 'Matches'], ['tosend', 'To send'], ['sent', 'Emailed'], ['low', 'Low score'], ['pending', 'Reading'],
  ['applied', 'Applied'], ['skipped', 'Skipped'], ['all', 'All'],
];
let tab = 'matches';
let serverUrl = 'http://127.0.0.1:8787';
let enabled = true;
let mail = null;               // last /api/mail/status
const finds = new Map();       // jobId -> find-email result shown in the card
const dirty = new Set();       // outreach ids with unsaved edits

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
const clock = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

function pay(c) {
  if (c.payMax == null) return c.salary || '';
  const f = (n) => (c.payUnit === 'year' ? `$${Math.round(n / 1000)}k` : `$${n}`);
  const range = c.payMin != null && c.payMin !== c.payMax ? `${f(c.payMin)}–${f(c.payMax)}` : f(c.payMax);
  return `${range}${c.payUnit === 'hour' ? '/hr' : c.payUnit === 'year' ? '/yr' : ''}`;
}

const W2 = { yes: 'W2 ok', no: 'C2C only', fulltime: 'Full-time', unknown: '' };
const REASONS = {
  title: 'title not in your list', excluded_company: 'excluded company', location: 'not Seattle area, West Coast or remote',
  pay_below_floor: 'pay below floor', no_w2: 'no W2 (C2C/1099 only)', excluded_client: 'excluded end client',
  detail_unparsed: 'job page unreadable', manual: 'skipped by you',
  duplicate: 'same company + title already listed', applied_before: 'you applied to this role before',
};
const reason = (r) => (r === 'clearance:flag' ? 'clearance (JobRight says so)' : r.startsWith('clearance:') ? `clearance (${r.slice(10)})` : REASONS[r] || r);

/* ----------------------------------------------------------- poll state */

const PILL = {
  idle: ['Watching', 'ok'], search: ['Searching', 'busy'], detail: ['Reading jobs', 'busy'],
  paused: ['Paused', 'warn'], 'off-hours': ['Sleeping', 'warn'], 'no-tab': ['Dice not loading', 'warn'],
  blocked: ['Stopped', 'bad'], error: ['Error', 'bad'],
};

function paintState(s) {
  const [label, cls] = PILL[s.phase] || ['Idle', ''];
  $('pill').textContent = label;
  $('pill').className = `pill ${cls}`;
  let next = '';
  if (s.nextAt && !s.running && s.phase !== 'paused' && s.phase !== 'blocked') {
    const m = Math.max(0, Math.round((s.nextAt - Date.now()) / 60000));
    next = ` · next check in ${m} min`;
  }
  $('msg').textContent = `Dice: ${s.message || ''}${next}`;
  $('msg').title = $('msg').textContent;
  const b = $('banner');
  if (s.phase === 'blocked' || (s.phase === 'error' && s.error)) {
    b.textContent = s.phase === 'blocked'
      ? `Polling stopped: ${s.error}. Check Dice in this tab, then press Run now (or Resume).`
      : s.error;
    b.classList.add('show');
  } else b.classList.remove('show');
  $('run').disabled = !!s.running;
  $('run').textContent = s.running ? 'Running…' : 'Run now';
}

/* -------------------------------------------- JobRight + Indeed status */

const siteOn = {};
function paintSite(site, s, on) {
  const bar = document.querySelector(`.jrbar[data-site="${site}"]`);
  if (!bar || !s) return;
  if (on !== undefined) siteOn[site] = on;
  bar.querySelector('[data-toggle]').textContent = siteOn[site] === false ? 'Resume' : 'Pause';
  bar.querySelector('[data-run]').disabled = !!s.running;
  let next = '';
  if (s.nextAt && !s.running && !['paused', 'stopped'].includes(s.phase)) next = ` · next in ${Math.max(0, Math.round((s.nextAt - Date.now()) / 60000))} min`;
  const text = s.phase === 'stopped' ? `Stopped: ${s.error} Press Run when it's fine.` : (s.message || 'Waiting for the first check') + next;
  const msg = bar.querySelector('.msg');
  msg.textContent = text;
  msg.title = text;
  msg.style.color = ['stopped', 'error'].includes(s.phase) ? 'var(--bad)' : s.phase === 'waiting' ? 'var(--warn, #b45309)' : '';
}
async function refreshSites() {
  for (const site of ['jobright', 'indeed']) {
    const r = await send({ type: 'SITE_GET_STATE', site });
    if (r && r.ok) paintSite(site, r.state, r.enabled);
  }
}

async function refreshState() {
  const r = await send({ type: 'DICE_GET_STATE' });
  if (!r || !r.ok) return;
  serverUrl = r.serverUrl;
  enabled = r.enabled;
  $('toggle').textContent = enabled ? 'Pause' : 'Resume';
  paintState(r.state);
}

/* ------------------------------------------------------------ mail state */

function paintMail(m) {
  mail = m;
  const g = $('gmail');
  if (!m.clientConfigured) { g.textContent = 'Gmail: set up ↗'; g.className = 'pill warn'; g.dataset.open = `${serverUrl}/settings#gmail`; }
  else if (!m.connected) { g.textContent = 'Connect Gmail ↗'; g.className = 'pill warn'; g.dataset.open = `${serverUrl}/oauth/google/start`; }
  else { g.textContent = `✓ ${m.account}`; g.className = 'pill ok'; delete g.dataset.open; }
  g.style.cursor = g.dataset.open ? 'pointer' : 'default';
  for (const b of document.querySelectorAll('[data-mode]')) b.classList.toggle('on', b.dataset.mode === m.mode);
  $('mailpause').textContent = m.paused ? 'Resume sending' : 'Pause sending';

  let line;
  if (!m.connected) line = 'Emails are drafted here; connect Gmail to send them.';
  else if (m.paused) line = `Sending paused${m.pauseReason ? `: ${m.pauseReason}` : ''}`;
  else {
    const parts = [`Sent today ${m.sentToday}/${m.cap}`];
    if (m.queued) parts.push(`${m.queued} queued`);
    if (m.drafted) parts.push(`${m.drafted} to review`);
    if (m.failed) parts.push(`${m.failed} failed`);
    if (!m.inWindow) parts.push(`sends ${m.nextWindowAt ? clock(m.nextWindowAt) : 'later'} (weekdays ${m.window.hours[0]}–${m.window.hours[1]} PT)`);
    else if (m.sentToday >= m.cap) parts.push('daily cap reached');
    else if (m.queued || m.mode === 'auto') parts.push(m.nextSendAt > Date.now() + 30000 ? `next ≈ ${clock(m.nextSendAt)}` : 'sending now');
    line = parts.join(' · ');
  }
  if (m.lastError && !m.paused) line += ` · last error: ${m.lastError}`;
  $('mailmsg').textContent = line;
  $('mailmsg').title = line;
}

async function refreshMail() {
  try { paintMail(await api('/api/mail/status')); } catch { /* server down: list shows the hint */ }
}

/* ------------------------------------------------------------------ data */

async function refreshStats() {
  try {
    const s = await api('/api/dice/stats');
    $('k-pulled').textContent = s.today.pulled;
    $('k-matched').textContent = s.today.matched;
    $('k-email').textContent = s.today.withEmail;
    $('k-sent').textContent = s.today.emailsSent;
    $('k-replies').textContent = s.today.replies;
  } catch (e) {
    $('msg').textContent = `Job Agent server not reachable at ${serverUrl}. Start it: cd job-agent && npm start`;
  }
}

const SOURCE_TAG = {
  dice_other_post: '<span class="tag other" title="Found on another of this recruiter\'s Dice posts">from their other post</span>',
  pattern: '<span class="tag guess" title="Guessed from colleagues\' address format; not confirmed. Auto never sends to these.">guessed</span>',
};

function applyLine(c) {
  if (!c.applyUrl) return '';
  const eff = c.applyEffort === 'quick' ? '<span class="tag quick">quick form</span>' : c.applyEffort === 'account' ? '<span class="tag account">needs an account</span>' : '';
  return `Apply: <a href="#" data-open="${esc(c.applyUrl)}">${esc(c.applySite || 'company site')} ↗</a>${eff}`;
}

const SOURCE = { jobright: ['JobRight', 'jr'], indeed: ['Indeed', 'in'] };

function contactBlock(c) {
  if (!c.detailFetched) return '';
  if (c.source !== 'dice') return c.applyUrl ? `<div class="contact">${applyLine(c)}<br><span class="muted">no recruiter or email on ${SOURCE[c.source][0]} posts</span></div>` : '';
  const who = c.recruiter
    ? `${c.recruiterUrl ? `<a href="#" data-open="${esc(c.recruiterUrl)}">${esc(c.recruiter)}</a>` : esc(c.recruiter)}${c.recruiterTitle ? `, ${esc(c.recruiterTitle)}` : ''}`
    : '<span class="muted">no named recruiter</span>';
  let mailLine;
  if (c.email) {
    mailLine = `✉ ${esc(c.email)}<span class="tag ${esc(c.emailKind)}">${c.emailKind === 'person' ? 'person' : c.emailKind === 'ats' ? 'ATS inbox' : 'shared inbox'}</span>`;
  } else if (c.recruiterEmail) {
    mailLine = `✉ ${esc(c.recruiterEmail)}${SOURCE_TAG[c.recruiterEmailSource] || ''}`;
  } else {
    mailLine = '<span class="muted">no email on this post</span>';
  }
  const phone = c.phone ? ` · ☎ ${esc(c.phone)}` : '';
  const apply = c.applyUrl ? `<br>${applyLine(c)}` : '';
  return `<div class="contact">${who}<br>${mailLine}${phone}${apply}</div>`;
}

function editor(o) {
  const warns = (o.warnings || []).map((w) => `<div class="warn">⚠ ${esc(w.text)}</div>`).join('');
  const err = o.error ? `<div class="err">${esc(o.error)}</div>` : '';
  return `<div class="editor" data-editor="${o.id}">
    ${warns}${err}
    <label>To</label><input data-f="to" value="${esc(o.to)}">
    <label>Subject</label><input data-f="subject" value="${esc(o.subject)}">
    <label>Message (your resume PDF is attached)</label><textarea data-f="body">${esc(o.body)}</textarea>
    <div class="actions">
      <button class="primary" data-act="approve" data-id="${o.id}">${o.status === 'failed' ? 'Retry' : 'Approve'}</button>
      <button data-act="save" data-id="${o.id}">Save</button>
      <button data-act="test" data-id="${o.id}" title="Sends this exact email to your own inbox">Send test to me</button>
      <button data-act="discard" data-id="${o.id}">Discard</button>
    </div>
  </div>`;
}

function outreachBlock(c) {
  const o = c.outreach;
  if (!o) return '';
  if (o.status === 'drafted' || o.status === 'failed') return editor(o);
  if (o.status === 'approved') {
    const when = !mail ? '' : !mail.connected ? ' (connect Gmail to send)' : mail.paused ? ' (sending paused)'
      : !mail.inWindow ? ` · sends ${mail.nextWindowAt ? clock(mail.nextWindowAt) : 'later'}` : '';
    return `<div class="editor"><div class="ok">⏳ Queued${o.mode === 'auto' ? ' by Auto' : ''}${esc(when)}: “${esc(o.subject)}” → ${esc(o.to)}</div>
      <div class="actions"><button data-act="unapprove" data-id="${o.id}">Unqueue to edit</button><button data-act="discard" data-id="${o.id}">Discard</button></div></div>`;
  }
  if (o.status === 'sending') return '<div class="editor"><div class="ok">Sending…</div></div>';
  const gm = o.threadId && mail?.account ? ` · <a href="#" data-open="https://mail.google.com/mail/?authuser=${encodeURIComponent(mail.account)}#all/${esc(o.threadId)}">open in Gmail</a>` : '';
  if (o.status === 'replied') return `<div class="editor"><div class="ok">💬 Replied ${esc(ago(c.repliedAt))}${gm}</div></div>`;
  if (o.status === 'bounced') return `<div class="editor"><div class="err">Bounced: ${esc(o.to)} doesn't exist${gm}</div></div>`;
  return `<div class="editor"><div class="ok">✓ Emailed ${esc(ago(c.sentAt))}${o.mode === 'manual' ? ' (by you)' : o.mode === 'auto' ? ' by Auto' : ''} → ${esc(o.to || '')}${gm}</div></div>`;
}

function finderBlock(c) {
  const f = finds.get(c.jobId);
  if (!f) return '';
  if (f.loading) return '<div class="finder muted">Looking…</div>';
  if (f.error) return `<div class="finder err">${esc(f.error)}</div>`;
  let head;
  if (f.email) head = `<div class="ok">Found: ${esc(f.email)}${SOURCE_TAG[f.source] || ''}</div>`;
  else {
    const why = f.guess && f.guess.why ? ` (${esc(f.guess.why)})` : '';
    head = `<div class="muted">No address found automatically${why}.${f.pendingDiceLookup ? ' The next Dice check also looks at this recruiter\'s other posts.' : ''}</div>`;
  }
  const links = (f.google || []).map((g) => `<a href="#" data-open="${esc(g.url)}">🔎 Google: ${esc(g.label)}</a>`).join('');
  return `<div class="finder">${head}${links ? `<div class="muted" style="margin-top:4px">Search yourself, then paste an address into the draft:</div>${links}` : ''}</div>`;
}

function sourceLine(c) {
  const applied = c.status === 'applied' ? '<span class="tag quick">applied</span>' : '';
  if (c.source === 'jobright') return `<div class="line"><span class="tag jr" title="From your JobRight Recommended list; JobRight's own match score">JobRight${c.jobrightScore != null ? ` ${c.jobrightScore}%` : ''}</span>${applied}</div>`;
  if (c.source === 'indeed') return `<div class="line"><span class="tag in" title="From an Indeed search">Indeed</span>${applied}</div>`;
  const jr = c.jobrightUrl ? '<span class="tag jr" title="JobRight recommended this Dice post too">also on JobRight</span>' : '';
  return jr || applied ? `<div class="line">${jr}${applied}</div>` : '';
}

function card(c) {
  const sc = c.score == null ? '<div class="score na">–</div>'
    : `<div class="score ${c.score < 60 ? 'mid' : ''}">${c.score}</div>`;
  const where = [c.location, c.workplace, c.relocation ? 'relocation' : ''].filter(Boolean).join(' · ');
  const terms = [c.employment, W2[c.w2] || '', c.contractTerm, pay(c)].filter(Boolean).join(' · ');
  const skills = (c.matchedSkills || []).slice(0, 10).map((s) => `<span class="skill">${esc(s)}</span>`).join('');
  const reasons = c.status === 'skipped' && c.skipReasons.length
    ? `<div class="reasons">Skipped: ${c.skipReasons.map(reason).map(esc).join(', ')}</div>` : '';
  const dup = c.clusterSize > 1
    ? `<div class="line" style="color:var(--warn)">⧉ Same role posted ${c.clusterSize}× by different posters: contact only one</div>` : '';

  const target = c.email || c.recruiterEmail;
  const o = c.outreach;
  const acts = [`<button data-open="${esc(c.url)}">Open job</button>`];
  if (!o && target && c.status !== 'skipped' && c.detailFetched) acts.unshift(`<button class="primary" data-act="draft" data-job="${esc(c.jobId)}">Draft email</button>`);
  if (!o && !c.email && c.detailFetched && c.source === 'dice') acts.push(`<button data-act="find" data-job="${esc(c.jobId)}">Find email</button>`);
  if (c.applyUrl) acts.push(`<button data-open="${esc(c.applyUrl)}">Apply on ${esc(c.applySite || 'site')} ↗</button>`);
  if (c.easyApplyUrl && !c.emailSent && !o) acts.push(`<button data-open="${esc(c.easyApplyUrl)}" title="Applies through Dice with your Dice profile. It lands in the same inbox as an email, so do one or the other.">Easy Apply on Dice ↗</button>`);
  if (target && !o) acts.push(`<button data-copy="${esc(target)}">Copy email</button>`);
  if (target && !o) acts.push(`<button data-sent="${esc(c.jobId)}" title="You emailed them yourself">Mark emailed</button>`);
  if (o && o.mode === 'manual' && o.status === 'sent') acts.push(`<button data-unsent="${esc(c.jobId)}">Undo emailed</button>`);
  if (!o && !['applied', 'skipped', 'discovered'].includes(c.status)) acts.push(`<button data-status="applied" data-job="${esc(c.jobId)}" title="You applied (company site, Indeed, JobRight)">Mark applied</button>`);
  if (c.jobrightUrl && c.source === 'dice') acts.push(`<button data-open="${esc(c.jobrightUrl)}">JobRight ↗</button>`);
  if (c.status === 'skipped' || c.status === 'applied') acts.push(`<button data-status="shortlisted" data-job="${esc(c.jobId)}">${c.status === 'applied' ? 'Not applied' : 'Restore'}</button>`);
  else if (!o || ['drafted', 'failed'].includes(o.status)) acts.push(`<button data-status="skipped" data-job="${esc(c.jobId)}">Skip</button>`);

  return `<div class="card ${c.clusterSize > 1 && c.clusterId !== c.jobId ? 'dup' : ''}">
    <div class="top">${sc}
      <div class="grow">
        <a class="title" data-open="${esc(c.url)}">${esc(c.title)}</a>
        ${sourceLine(c)}
        <div class="line">${esc(c.company)}${c.agency ? '<span class="tag agency">agency</span>' : ''}${c.endClient ? ` → <b>${esc(c.endClient)}</b>` : ''}</div>
      </div>
      <span class="ago" title="posted ${esc(c.postedAt || '')}">${esc(ago(c.postedAt || c.foundAt))}</span>
    </div>
    <div class="line muted">${esc(where)}</div>
    ${terms ? `<div class="line">${esc(terms)}</div>` : ''}
    ${skills ? `<div class="skills">${skills}</div>` : ''}
    ${dup}${reasons}${contactBlock(c)}
    ${outreachBlock(c)}${finderBlock(c)}
    <div class="actions">${acts.join('')}</div>
  </div>`;
}

const busyEditing = () => dirty.size > 0 || Boolean(document.activeElement && document.activeElement.closest && document.activeElement.closest('.editor'));

async function refreshList({ force = false } = {}) {
  if (!force && busyEditing()) return;
  try {
    const r = await api(`/api/dice/cards?tab=${tab}&limit=150`);
    $('tabs').innerHTML = TABS.map(([k, label]) =>
      `<button class="tab ${k === tab ? 'on' : ''}" data-tab="${k}">${label} ${r.counts[k] ?? ''}</button>`).join('');
    let bar = '';
    if (tab === 'matches' && r.cards.some((c) => (c.email || c.recruiterEmail) && !c.outreach)) bar = '<div class="bar"><button data-act="draft-all">Draft emails for all matches with an address</button></div>';
    if (tab === 'tosend' && r.cards.some((c) => c.outreach && c.outreach.status === 'drafted')) bar = '<div class="bar"><button class="primary" data-act="approve-all">Approve all drafts</button><span class="muted">each is checked again first</span></div>';
    const empty = {
      matches: 'No new matches yet. The agent checks Dice every ~20 minutes; press Run now to check immediately.',
      tosend: 'Nothing waiting. Press “Draft email” on a match to start one.',
    }[tab] || 'Nothing here.';
    $('list').innerHTML = bar + (r.cards.length ? r.cards.map(card).join('') : `<div class="empty">${empty}</div>`);
  } catch (e) {
    $('list').innerHTML = `<div class="empty">Can't reach the Job Agent server.<br><br>In Terminal: <code>cd ~/workspace/resumes/job-agent && npm start</code></div>`;
  }
}

async function refreshSearches() {
  try {
    const { searches } = await api('/api/dice/config');
    $('searches').innerHTML = searches.map((s) => `
      <label class="search"><input type="checkbox" data-search="${s.id}" ${s.enabled ? 'checked' : ''}>
        <span class="q">${esc(s.name)} <span class="muted">· ${esc(s.query)} · ${esc(s.location || 'anywhere')}</span></span>
        <span class="muted">${s.lastRunAt ? esc(ago(s.lastRunAt)) : 'never'}</span></label>`).join('');
  } catch { /* server down; the list shows the hint */ }
}

const refreshAll = () => Promise.all([refreshState(), refreshStats(), refreshMail().then(() => refreshList({ force: true }))]);

/* ---------------------------------------------------------------- events */

function editorValues(id) {
  const box = document.querySelector(`[data-editor="${id}"]`);
  if (!box) return null;
  const v = (f) => box.querySelector(`[data-f="${f}"]`).value;
  return { to: v('to'), subject: v('subject'), body: v('body') };
}

function flash(btn, text) {
  const old = btn.textContent; btn.textContent = text; btn.disabled = true;
  setTimeout(() => { btn.textContent = old; btn.disabled = false; }, 1800);
}

function showError(e) {
  const b = $('banner');
  b.textContent = e.message || String(e);
  b.classList.add('show');
  setTimeout(() => b.classList.remove('show'), 8000);
}

async function act(t) {
  const a = t.dataset.act;
  const id = t.dataset.id ? Number(t.dataset.id) : null;
  if (a === 'draft') {
    const r = await api('/api/mail/draft', 'POST', { jobId: t.dataset.job });
    if (!r.ok) throw new Error(`Can't email this one: ${(r.blocks || []).map((b) => b.text).join('; ')}`);
    tab = 'tosend';
  }
  if (a === 'draft-all') {
    const r = await api('/api/mail/draft-all', 'POST', {});
    tab = 'tosend';
    if (r.blocked.length) showError(new Error(`${r.drafted} drafted; ${r.blocked.length} held back (open each card for the reason)`));
  }
  if (a === 'approve-all') {
    const r = await api('/api/mail/approve-all', 'POST', {});
    if (r.blocked.length) showError(new Error(`${r.approved} approved; ${r.blocked.length} blocked: ${r.blocked.map((b) => b.why).join(' | ')}`));
  }
  if (a === 'save' || a === 'approve') {
    await api(`/api/mail/outreach/${id}`, 'PATCH', editorValues(id));
    dirty.delete(id);
    if (a === 'approve') await api(`/api/mail/outreach/${id}/approve`, 'POST', {});
    else flash(t, 'Saved');
  }
  if (a === 'test') {
    await api(`/api/mail/outreach/${id}`, 'PATCH', editorValues(id));
    dirty.delete(id);
    const r = await api(`/api/mail/outreach/${id}/test`, 'POST', {});
    flash(t, `Sent to ${r.sentTo}`);
    return;
  }
  if (a === 'unapprove') await api(`/api/mail/outreach/${id}/unapprove`, 'POST', {});
  if (a === 'discard') { await api(`/api/mail/outreach/${id}/discard`, 'POST', {}); dirty.delete(id); }
  if (a === 'find') {
    finds.set(t.dataset.job, { loading: true });
    await refreshList({ force: true });
    try { finds.set(t.dataset.job, await api(`/api/dice/jobs/${encodeURIComponent(t.dataset.job)}/find-email`, 'POST', {})); }
    catch (e) { finds.set(t.dataset.job, { error: e.message }); }
  }
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  await Promise.all([refreshMail(), refreshStats()]);
  await refreshList({ force: true });
}

document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-tab],[data-open],[data-copy],[data-sent],[data-unsent],[data-status],[data-act],[data-mode]');
  if (!t) return;
  e.preventDefault();
  try {
    if (t.dataset.tab) { tab = t.dataset.tab; return refreshList({ force: true }); }
    if (t.dataset.open) return send({ type: 'DICE_OPEN', url: t.dataset.open });
    if (t.dataset.copy) {
      await navigator.clipboard.writeText(t.dataset.copy);
      return flash(t, 'Copied');
    }
    if (t.dataset.mode) return setMode(t.dataset.mode);
    if (t.dataset.act) return await act(t);
    if (t.dataset.sent) await api(`/api/dice/jobs/${encodeURIComponent(t.dataset.sent)}/mark-sent`, 'POST', { sent: true });
    if (t.dataset.unsent) await api(`/api/dice/jobs/${encodeURIComponent(t.dataset.unsent)}/mark-sent`, 'POST', { sent: false });
    if (t.dataset.status) await api(`/api/dice/jobs/${encodeURIComponent(t.dataset.job)}/status`, 'PATCH', { status: t.dataset.status });
    await Promise.all([refreshList({ force: true }), refreshStats()]);
  } catch (err) { showError(err); }
});

document.addEventListener('input', (e) => {
  const box = e.target.closest('[data-editor]');
  if (box) dirty.add(Number(box.dataset.editor));
});

function setMode(next) {
  if (!mail || next === mail.mode) return;
  if (next === 'review') return api('/api/mail/settings', 'POST', { mode: 'review' }).then(paintMail).catch(showError);
  const c = $('autoconfirm');
  c.innerHTML = `<b>Turn on Auto?</b> It will also email matches on its own: score ≥ the auto minimum, W2 offered, the address from the post itself (a person or an ATS inbox), first poster of a role only, nobody you emailed in the last 14 days, up to ${mail.cap} a day, weekdays ${mail.window.hours[0]}–${mail.window.hours[1]} PT, a few minutes apart. Everything else still waits for you here.
    <div class="actions"><button class="primary" data-act-auto="on">Turn on Auto</button><button data-act-auto="cancel">Cancel</button></div>`;
  c.hidden = false;
}

$('autoconfirm').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act-auto]');
  if (!b) return;
  $('autoconfirm').hidden = true;
  if (b.dataset.actAuto === 'on') {
    try { paintMail(await api('/api/mail/settings', 'POST', { mode: 'auto' })); } catch (err) { showError(err); }
  }
});

$('mailpause').addEventListener('click', async () => {
  try { paintMail(await api('/api/mail/settings', 'POST', { paused: !(mail && mail.paused) })); } catch (err) { showError(err); }
});
$('gmail').addEventListener('click', () => { if ($('gmail').dataset.open) send({ type: 'DICE_OPEN', url: $('gmail').dataset.open }); });

document.addEventListener('change', async (e) => {
  const t = e.target.closest('[data-search]');
  if (!t) return;
  await api(`/api/dice/searches/${t.dataset.search}`, 'PATCH', { enabled: t.checked });
});

$('run').addEventListener('click', () => send({ type: 'DICE_RUN_NOW' }));
for (const bar of document.querySelectorAll('.jrbar')) {
  const site = bar.dataset.site;
  bar.querySelector('[data-run]').addEventListener('click', () => send({ type: 'SITE_RUN_NOW', site }));
  bar.querySelector('[data-toggle]').addEventListener('click', async () => { await send({ type: 'SITE_SET_ENABLED', site, enabled: siteOn[site] === false }); refreshSites(); });
}
$('jrtools').addEventListener('toggle', () => { const f = $('jrtools').querySelector('iframe'); if ($('jrtools').open && !f.src) f.src = f.dataset.src; });
$('toggle').addEventListener('click', async () => { await send({ type: 'DICE_SET_ENABLED', enabled: !enabled }); refreshState(); });
$('sheet').addEventListener('click', () => send({ type: 'DICE_OPEN', url: `${serverUrl}/roles` }));
$('settings').addEventListener('click', () => send({ type: 'DICE_OPEN', url: `${serverUrl}/settings` }));
$('searches-box').addEventListener('toggle', refreshSearches);

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg.type !== 'string') return undefined;
  if (msg.type === 'DICE_STATE_CHANGED') paintState(msg.state);
  if (msg.type === 'SITE_STATE_CHANGED') paintSite(msg.site, msg.state);
  if (msg.type === 'DICE_UPDATED') { refreshStats(); refreshList(); }
  return undefined;
});

refreshAll();
setInterval(refreshState, 30000);
refreshSites();
setInterval(refreshSites, 30000);
setInterval(refreshMail, 30000);
setInterval(() => { refreshStats(); refreshList(); }, 60000);
