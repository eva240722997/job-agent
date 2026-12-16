/**
 * Gmail API client: zero dependencies, uses fetch.
 *
 * - OAuth: a Google Cloud "Desktop app" client that you create (see
 *   docs/GMAIL-SETUP.md), loopback redirect to this server, PKCE.
 * - Scopes: gmail.send (send) + gmail.readonly (see replies, bounces and the inbox).
 * - The client file and the token stay in data/, the token chmod 600.
 *   Nothing here ever reaches the browser extension.
 */
import { readFileSync, writeFileSync, existsSync, unlinkSync, chmodSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { ROOT } from './config.js';

export const CLIENT_PATH = process.env.GMAIL_CLIENT_PATH || resolve(ROOT, 'data/gmail-oauth-client.json');
export const TOKEN_PATH = process.env.GMAIL_TOKEN_PATH || resolve(ROOT, 'data/gmail-token.json');
export const SCOPES = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
];
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

export class GmailError extends Error {
  constructor(message, { status = 0, auth = false, quota = false } = {}) {
    super(message);
    this.status = status;
    this.auth = auth;     // the token is gone or revoked: reconnect
    this.quota = quota;   // Gmail says slow down / limit reached
  }
}

/* --------------------------------------------------------------- client */

export function hasClient() { return existsSync(CLIENT_PATH); }

/** The downloaded client JSON: {"installed": {client_id, client_secret, ...}}. */
export function readClient() {
  if (!hasClient()) throw new GmailError(`No OAuth client file at ${CLIENT_PATH} (see docs/GMAIL-SETUP.md).`);
  const raw = JSON.parse(readFileSync(CLIENT_PATH, 'utf8'));
  const c = raw.installed || raw.web || raw;
  if (!c.client_id) throw new GmailError(`${CLIENT_PATH} has no client_id; download the JSON of a "Desktop app" client.`);
  return { clientId: c.client_id, clientSecret: c.client_secret || '' };
}

/* ---------------------------------------------------------------- token */

export function loadToken() {
  if (!existsSync(TOKEN_PATH)) return null;
  try { return JSON.parse(readFileSync(TOKEN_PATH, 'utf8')); } catch { return null; }
}

function saveToken(t) {
  writeFileSync(TOKEN_PATH, JSON.stringify(t, null, 2), { mode: 0o600 });
  chmodSync(TOKEN_PATH, 0o600);
}

export function deleteToken() { if (existsSync(TOKEN_PATH)) unlinkSync(TOKEN_PATH); }

export const isConnected = () => Boolean(loadToken()?.refresh_token);

/* ---------------------------------------------------------------- OAuth */

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** Start a sign-in. Keep `verifier` and `state` server-side until the callback. */
export function authStart(redirectUri, loginHint) {
  const { clientId } = readClient();
  const verifier = b64url(randomBytes(48));
  const state = b64url(randomBytes(24));
  const p = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    code_challenge: b64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
    state,
  });
  if (loginHint) p.set('login_hint', loginHint);
  return { url: `${AUTH_URL}?${p}`, verifier, state };
}

async function tokenRequest(params) {
  const { clientId, clientSecret } = readClient();
  const body = new URLSearchParams({ client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}), ...params });
  const r = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) {
    const auth = out.error === 'invalid_grant' || r.status === 401;
    throw new GmailError(`Google token endpoint: ${out.error || r.status} ${out.error_description || ''}`.trim(), { status: r.status, auth });
  }
  return out;
}

/** Finish a sign-in: trade the code for tokens and store them. */
export async function authFinish(code, verifier, redirectUri) {
  const t = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
  if (!t.refresh_token) throw new GmailError('Google returned no refresh token. Remove Job Agent at myaccount.google.com → Security → Third-party access, then connect again.');
  const granted = String(t.scope || '').split(' ');
  const missing = SCOPES.filter((s) => !granted.includes(s));
  if (missing.length) throw new GmailError(`Permission not granted: ${missing.map((s) => s.split('/').pop()).join(', ')}. Connect again and tick every box.`);
  saveToken({ refresh_token: t.refresh_token, access_token: t.access_token, expires_at: Date.now() + (t.expires_in || 3600) * 1000, scope: t.scope });
}

let refreshing = null;
async function accessToken() {
  const t = loadToken();
  if (!t?.refresh_token) throw new GmailError('Gmail is not connected.', { auth: true });
  if (t.access_token && t.expires_at > Date.now() + 60_000) return t.access_token;
  refreshing ||= (async () => {
    try {
      const n = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token });
      saveToken({ ...t, access_token: n.access_token, expires_at: Date.now() + (n.expires_in || 3600) * 1000 });
      return n.access_token;
    } finally { refreshing = null; }
  })();
  return refreshing;
}

/* ------------------------------------------------------------------ API */

async function api(path, init = {}, retried = false) {
  const tok = await accessToken();
  const r = await fetch(`${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${tok}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers || {}) },
  });
  if (r.status === 401 && !retried) {
    const t = loadToken();
    if (t) saveToken({ ...t, access_token: null, expires_at: 0 });
    return api(path, init, true);
  }
  const out = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = out.error?.message || `HTTP ${r.status}`;
    const reason = out.error?.errors?.[0]?.reason || out.error?.status || '';
    throw new GmailError(`Gmail API ${path.split('?')[0]}: ${msg}`, {
      status: r.status,
      auth: r.status === 401 || r.status === 403 && /insufficient|scope|permission/i.test(`${msg} ${reason}`),
      quota: r.status === 429 || /rateLimit|quota|userRateLimitExceeded|dailyLimitExceeded/i.test(`${msg} ${reason}`),
    });
  }
  return out;
}

/** The connected address, e.g. alex.doe@example.com. */
export async function profile() {
  const p = await api('/profile');
  return { email: p.emailAddress, messagesTotal: p.messagesTotal };
}

export async function send({ raw, threadId }) {
  const out = await api('/messages/send', { method: 'POST', body: JSON.stringify(threadId ? { raw, threadId } : { raw }) });
  return { id: out.id, threadId: out.threadId };
}

/** Message ids matching a Gmail search. */
export async function listMessages(q, max = 200) {
  const ids = [];
  let pageToken;
  do {
    const p = new URLSearchParams({ q, maxResults: String(Math.min(100, max - ids.length)) });
    if (pageToken) p.set('pageToken', pageToken);
    const out = await api(`/messages?${p}`);
    for (const m of out.messages || []) ids.push({ id: m.id, threadId: m.threadId });
    pageToken = out.nextPageToken;
  } while (pageToken && ids.length < max);
  return ids;
}

/** Headers only: From, Subject, Date, plus snippet and internalDate. */
export async function getMessage(id, extraHeaders = []) {
  const p = new URLSearchParams({ format: 'metadata' });
  for (const h of ['From', 'To', 'Subject', 'Date', 'Auto-Submitted', 'X-Failed-Recipients', ...extraHeaders]) p.append('metadataHeaders', h);
  const m = await api(`/messages/${encodeURIComponent(id)}?${p}`);
  const headers = Object.fromEntries((m.payload?.headers || []).map((h) => [h.name.toLowerCase(), h.value]));
  return { id: m.id, threadId: m.threadId, internalDate: Number(m.internalDate || 0), snippet: m.snippet || '', labelIds: m.labelIds || [], headers };
}

const b64dec = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

/** The first text/plain part, else the first text/html part (raw HTML). */
function bodyOf(part, want) {
  if (!part) return null;
  if (part.mimeType === want && part.body?.data) return b64dec(part.body.data);
  for (const p of part.parts || []) {
    const t = bodyOf(p, want);
    if (t != null) return t;
  }
  return null;
}

/**
 * Every header plus the body: text, or html when the message has no plain
 * part (the caller turns it into text). Attachments are not fetched.
 */
export async function getMessageFull(id) {
  const m = await api(`/messages/${encodeURIComponent(id)}?format=full`);
  const headers = {};
  for (const h of m.payload?.headers || []) {
    const k = h.name.toLowerCase();
    if (!(k in headers)) headers[k] = h.value; // first wins (Received etc. repeat)
  }
  const text = bodyOf(m.payload, 'text/plain');
  const html = text == null ? bodyOf(m.payload, 'text/html') : null;
  return {
    id: m.id, threadId: m.threadId, internalDate: Number(m.internalDate || 0),
    snippet: m.snippet || '', labelIds: m.labelIds || [], headers, text, html,
  };
}

/** A thread's messages, headers only: who wrote each one and when. */
export async function getThread(id) {
  const p = new URLSearchParams({ format: 'metadata' });
  for (const h of ['From', 'To', 'Subject', 'Date', 'Message-ID']) p.append('metadataHeaders', h);
  const t = await api(`/threads/${encodeURIComponent(id)}?${p}`);
  return (t.messages || []).map((m) => ({
    id: m.id, internalDate: Number(m.internalDate || 0), labelIds: m.labelIds || [],
    headers: Object.fromEntries((m.payload?.headers || []).map((h) => [h.name.toLowerCase(), h.value])),
  }));
}

/* ----------------------------------------------------------------- MIME */

const clean = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();
const wrap76 = (b64) => b64.replace(/.{1,76}/g, (l) => `${l}\r\n`);

/** RFC 2047 encoded-words for non-ASCII header text, split on character boundaries. */
export function encodeHeader(s) {
  const v = clean(s);
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  const parts = [];
  let cur = '';
  for (const ch of v) {
    if (Buffer.byteLength(cur + ch, 'utf8') > 45) { parts.push(cur); cur = ''; }
    cur += ch;
  }
  if (cur) parts.push(cur);
  return parts.map((p) => `=?UTF-8?B?${Buffer.from(p, 'utf8').toString('base64')}?=`).join('\r\n ');
}

function addr(name, email) {
  const n = clean(name).replace(/"/g, '');
  if (!n) return clean(email);
  return `${/^[\x20-\x7e]*$/.test(n) ? `"${n}"` : encodeHeader(n)} <${clean(email)}>`;
}

/**
 * A plain-text email with optional attachments, base64url-encoded for
 * messages.send. Attachments: [{ filename, contentType, data: Buffer }].
 */
export function buildRaw({ fromName, from, to, toName, subject, text, attachments = [], inReplyTo, references }) {
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(clean(to))) throw new GmailError(`Not an email address: ${to}`);
  const boundary = `ja_${randomBytes(12).toString('hex')}`;
  const head = [
    `From: ${addr(fromName, from)}`,
    `To: ${addr(toName, to)}`,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    ...(inReplyTo ? [`In-Reply-To: ${clean(inReplyTo)}`, `References: ${clean(references || inReplyTo)}`] : []),
  ];
  const bodyPart = [
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(Buffer.from(String(text).replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64')),
  ].join('\r\n');
  let mime;
  if (!attachments.length) {
    mime = `${head.join('\r\n')}\r\n${bodyPart}`;
  } else {
    const parts = [bodyPart, ...attachments.map((a) => [
      `Content-Type: ${a.contentType || 'application/octet-stream'}; name="${clean(a.filename)}"`,
      `Content-Disposition: attachment; filename="${clean(a.filename)}"`,
      'Content-Transfer-Encoding: base64',
      '',
      wrap76(Buffer.from(a.data).toString('base64')),
    ].join('\r\n'))];
    mime = `${head.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n`
      + parts.map((p) => `--${boundary}\r\n${p}`).join('\r\n') + `\r\n--${boundary}--\r\n`;
  }
  return b64url(Buffer.from(mime, 'utf8'));
}
