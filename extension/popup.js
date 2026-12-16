/* JobRight Assistant — popup controller for both features. */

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
  emailLimit: 25,
  delayMs: 1200,
  chunkSize: 5,
  autoDrafts: true,
  template: 'referral',
};

const DEFAULTS = { ...SKIP_DEFAULTS, ...HARVEST_DEFAULTS };
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* -------------------------------------------------------------------- tabs */

document.querySelectorAll('nav button').forEach((b) => {
  b.addEventListener('click', () => {
    document.querySelectorAll('nav button').forEach((x) => x.classList.remove('on'));
    document.querySelectorAll('section').forEach((x) => x.classList.remove('on'));
    b.classList.add('on');
    $('s-' + b.dataset.tab).classList.add('on');
  });
});

/* ----------------------------------------------------------------- harvest */

const HARVEST_FIELDS = ['serverUrl', 'sourceList', 'emailLimit', 'delayMs', 'template'];

function persistHarvest() {
  const patch = { autoDrafts: $('autoDrafts').checked };
  for (const f of HARVEST_FIELDS) {
    const v = $(f).value;
    patch[f] = (f === 'emailLimit' || f === 'delayMs') ? Number(v) : v;
  }
  $('dash').href = patch.serverUrl;
  chrome.storage.sync.set(patch);
}

function paintSync(s) {
  if (!s) return;
  $('msg').textContent = s.message || (s.running ? 'Working…' : 'Idle.');
  $('n-scan').textContent = s.scanned || 0;
  $('n-look').textContent = s.lookedUp || 0;
  $('n-mail').textContent = s.emailsFound || 0;
  $('n-draft').textContent = s.draftsWritten || 0;
  $('err').style.display = s.error ? 'block' : 'none';
  $('err').textContent = s.error || '';
  $('go').disabled = !!s.running;
  $('go').textContent = s.running ? 'Syncing…' : 'Sync now';
}

$('go').addEventListener('click', async () => {
  persistHarvest();
  $('go').disabled = true;
  await chrome.runtime.sendMessage({ type: 'HARVEST_START_SYNC' });
});

/* ---------------------------------------------------------------- autoskip */

const fmt = (ts) => new Date(ts).toLocaleString(undefined,
  { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function renderSkipLog(events) {
  const ul = $('skipLog');
  if (!events || !events.length) {
    ul.innerHTML = '<li class="hint">Nothing skipped yet.</li>';
    return;
  }
  ul.innerHTML = events.slice(0, 30).map((e) => {
    const who = [e.title, e.company].filter(Boolean).join(' @ ') || '(unknown job)';
    return `<li><div>${esc(who)}</div><div class="t">${fmt(e.ts)} · ${esc(e.action)}</div></li>`;
  }).join('');
}

function pingSkipTab() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || !/jobright\.ai/.test(tab.url || '')) {
      $('skipStatus').textContent = 'Not on jobright.ai';
      return;
    }
    chrome.tabs.sendMessage(tab.id, { type: 'SKIP_PING' }, (res) => {
      if (chrome.runtime.lastError || !res) {
        $('skipStatus').textContent = 'On jobright.ai — reload tab to activate';
        return;
      }
      $('skipStatus').textContent = res.active > 0
        ? `Watching · ${res.active} active task card`
        : 'Watching · no active task card';
    });
  });
}

$('skipEnabled').addEventListener('change', (e) => {
  chrome.storage.sync.set({ skipEnabled: e.target.checked });
  $('dot').style.background = e.target.checked ? '#00f0a0' : '#bbb';
});
$('skipInterval').addEventListener('change', (e) => {
  const secs = Math.min(120, Math.max(1, Number(e.target.value) || 5));
  e.target.value = secs;
  chrome.storage.sync.set({ skipIntervalMs: secs * 1000 });
});
$('skipAutoConfirm').addEventListener('change', (e) => chrome.storage.sync.set({ skipAutoConfirm: e.target.checked }));
$('skipShowBadge').addEventListener('change', (e) => chrome.storage.sync.set({ skipShowBadge: e.target.checked }));

$('savePhrases').addEventListener('click', () => {
  const phrases = $('skipPhrases').value.split('\n').map((s) => s.trim()).filter(Boolean);
  chrome.storage.sync.set({ skipPhrases: phrases.length ? phrases : SKIP_DEFAULTS.skipPhrases }, loadAll);
});
$('resetSkip').addEventListener('click', () => {
  chrome.storage.local.set({ skipCount: 0, skipEvents: [] }, loadAll);
});
$('checkNow').addEventListener('click', () => {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab) return;
    chrome.tabs.sendMessage(tab.id, { type: 'SKIP_CHECK_NOW' }, () => {
      void chrome.runtime.lastError;
      setTimeout(loadAll, 500);
      pingSkipTab();
    });
  });
});

/* ------------------------------------------------------------------- load */

function loadAll() {
  chrome.storage.sync.get(DEFAULTS, (s) => {
    // harvest
    for (const f of HARVEST_FIELDS) $(f).value = s[f];
    $('autoDrafts').checked = !!s.autoDrafts;
    $('dash').href = s.serverUrl;
    // autoskip
    $('skipEnabled').checked = !!s.skipEnabled;
    $('skipInterval').value = Math.round((s.skipIntervalMs || 5000) / 1000);
    $('skipAutoConfirm').checked = !!s.skipAutoConfirm;
    $('skipShowBadge').checked = !!s.skipShowBadge;
    $('skipPhrases').value = (s.skipPhrases || SKIP_DEFAULTS.skipPhrases).join('\n');
    $('dot').style.background = s.skipEnabled ? '#00f0a0' : '#bbb';
  });
  chrome.storage.local.get({ skipCount: 0, skipEvents: [], syncState: null }, (d) => {
    $('skipCount').textContent = d.skipCount || 0;
    renderSkipLog(d.skipEvents);
    paintSync(d.syncState);
  });
}

for (const f of HARVEST_FIELDS) $(f).addEventListener('change', persistHarvest);
$('autoDrafts').addEventListener('change', persistHarvest);

chrome.storage.onChanged.addListener((c, area) => {
  if (area === 'local' && c.syncState) paintSync(c.syncState.newValue);
  else loadAll();
});

loadAll();
pingSkipTab();
setInterval(() => {
  chrome.storage.local.get({ syncState: null }, (d) => paintSync(d.syncState));
}, 700);
