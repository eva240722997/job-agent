/**
 * Local HTTP server: the bridge the Chrome extension pushes harvested data to,
 * plus the review dashboard. Shares lib/db.js (and the SQLite file) with the
 * MCP server.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  db, upsertJob, upsertContact, linkJobContact, recordEmailLookup,
  upsertEmailDraft, stats, nowIso, deriveFirstName, logEvent,
} from '../lib/db.js';
import { render, TEMPLATES, senderProfile, htmlToText } from '../lib/templates.js';
import { ROOT, refreshConfig } from '../lib/config.js';
import { OUTREACH_STATUSES } from '../lib/pipeline.js';
import * as diceStore from '../lib/dice-store.js';
import * as jobrightStore from '../lib/jobright-store.js';
import * as indeedStore from '../lib/indeed-store.js';
import * as mailer from '../lib/mailer.js';
import * as inbox from '../lib/inbox.js';
import * as finder from '../lib/email-finder.js';
import * as referrals from '../lib/referrals.js';
import * as linkedin from '../lib/linkedin.js';
import { rejudge } from '../lib/leads.js';
import * as liJobs from '../lib/linkedin-jobs-store.js';
import * as gmail from '../lib/gmail.js';
import { watchExtension } from '../lib/ext-reload.js';
import * as settings from '../lib/settings.js';
import { composeDice } from '../lib/mail-templates.js';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';

/* ----------------------------------------------------------------- utils */

const json = (res, code, obj) => {
  const buf = Buffer.from(JSON.stringify(obj, null, 2));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    ...cors(),
  });
  res.end(buf);
};

// No Access-Control-Allow-Origin: other websites can't read these responses.
// The extension's service worker doesn't need CORS (host permission), and the
// dashboard pages are same-origin.
const cors = () => ({});

/** Requests from this server's own pages, the extension, or no browser at all (curl, tests). */
function originOk(req) {
  const o = req.headers.origin;
  if (!o) return true;
  if (o.startsWith('chrome-extension://')) return true;
  return o === `http://127.0.0.1:${PORT}` || o === `http://localhost:${PORT}`;
}

const html = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><title>Job Agent</title><body style="font:15px/1.5 -apple-system,sans-serif;max-width:640px;margin:48px auto;padding:0 16px">${body}</body>`);
};
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* Gmail sign-in in progress: state -> PKCE verifier (memory only, 10 min). */
const oauthPending = new Map();
const REDIRECT = `http://127.0.0.1:${PORT}/oauth/google/callback`;

async function readJson(req, limit = 32 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('payload too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/* --------------------------------------------------------------- handlers */

/**
 * Bulk ingest of what the extension read from JobRight's own API.
 * Body: { jobs: [ { jobId, title, company, ..., connections: [...] } ] }
 */
function ingest(payload) {
  const jobs = Array.isArray(payload.jobs) ? payload.jobs : [];
  let nJobs = 0, nContacts = 0, nLinks = 0;
  tx(() => {
    for (const j of jobs) {
      if (!j || !j.jobId) continue;
      // A JobRight job whose apply link was a Dice post lives under its Dice id: attach people there.
      const mapped = db.prepare(`SELECT job_id FROM job_sources WHERE source = 'jobright' AND external_id = ? AND job_id != ?`).get(String(j.jobId), String(j.jobId));
      const jobId = mapped ? mapped.job_id : j.jobId;
      if (mapped) {
        if ((j.sourceList ?? 'applied') === 'applied') {
          db.prepare(`UPDATE jobs SET applied_at = COALESCE(applied_at, ?), status = CASE WHEN status IN ('shortlisted','scored','discovered','outreach_sent') THEN 'applied' ELSE status END,
                      status_at = CASE WHEN status IN ('shortlisted','scored','discovered','outreach_sent') THEN ? ELSE status_at END WHERE job_id = ?`)
            .run(j.appliedAt || nowIso(), nowIso(), jobId);
        }
      } else upsertJob(j);
      nJobs++;
      for (const c of j.connections || []) {
        if (!c || !c.linkedinUrl) continue;
        const id = upsertContact({
          linkedinUrl: c.linkedinUrl,
          fullName: c.fullName,
          firstName: c.firstName || deriveFirstName(c.fullName),
          jobTitle: c.jobTitle,
          company: c.companyName || c.company || j.company,
          logoUrl: c.logoUrl,
          sharedWith: c.sharedWith || null,
        });
        nContacts++;
        linkJobContact(jobId, id, c.bucket || 'beyond_network');
        nLinks++;
      }
    }
    logEvent('sync', { detail: { source: 'jobright', jobs: nJobs, contactRows: nContacts } });
  });
  return { ingestedJobs: nJobs, contactRows: nContacts, links: nLinks, stats: stats() };
}

/** Body: { results: [ { linkedinUrl, email } ] }  (email null/'' => 'none') */
function recordEmails(payload) {
  const results = Array.isArray(payload.results) ? payload.results : [];
  let found = 0, none = 0;
  tx(() => {
    for (const r of results) {
      if (!r || !r.linkedinUrl) continue;
      const s = recordEmailLookup(r.linkedinUrl, r.email || null);
      s === 'found' ? found++ : none++;
    }
  });
  return { found, none, stats: stats() };
}

/**
 * People still needing a (credit-costing) email lookup, most-connected first.
 * Never spends credits on excluded companies or do-not-contact people.
 */
function pendingLookups(limit) {
  refreshConfig();
  return db.prepare(`
    SELECT c.linkedin_url AS linkedinUrl, c.full_name AS fullName, c.job_title AS jobTitle,
           c.company, COUNT(jc.job_id) AS jobCount
    FROM contacts c
    LEFT JOIN job_contacts jc ON jc.contact_id = c.id
    WHERE c.email_status = 'unknown' AND c.do_not_contact = 0 AND NOT no_contact(c.company)
    GROUP BY c.id
    ORDER BY jobCount DESC, c.id ASC
    LIMIT ?
  `).all(limit);
}

/**
 * Build one email draft per (job, person-with-email) pair.
 * Body: { template, limit, jobIds? }
 */
function generateDrafts(payload) {
  refreshConfig();
  const template = TEMPLATES[payload.template] ? payload.template : 'referral';
  const limit = Number(payload.limit) || 500;
  const jobIds = Array.isArray(payload.jobIds) && payload.jobIds.length ? payload.jobIds : null;
  const sender = senderProfile();

  const where = jobIds ? `AND j.job_id IN (${jobIds.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`
    SELECT j.job_id AS jobId, j.title, j.company, c.id AS contactId,
           c.email, c.full_name AS fullName, c.first_name AS firstName,
           MAX(jc.bucket IN ('previous_company','school')) AS isAlum
    FROM job_contacts jc
    JOIN jobs j     ON j.job_id = jc.job_id
    JOIN contacts c ON c.id = jc.contact_id
    WHERE c.email_status = 'found' AND c.email IS NOT NULL
      AND c.do_not_contact = 0 AND NOT no_contact(c.company) AND NOT no_contact(j.company)
      ${where}
    GROUP BY j.job_id, c.id
    LIMIT ?
  `).all(...(jobIds || []), limit);

  tx(() => {
    for (const r of rows) {
      const tpl = payload.template ? template : r.isAlum ? 'alum' : template;
      const out = render({
        firstName: r.firstName, fullName: r.fullName,
        jobTitle: r.title, company: r.company, ...sender,
      }, tpl);
      upsertEmailDraft({
        jobId: r.jobId, contactId: r.contactId, toEmail: r.email,
        subject: out.subject, bodyHtml: out.bodyHtml, bodyText: out.bodyText, template: out.template,
      });
    }
  });
  return { candidates: rows.length, written: rows.length, stats: stats() };
}

function listDrafts(q) {
  const status = q.get('status');
  const limit = Number(q.get('limit') || 200);
  const rows = db.prepare(`
    SELECT o.id, o.to_email AS toEmail, o.subject, o.body_html AS bodyHtml, o.body_text AS bodyText,
           o.template, o.status, o.error, o.created_at AS createdAt, o.sent_at AS sentAt,
           j.job_id AS jobId, j.title AS jobTitle, j.company, j.jobright_url AS jobrightUrl,
           c.full_name AS contactName, c.job_title AS contactTitle, c.linkedin_url AS linkedinUrl
    FROM outreach o
    LEFT JOIN jobs j ON j.job_id = o.job_id
    JOIN contacts c  ON c.id = o.contact_id
    WHERE o.channel = 'email' ${status ? 'AND o.status = ?' : `AND o.status != 'archived'`}
    ORDER BY o.id DESC
    LIMIT ?
  `).all(...(status ? [status, limit] : [limit]));
  return rows.map((r) => ({ ...r, bodyText: r.bodyText ?? htmlToText(r.bodyHtml ?? '') }));
}

function patchDraft(id, body) {
  const fields = [], vals = [];
  if (body.status !== undefined && !OUTREACH_STATUSES.includes(body.status)) {
    return { code: 400, body: { error: `status must be one of ${OUTREACH_STATUSES.join(', ')}` } };
  }
  if (body.status === 'sent') return { code: 400, body: { error: '"sent" is set by the sender, not by hand' } };
  for (const [col, key] of [['subject', 'subject'], ['status', 'status'], ['to_email', 'toEmail']]) {
    if (body[key] !== undefined) { fields.push(`${col}=?`); vals.push(body[key]); }
  }
  if (body.bodyHtml !== undefined) {
    fields.push('body_html=?', 'body_text=?');
    vals.push(body.bodyHtml, htmlToText(body.bodyHtml));
  }
  if (body.status === 'approved') { fields.push('approved_at=?'); vals.push(nowIso()); }
  if (!fields.length) return { code: 400, body: { error: 'nothing to update' } };
  fields.push('updated_at=?'); vals.push(nowIso());
  const r = db.prepare(`UPDATE outreach SET ${fields.join(',')} WHERE id=? AND channel='email'`).run(...vals, id);
  if (!r.changes) return { code: 404, body: { error: `no email draft ${id}` } };
  if (body.status) logEvent(`outreach_${body.status}`, { outreachId: id });
  return { code: 200, body: { ok: true, id } };
}

/* Extension auto-reload: the service worker polls GET /api/reload (lib/ext-reload.js). */
const extCode = watchExtension(resolve(ROOT, 'extension'), { log: (m) => console.log(`[job-agent] ${m}`) });

/* ---------------------------------------------------------------- routing */

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  const q = url.searchParams;

  // DNS-rebinding guard: only answer to our own host names.
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(req.headers.host || ''))) {
    res.writeHead(403); return res.end('wrong host');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (!['GET', 'HEAD'].includes(req.method) && !originOk(req)) return json(res, 403, { error: 'cross-site request refused' });

  try {
    if (p === '/health') return json(res, 200, { ok: true, db: 'up', time: nowIso() });
    // GET: the extension code's version stamp. POST: force a reload (same origin rules as every POST).
    if (p === '/api/reload') return json(res, 200, { reload: req.method === 'POST' ? extCode.bump() : extCode.get() });
    if (p === '/api/stats') return json(res, 200, stats());
    if (p === '/api/profile') {
      return json(res, 200, {
        ...senderProfile(),
        templates: Object.fromEntries(Object.entries(TEMPLATES).map(([k, v]) => [k, v.label])),
      });
    }

    if (p === '/api/ingest' && req.method === 'POST')
      return json(res, 200, ingest(await readJson(req)));

    if (p === '/api/contacts/email' && req.method === 'POST')
      return json(res, 200, recordEmails(await readJson(req)));

    // Referral outreach (lib/referrals.js): who to look up next, drafting, counts, one job's people.
    if (p === '/api/referrals/lookups') return json(res, 200, { contacts: referrals.lookups(q.get('limit') ? Number(q.get('limit')) : undefined) });
    if (p === '/api/referrals/draft' && req.method === 'POST') {
      const body = await readJson(req).catch(() => ({}));
      return json(res, 200, referrals.draftAll({ limit: Number(body.limit) || 200 }));
    }
    if (p === '/api/referrals/status') return json(res, 200, referrals.status());
    if (p.startsWith('/api/referrals/job/')) return json(res, 200, { people: referrals.forJob(decodeURIComponent(p.slice('/api/referrals/job/'.length))) });

    // LinkedIn outreach (lib/linkedin.js): three people per company with a note; you send, then mark it here.
    if (p.startsWith('/api/linkedin/company/')) return json(res, 200, linkedin.forCompany(decodeURIComponent(p.slice('/api/linkedin/company/'.length))));
    if (p === '/api/linkedin/mark' && req.method === 'POST') {
      const out = linkedin.mark(await readJson(req));
      return json(res, out.ok ? 200 : 400, out);
    }
    if (p === '/api/linkedin/counts') return json(res, 200, linkedin.counts());
    if (p === '/api/linkedin/queue') return json(res, 200, linkedin.queue());
    if (p === '/api/linkedin/awaiting') return json(res, 200, { invites: linkedin.awaiting() });

    if (p === '/api/contacts/pending')
      return json(res, 200, { contacts: pendingLookups(Number(q.get('limit') || 100)) });

    if (p === '/api/contacts') {
      refreshConfig();
      const status = q.get('status');
      const limit = Number(q.get('limit') || 200);
      const rows = db.prepare(`
        SELECT c.id, c.linkedin_url AS linkedinUrl, c.full_name AS fullName, c.job_title AS jobTitle,
               c.company, c.email, c.email_status AS emailStatus, c.relationship,
               c.do_not_contact AS doNotContact, no_contact(c.company) AS excluded,
               COUNT(jc.job_id) AS jobCount
        FROM contacts c LEFT JOIN job_contacts jc ON jc.contact_id = c.id
        ${status ? 'WHERE c.email_status = ?' : ''}
        GROUP BY c.id ORDER BY jobCount DESC, c.id DESC LIMIT ?
      `).all(...(status ? [status, limit] : [limit]));
      return json(res, 200, { contacts: rows });
    }

    if (p === '/api/jobs') {
      const rows = db.prepare(`
        SELECT j.job_id AS jobId, j.title, j.company, j.status, j.applied_at AS appliedAt,
               j.score, j.fit_score AS fitScore, j.jobright_url AS jobrightUrl,
               COUNT(DISTINCT jc.contact_id) AS contacts,
               COUNT(DISTINCT CASE WHEN c.email_status='found' THEN c.id END) AS withEmail
        FROM jobs j
        LEFT JOIN job_contacts jc ON jc.job_id = j.job_id
        LEFT JOIN contacts c ON c.id = jc.contact_id
        GROUP BY j.job_id ORDER BY COALESCE(j.status_at, j.last_seen) DESC LIMIT ?
      `).all(Number(q.get('limit') || 300));
      return json(res, 200, { jobs: rows });
    }

    if (p === '/api/drafts/generate' && req.method === 'POST')
      return json(res, 200, generateDrafts(await readJson(req)));

    if (p === '/api/drafts') return json(res, 200, { drafts: listDrafts(q) });

    const m = p.match(/^\/api\/drafts\/(\d+)$/);
    if (m && (req.method === 'PATCH' || req.method === 'POST')) {
      const out = patchDraft(Number(m[1]), await readJson(req));
      return json(res, out.code, out.body);
    }

    const s = p.match(/^\/api\/drafts\/(\d+)\/send$/);
    if (s && req.method === 'POST') {
      return json(res, 501, {
        error: 'These drafts are sent by hand; recruiter emails go through /api/mail.',
        hint: 'Drafts are stored and reviewable; copy the text or use "Open in mail client".',
        draftId: Number(s[1]),
      });
    }

    /* ---------------------------------------------------------- Settings */
    if (p === '/settings' || p === '/settings.html') {
      const page = await readFile(resolve(ROOT, 'server/public/settings.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(page);
    }
    if (p === '/api/settings' && req.method === 'GET') return json(res, 200, settings.readSettings({ gmail, mailer }));
    if (p === '/api/settings' && req.method === 'POST') {
      const out = settings.saveSettings(await readJson(req));
      if (out.ok && out.changed.length) logEvent('settings_saved', { detail: { changed: out.changed } });
      return json(res, out.ok ? 200 : 400, out);
    }
    if (p === '/api/settings/preview' && req.method === 'POST')
      return json(res, 200, settings.previewEmails(await readJson(req), { composeDice, me: mailer.me }));
    if (p === '/api/settings/gmail-client' && req.method === 'POST') {
      const body = await readJson(req, 64 * 1024);
      const out = settings.saveGmailClient(body.json ?? body, gmail.CLIENT_PATH);
      if (out.ok) logEvent('gmail_client_saved', { detail: { clientId: out.clientId } });
      return json(res, out.ok ? 200 : 400, out.ok ? { ...out, gmail: settings.gmailStatus(gmail, mailer) } : out);
    }

    /* ------------------------------------------------------ Gmail sign-in */
    if (p === '/oauth/google/start') {
      if (!gmail.hasClient()) {
        return html(res, 200, `<h2>Connect Gmail: one setup step first</h2><p>Job Agent needs an OAuth client from your own Google Cloud project. The <a href="/settings#gmail">Settings page</a> walks you through it and takes the downloaded JSON.</p>`);
      }
      const cfg = refreshConfig();
      const a = gmail.authStart(REDIRECT, cfg.candidate.email);
      for (const [k, v] of oauthPending) if (Date.now() - v.at > 600000) oauthPending.delete(k);
      oauthPending.set(a.state, { verifier: a.verifier, at: Date.now() });
      res.writeHead(302, { Location: a.url });
      return res.end();
    }
    if (p === '/oauth/google/callback') {
      const st = oauthPending.get(q.get('state') || '');
      if (q.get('error')) return html(res, 400, `<h2>Not connected</h2><p>Google said: ${escHtml(q.get('error'))}.</p><p><a href="/oauth/google/start">Try again</a></p>`);
      if (!st) return html(res, 400, '<h2>Sign-in expired</h2><p><a href="/oauth/google/start">Start again</a></p>');
      oauthPending.delete(q.get('state'));
      try {
        await gmail.authFinish(q.get('code'), st.verifier, REDIRECT);
        const me = await gmail.profile();
        const want = refreshConfig().candidate.email;
        if (me.email.toLowerCase() !== want.toLowerCase()) {
          gmail.deleteToken();
          return html(res, 400, `<h2>Wrong Google account</h2><p>You signed in as <b>${escHtml(me.email)}</b>. Job Agent only sends from <b>${escHtml(want)}</b>.</p><p><a href="/oauth/google/start">Sign in again</a> and pick ${escHtml(want)}.</p>`);
        }
        mailer.setSetting('mail.account', me.email);
        mailer.setSetting('mail.last_error', null);
        logEvent('gmail_connected', { detail: { account: me.email } });
        return html(res, 200, `<h2>✅ Gmail connected</h2><p>Job Agent can now send as <b>${escHtml(me.email)}</b> and watch for replies. You can close this tab.</p><p>Sending starts in <b>Review</b> mode: nothing goes out until you approve it in the Dice side panel.</p>`);
      } catch (e) {
        return html(res, 500, `<h2>Not connected</h2><p>${escHtml(e.message)}</p><p><a href="/oauth/google/start">Try again</a></p>`);
      }
    }

    /* ------------------------------------------------------------- inbox */
    if (p === '/inbox' || p === '/inbox.html') {
      const page = await readFile(resolve(ROOT, 'server/public/inbox.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page);
    }
    if (p === '/api/inbox' || p.startsWith('/api/inbox/')) {
      const r = p.slice('/api/inbox'.length) || '/';
      const body = req.method === 'GET' ? {} : await readJson(req, 256 * 1024).catch(() => ({}));
      try {
        if (r === '/status') return json(res, 200, inbox.status());
        if (r === '/poll' && req.method === 'POST') return json(res, 200, await inbox.poll());
        if (r === '/new') return json(res, 200, { messages: inbox.listNew() });
        if (r === '/' || r === '/list') {
          const st = (q.get('status') || 'held,notice,approved,failed').split(',').filter(Boolean);
          return json(res, 200, { messages: inbox.list({ status: st, limit: Number(q.get('limit') || 100) }) });
        }
        if (r === '/settings' && req.method === 'POST') {
          if (typeof body.paused === 'boolean') inbox.setPaused(body.paused);
          return json(res, 200, inbox.status());
        }
        const im = r.match(/^\/(\d+)(?:\/(reply|ignore|notice|approve|unapprove|dismiss|myself))?$/);
        if (im) {
          const id = Number(im[1]);
          if (!im[2] && req.method === 'GET') return json(res, 200, inbox.get(id));
          if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
          if (im[2] === 'reply') return json(res, 200, inbox.saveReply(id, body));
          if (im[2] === 'ignore') return json(res, 200, inbox.ignore(id, body));
          if (im[2] === 'notice') return json(res, 200, inbox.notice(id, body));
          if (im[2] === 'approve') return json(res, 200, inbox.approve(id, body));
          if (im[2] === 'unapprove') return json(res, 200, inbox.unapprove(id));
          if (im[2] === 'dismiss') return json(res, 200, inbox.dismiss(id));
          if (im[2] === 'myself') return json(res, 200, inbox.myself(id));
        }
        return json(res, 404, { error: 'not found', path: p });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    }

    /* -------------------------------------------------------------- mail */
    if (p.startsWith('/api/mail/')) {
      const r = p.slice('/api/mail'.length);
      const body = req.method === 'GET' ? {} : await readJson(req);
      try {
        if (r === '/status') return json(res, 200, mailer.mailStatus());
        if (r === '/settings' && req.method === 'POST') {
          if (body.mode) mailer.setMode(body.mode);
          if (body.paused === true) mailer.pause('Paused by you');
          if (body.paused === false) mailer.resume();
          return json(res, 200, mailer.mailStatus());
        }
        if (r === '/disconnect' && req.method === 'POST') {
          gmail.deleteToken(); mailer.setSetting('mail.account', null); mailer.setSetting('mail.mode', 'review');
          return json(res, 200, mailer.mailStatus());
        }
        if (r === '/queue') return json(res, 200, { queue: mailer.queue() });
        if (r === '/draft' && req.method === 'POST') return json(res, 200, mailer.createDraft(String(body.jobId)));
        if (r === '/draft-all' && req.method === 'POST') return json(res, 200, mailer.draftAll());
        if (r === '/approve-all' && req.method === 'POST') return json(res, 200, mailer.approveAll());
        if (r === '/check-replies' && req.method === 'POST') return json(res, 200, await mailer.pollReplies());
        const om = r.match(/^\/outreach\/(\d+)(?:\/(approve|unapprove|discard|retry|test))?$/);
        if (om) {
          const id = Number(om[1]);
          if (!om[2] && req.method === 'GET') return json(res, 200, mailer.getOutreach(id));
          if (!om[2] && (req.method === 'PATCH' || req.method === 'POST')) return json(res, 200, mailer.editDraft(id, body));
          if (om[2] === 'approve' || om[2] === 'retry') return json(res, 200, mailer.approve(id));
          if (om[2] === 'unapprove') return json(res, 200, mailer.unapprove(id));
          if (om[2] === 'discard') return json(res, 200, mailer.discard(id));
          if (om[2] === 'test') return json(res, 200, await mailer.sendTest(id));
        }
        return json(res, 404, { error: 'not found', path: p });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    }

    /* --------------------------------------------------------- JobRight */
    if (p.startsWith('/api/jobright/')) {
      const r = p.slice('/api/jobright'.length);
      if (r === '/config') return json(res, 200, { poll: { ...jobrightStore.pollSettings(), referrals: referrals.refCfg() } });
      if (r === '/recommend' && req.method === 'POST') return json(res, 200, jobrightStore.ingestRecommend(await readJson(req)));
      if (r === '/poll-run' && req.method === 'POST') return json(res, 200, { id: jobrightStore.recordRun(await readJson(req)) });
      if (r === '/poll-runs') return json(res, 200, { runs: jobrightStore.runs(Number(q.get('limit') || 50)) });
      return json(res, 404, { error: 'not found' });
    }

    /* ----------------------------------------------------------- Indeed */
    if (p.startsWith('/api/linkedin-jobs/')) {
      const r = p.slice('/api/linkedin-jobs'.length);
      if (r === '/config') return json(res, 200, { settings: liJobs.settings(), next: liJobs.nextBatch(), state: liJobs.state() });
      if (r === '/run' && req.method === 'POST') return json(res, 200, await liJobs.runOnce({ trigger: 'manual', force: q.get('force') === '1' }));
      if (r === '/poll-runs') return json(res, 200, { runs: liJobs.runs(Number(q.get('limit') || 50)) });
    }
    if (p.startsWith('/api/indeed/')) {
      const r = p.slice('/api/indeed'.length);
      if (r === '/config') return json(res, 200, { poll: indeedStore.pollSettings() });
      if (r === '/search-result' && req.method === 'POST') return json(res, 200, indeedStore.ingestSearch(await readJson(req)));
      if (r === '/pending-details') return json(res, 200, { jks: indeedStore.pendingDetails(Number(q.get('limit') || 15)) });
      if (r === '/detail' && req.method === 'POST') return json(res, 200, indeedStore.ingestDetail(await readJson(req)));
      if (r === '/poll-run' && req.method === 'POST') return json(res, 200, { id: indeedStore.recordRun(await readJson(req)) });
      if (r === '/poll-runs') return json(res, 200, { runs: indeedStore.runs(Number(q.get('limit') || 50)) });
      return json(res, 404, { error: 'not found' });
    }

    /* ------------------------------------------------------------ Dice */
    if (p.startsWith('/api/dice/')) {
      const r = p.slice('/api/dice'.length);
      if (r === '/recruiter-lookups') return json(res, 200, { lookups: finder.recruiterLookups(Number(q.get('limit') || 5)) });
      if (r === '/recruiter-profile' && req.method === 'POST') return json(res, 200, finder.ingestRecruiterProfile(await readJson(req)));
      if (r === '/recruiter-post' && req.method === 'POST') return json(res, 200, finder.ingestRecruiterPost(await readJson(req)));
      const fm = r.match(/^\/jobs\/([^/]+)\/find-email$/);
      if (fm) return json(res, 200, await finder.findForJob(decodeURIComponent(fm[1])));
      if (r === '/config') {
        return json(res, 200, { searches: diceStore.listSearches(), poll: diceStore.pollSettings() });
      }
      if (r === '/search-result' && req.method === 'POST') return json(res, 200, diceStore.ingestSearch(await readJson(req)));
      if (r === '/pending-details') return json(res, 200, { guids: diceStore.pendingDetails(Number(q.get('limit') || 40)) });
      if (r === '/detail' && req.method === 'POST') return json(res, 200, diceStore.ingestDetail(await readJson(req)));
      if (r === '/poll-run' && req.method === 'POST') return json(res, 200, { id: diceStore.recordPollRun(await readJson(req)) });
      if (r === '/poll-runs') return json(res, 200, { runs: diceStore.pollRuns(Number(q.get('limit') || 50)) });
      if (r === '/cards') return json(res, 200, diceStore.cards({ tab: q.get('tab') || 'matches', limit: Number(q.get('limit') || 200) }));
      if (r === '/roles') {
        const cfg = refreshConfig();
        diceStore.refilter(cfg); rejudge(cfg);   // a config change reaches jobs already skipped
        return json(res, 200, { roles: linkedin.decorate(diceStore.roles()), stats: diceStore.diceStats(), linkedin: linkedin.counts() });
      }
      if (r === '/stats') return json(res, 200, diceStore.diceStats());
      const sm = r.match(/^\/searches\/(\d+)$/);
      if (sm && (req.method === 'PATCH' || req.method === 'POST')) {
        const body = await readJson(req);
        return json(res, 200, { ok: diceStore.setSearchEnabled(Number(sm[1]), !!body.enabled) > 0 });
      }
      const jm = r.match(/^\/jobs\/([^/]+)\/(status|mark-sent|mark-applied)$/);
      if (jm && (req.method === 'PATCH' || req.method === 'POST')) {
        const jobId = decodeURIComponent(jm[1]);
        const body = await readJson(req);
        if (jm[2] === 'status') {
          try { return json(res, 200, { ok: diceStore.setJobStatus(jobId, body.status) > 0 }); }
          catch (e) { return json(res, 400, { error: e.message }); }
        }
        const out = jm[2] === 'mark-applied' ? diceStore.markApplied(jobId, body.applied !== false) : diceStore.markSent(jobId, body.sent !== false);
        return json(res, out.ok ? 200 : 400, out);
      }
      return json(res, 404, { error: 'not found', path: p });
    }

    if (p === '/roles' || p === '/roles.html') {
      const html = await readFile(resolve(ROOT, 'server/public/roles.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...cors() });
      return res.end(html);
    }

    if (p === '/' || p === '/index.html') {
      const html = await readFile(resolve(ROOT, 'server/public/index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...cors() });
      return res.end(html);
    }

    return json(res, 404, { error: 'not found', path: p });
  } catch (err) {
    return json(res, 500, { error: String(err && err.message || err) });
  }
});

/* The sender and the reply checker live here, next to the Gmail token. */
if (!process.env.JOB_AGENT_NO_MAILER) {
  const n = mailer.recoverInterrupted();
  if (n) console.log(`[job-agent] ${n} email(s) were interrupted mid-send; marked failed (check Gmail Sent before retrying)`);
  const tick = () => mailer.sendTick().then((r) => {
    if (r.sent || r.error || r.held) console.log(`[mail] ${JSON.stringify(r)}`);
  }).catch((e) => console.error('[mail] tick', e.message));
  setInterval(tick, 20_000).unref();
  const replies = () => mailer.pollReplies().then((r) => {
    if (r.replied || r.bounced) console.log(`[mail] replies ${JSON.stringify(r)}`);
  }).catch((e) => console.error('[mail] replies', e.message));
  setInterval(replies, Math.max(2, mailer.mailCfg().reply_check_minutes) * 60_000).unref();
  setTimeout(replies, 15_000).unref();

  // Inbox replies: file new mail every few minutes; send approved answers one at a time.
  const m = inbox.recoverInterrupted();
  if (m) console.log(`[job-agent] ${m} inbox repl(ies) were interrupted mid-send; marked failed`);
  const inPoll = () => inbox.poll().then((r) => {
    if (r.candidates || r.notices) console.log(`[inbox] ${JSON.stringify(r)}`);
  }).catch((e) => { mailer.setSetting('inbox.last_error', e.message); console.error('[inbox] poll', e.message); });
  setInterval(inPoll, Math.max(2, inbox.inboxCfg().poll_minutes) * 60_000).unref();
  setTimeout(inPoll, 25_000).unref();
  const inSend = () => inbox.sendTick().then((r) => {
    if (r.sent || r.error || r.held || r.superseded) console.log(`[inbox] ${JSON.stringify(r)}`);
  }).catch((e) => console.error('[inbox] send', e.message));
  setInterval(inSend, 30_000).unref();
}

server.listen(PORT, HOST, () => {
  liJobs.startPoller();
  console.log(`[job-agent] API   http://${HOST}:${PORT}`);
  console.log(`[job-agent] UI    http://${HOST}:${PORT}/`);
  console.log(`[job-agent] Roles http://${HOST}:${PORT}/roles`);
  console.log(`[job-agent] Setup http://${HOST}:${PORT}/settings`);
  console.log(`[job-agent] Inbox http://${HOST}:${PORT}/inbox`);
  console.log(`[job-agent] sender: ${senderProfile().senderName} <${senderProfile().senderEmail}>`);
  const st = mailer.mailStatus();
  console.log(`[job-agent] Gmail: ${st.connected ? `connected as ${st.account}, ${st.mode} mode${st.paused ? ' (paused)' : ''}` : st.clientConfigured ? `not connected: open http://${HOST}:${PORT}/oauth/google/start` : `not set up: http://${HOST}:${PORT}/settings#gmail`}`);
});
