/*
 * JobRight Assistant — auto-skip content script.
 *
 * Every N seconds it inspects the active "Job Application started" card in the
 * AI-apply copilot chat. If that card says the job can only be autofilled on the
 * external application site, it clicks the card's Skip button.
 *
 * Merge notes (this used to be a standalone extension):
 *  - Settings keys are prefixed `skip*` so they cannot collide with the
 *    harvester's settings in the same chrome.storage.sync bucket.
 *  - Message types are prefixed `SKIP_`, and the listener returns undefined for
 *    anything else. Both content scripts receive *every* runtime message, so a
 *    listener that answers messages it does not own would steal the reply
 *    channel from the other one.
 */
(() => {
  'use strict';
  if (window.__jrAutoSkip) return;
  window.__jrAutoSkip = true;

  const LOG_PREFIX = '[JR-AutoSkip]';

  const DEFAULTS = {
    skipEnabled: true,
    skipIntervalMs: 5000,
    skipAutoConfirm: true,   // accept the confirm dialog that can follow Skip
    skipShowBadge: true,     // floating status pill on the page
    // Any of these phrases (case-insensitive) in the active card => external application
    skipPhrases: [
      'autofill only on the application site',
      'open the application site in a new tab',
      'our extension pops up automatically',
    ],
  };

  const state = {
    settings: { ...DEFAULTS },
    timer: null,
    recentlyClicked: new Map(), // jobKey -> timestamp
    skipCount: 0,
    pill: null,
    flashMsg: null,
    flashUntil: 0,
  };

  /* ------------------------------------------------------------- utilities */

  const norm = (s) => (s || '').replace(/[‘’“”]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
  const log = (...a) => console.log(LOG_PREFIX, ...a);

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden';
  }

  const loadSettings = () => new Promise((resolve) => {
    try {
      chrome.storage.sync.get(DEFAULTS, (items) => {
        state.settings = { ...DEFAULTS, ...(items || {}) };
        if (!Array.isArray(state.settings.skipPhrases) || !state.settings.skipPhrases.length) {
          state.settings.skipPhrases = DEFAULTS.skipPhrases;
        }
        resolve(state.settings);
      });
    } catch { resolve(state.settings); }
  });

  function persistEvent(entry) {
    try {
      chrome.storage.local.get({ skipCount: 0, skipEvents: [] }, (data) => {
        const events = Array.isArray(data.skipEvents) ? data.skipEvents : [];
        events.unshift(entry);
        if (events.length > 100) events.length = 100;
        const skipCount = (data.skipCount || 0) + (entry.action === 'skipped' ? 1 : 0);
        state.skipCount = skipCount;
        chrome.storage.local.set({ skipCount, skipEvents: events });
        try { chrome.runtime.sendMessage({ type: 'SKIP_COUNT', skipCount }); } catch { /* sw asleep */ }
        renderPill();
      });
    } catch { /* extension context invalidated */ }
  }

  /* ------------------------------------------------------- page inspection */

  function findActiveTaskCards() {
    // Preferred: JobRight marks the in-progress card explicitly.
    let cards = Array.from(document.querySelectorAll('[data-agent-active-task-card="true"]'));
    if (cards.length) return cards.filter(isVisible);

    // Fallback: a card headed "Job Application started" that has workflow buttons.
    const candidates = Array.from(document.querySelectorAll('[class*="agent-task-start-bubble"]'));
    cards = candidates.filter((c) => {
      const t = norm(c.textContent);
      return t.includes('job application started') && c.querySelector('button[data-agent-workflow-action="true"], button');
    });
    return cards.filter(isVisible);
  }

  function cardIsExternal(card) {
    const text = norm(card.textContent);
    if (state.settings.skipPhrases.some((p) => text.includes(norm(p)))) return true;
    // Structural fallback: the external step is the only one showing "Apply Now"
    // alongside "I've applied".
    const btnTexts = Array.from(card.querySelectorAll('button')).map((b) => norm(b.textContent));
    const hasApplyNow = btnTexts.some((t) => t === 'apply now' || t.startsWith('apply now'));
    const hasIveApplied = btnTexts.some((t) => t.includes("i've applied"));
    return hasApplyNow && hasIveApplied;
  }

  function findSkipButton(card) {
    const buttons = Array.from(card.querySelectorAll('button')).filter(isVisible);
    const isSkip = (b) => norm(b.getAttribute('aria-label')) === 'skip' || norm(b.textContent) === 'skip';

    // 1) The Skip sharing an action row with "Apply Now" (the confirm bubble)
    const applyNow = buttons.find((b) => norm(b.textContent).startsWith('apply now'));
    if (applyNow && applyNow.parentElement) {
      const sib = Array.from(applyNow.parentElement.querySelectorAll('button')).find(isSkip);
      if (sib) return sib;
    }
    // 2) A Skip explicitly marked as a workflow action
    const wf = buttons.find((b) => b.getAttribute('data-agent-workflow-action') === 'true' && isSkip(b));
    if (wf) return wf;
    // 3) Any Skip in the card
    return buttons.find(isSkip) || null;
  }

  function jobKeyOf(card) {
    const title = card.querySelector('[class*="job-card-title"], [title]');
    const company = card.querySelector('[class*="company-info"] span');
    const t = title ? (title.getAttribute('title') || title.textContent) : '';
    const c = company ? company.textContent : '';
    return { title: (t || '').trim(), company: (c || '').replace(/[·\s]+$/, '').trim() };
  }

  function realClick(el) {
    try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch { /* detached */ }
    const opts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.click();
  }

  /** If JobRight throws up an "Are you sure?" confirm after Skip, accept it. */
  function autoConfirmDialog(deadlineMs = 3000) {
    const started = Date.now();
    const tick = () => {
      if (Date.now() - started > deadlineMs) return;
      const selectors = [
        '.ant-modal-wrap:not([style*="display: none"]) .ant-modal-confirm-btns .ant-btn-primary',
        '.ant-modal-wrap:not([style*="display: none"]) .ant-modal-footer .ant-btn-primary',
        '.ant-popover:not(.ant-popover-hidden) .ant-popconfirm-buttons .ant-btn-primary',
        '.ant-popconfirm:not(.ant-popover-hidden) .ant-btn-primary',
      ];
      for (const sel of selectors) {
        const btn = Array.from(document.querySelectorAll(sel)).find(isVisible);
        if (btn && /^(ok|yes|confirm|skip|continue|sure)\b/.test(norm(btn.textContent))) {
          log('confirming dialog:', norm(btn.textContent));
          realClick(btn);
          return;
        }
      }
      setTimeout(tick, 250);
    };
    setTimeout(tick, 300);
  }

  /* ------------------------------------------------------------- main loop */

  function check() {
    if (!state.settings.skipEnabled) return;
    let cards;
    try { cards = findActiveTaskCards(); } catch { return; }
    if (!cards.length) return;

    for (const card of cards) {
      if (!cardIsExternal(card)) continue;
      const { title, company } = jobKeyOf(card);
      const key = `${company}::${title}`;
      const now = Date.now();
      if (now - (state.recentlyClicked.get(key) || 0) < 15000) continue; // let the UI react first

      const skip = findSkipButton(card);
      if (!skip) { log('external job detected but no Skip button for', key); continue; }

      log('external application → clicking Skip:', company, '/', title);
      state.recentlyClicked.set(key, now);
      realClick(skip);
      if (state.settings.skipAutoConfirm) autoConfirmDialog();
      persistEvent({ ts: now, action: 'skipped', company, title, url: location.href });
      flashPill(`Skipped: ${title || 'job'}`);
    }
    for (const [k, t] of state.recentlyClicked) {
      if (Date.now() - t > 10 * 60 * 1000) state.recentlyClicked.delete(k);
    }
  }

  function restartTimer() {
    if (state.timer) clearInterval(state.timer);
    const ms = Math.max(1000, Number(state.settings.skipIntervalMs) || DEFAULTS.skipIntervalMs);
    state.timer = setInterval(check, ms);
    log(`polling every ${ms}ms (enabled=${state.settings.skipEnabled})`);
  }

  /* --------------------------------------------------- floating status pill */

  function ensurePill() {
    if (state.pill && state.pill.isConnected) return state.pill;
    const pill = document.createElement('div');
    pill.id = 'jr-autoskip-pill';
    Object.assign(pill.style, {
      position: 'fixed', right: '16px', bottom: '16px', zIndex: '2147483647',
      font: '12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      padding: '6px 10px', borderRadius: '999px', cursor: 'pointer', userSelect: 'none',
      boxShadow: '0 2px 8px rgba(0,0,0,.2)', color: '#fff', background: '#111',
      display: 'flex', alignItems: 'center', gap: '6px', opacity: '0.85',
    });
    pill.title = 'JobRight Auto-Skip — click to toggle on/off';
    pill.addEventListener('click', () => {
      state.settings.skipEnabled = !state.settings.skipEnabled;
      chrome.storage.sync.set({ skipEnabled: state.settings.skipEnabled });
      renderPill();
    });
    document.documentElement.appendChild(pill);
    state.pill = pill;
    return pill;
  }

  function renderPill(msg) {
    if (!state.settings.skipShowBadge) {
      if (state.pill) state.pill.remove();
      state.pill = null;
      return;
    }
    // Only show on pages that actually have the copilot chat.
    const onCopilot = !!document.querySelector('[class*="job-copilot"], [data-agent-active-task-card]');
    if (!onCopilot) { if (state.pill) state.pill.style.display = 'none'; return; }

    const pill = ensurePill();
    pill.style.display = 'flex';
    const on = state.settings.skipEnabled;
    pill.style.background = on ? '#0a7d4f' : '#666';
    pill.innerHTML = '';
    const dot = document.createElement('span');
    Object.assign(dot.style, {
      width: '8px', height: '8px', borderRadius: '50%',
      background: on ? '#00F0A0' : '#bbb', display: 'inline-block',
    });
    const txt = document.createElement('span');
    const flashing = state.flashMsg && Date.now() < state.flashUntil;
    txt.textContent = msg || (flashing ? state.flashMsg : `Auto-Skip ${on ? 'ON' : 'OFF'} · ${state.skipCount} skipped`);
    pill.append(dot, txt);
  }

  function flashPill(msg) {
    state.flashMsg = msg;
    state.flashUntil = Date.now() + 5000;
    renderPill();
    setTimeout(() => renderPill(), 5100);
  }

  /* ---------------------------------------------------------------- wiring */

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync') {
      let needRestart = false;
      for (const [k, { newValue }] of Object.entries(changes)) {
        if (k in DEFAULTS) {
          state.settings[k] = newValue;
          if (k === 'skipIntervalMs') needRestart = true;
        }
      }
      if (needRestart) restartTimer();
      renderPill();
    }
    if (area === 'local' && changes.skipCount) {
      state.skipCount = changes.skipCount.newValue || 0;
      renderPill();
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    // Only answer our own messages — returning undefined leaves the reply
    // channel free for the harvester's listener.
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('SKIP_')) return;
    if (msg.type === 'SKIP_PING') {
      sendResponse({ ok: true, enabled: state.settings.skipEnabled, url: location.href, active: findActiveTaskCards().length });
    }
    if (msg.type === 'SKIP_CHECK_NOW') { check(); sendResponse({ ok: true }); }
    return false;
  });

  (async () => {
    await loadSettings();
    chrome.storage.local.get({ skipCount: 0 }, (d) => { state.skipCount = d.skipCount || 0; renderPill(); });
    restartTimer();
    setInterval(() => renderPill(), 3000); // SPA navigation
    setTimeout(check, 1500);
  })();
})();
