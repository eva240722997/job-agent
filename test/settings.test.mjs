/*
 * The Settings page back end on a temp copy of the example config: read,
 * validated saves with backups, the Gmail client upload, no secrets out,
 * the email preview, and the HTTP routes behind the same-origin check.
 */
import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, copyFileSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const ROOT = resolve(import.meta.dirname, '..');
const tmp = mkdtempSync(join(tmpdir(), 'job-agent-settings-'));
const CFG = join(tmp, 'targeting.json');
copyFileSync(join(ROOT, 'config/targeting.example.json'), CFG);
process.env.JOB_AGENT_CONFIG = CFG;
process.env.JOB_AGENT_BACKUP_DIR = join(tmp, 'backups');
process.env.JOB_AGENT_DB = join(tmp, 'settings.db');
process.env.GMAIL_CLIENT_PATH = join(tmp, 'client.json');
process.env.GMAIL_TOKEN_PATH = join(tmp, 'token.json');
const settings = await import('../lib/settings.js');
const gmail = await import('../lib/gmail.js');
const mailer = await import('../lib/mailer.js');
const { composeDice } = await import('../lib/mail-templates.js');
const { refreshConfig } = await import('../lib/config.js');
after(() => rmSync(tmp, { recursive: true, force: true }));

const fileJson = () => JSON.parse(readFileSync(CFG, 'utf8'));
const backups = () => { try { return readdirSync(join(tmp, 'backups')); } catch { return []; } };

test('read: every setting with its rule, the file in use, résumé check', () => {
  const s = settings.readSettings({ gmail, mailer });
  assert.equal(s.file, CFG);
  assert.equal(s.isExample, false);
  assert.equal(s.values['candidate.name'], 'Alex Doe');
  assert.equal(s.values['mail.pitch.role'], 'Cloud Engineer');
  assert.deepEqual(s.values['mail.send_hours'], [8, 17]);
  assert.equal(s.rules['mail.daily_cap'].type, 'int');
  assert.equal(s.files.resume.found, false, 'the example résumé path does not exist');
  assert.equal(s.gmail.client, null);
  assert.equal(s.gmail.connected, false);
});

test('a valid update is saved, merged in place, with a backup; other keys survive', () => {
  const before = fileJson();
  const r = settings.saveSettings({
    'mail.daily_cap': 15,
    mail: { pitch: { role: 'Site Reliability Engineer' }, send_days: [5, 1, 3, 3] },
    'titles.exclude': 'intern\n sales \n\nintern\n',
    'dice.searches': JSON.stringify([{ name: 'SRE', query: 'sre', location: 'Remote' }]),
    'dice.active_hours': ['6', '22'],
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.changed.sort(), ['dice.active_hours', 'dice.searches', 'mail.daily_cap', 'mail.pitch.role', 'mail.send_days', 'titles.exclude']);
  assert.equal(backups().length, 1);
  const after = fileJson();
  assert.equal(after.mail.daily_cap, 15);
  assert.equal(after.mail.pitch.role, 'Site Reliability Engineer');
  assert.deepEqual(after.mail.send_days, [1, 3, 5]);
  assert.deepEqual(after.titles.exclude, ['intern', 'sales']);
  assert.deepEqual(after.dice.active_hours, [6, 22]);
  assert.deepEqual(after.dice.searches, [{ name: 'SRE', query: 'sre', location: 'Remote' }]);
  // keys the page doesn't know, and the order of everything, are kept
  assert.deepEqual(Object.keys(after), Object.keys(before));
  assert.deepEqual(Object.keys(after.mail), Object.keys(before.mail));
  assert.equal(after._readme, before._readme);
  assert.equal(after.mail._notes, before.mail._notes);
  assert.deepEqual(after.caps, before.caps);
  assert.equal(refreshConfig().mail.daily_cap, 15, 'the running config sees it');
  // saving the same values again changes nothing and makes no backup
  const again = settings.saveSettings({ 'mail.daily_cap': 15 });
  assert.deepEqual(again.changed, []);
  assert.equal(backups().length, 1);
});

test('invalid values are refused field by field and nothing is written', () => {
  const text = readFileSync(CFG, 'utf8');
  const n = backups().length;
  const bad = {
    'mail.daily_cap': 101,
    'mail.hard_max': 150,
    'mail.send_hours': [17, 8],
    'mail.spacing_minutes': [0, 5],
    'mail.timezone': 'Mars/Base',
    'mail.send_days': [1, 9],
    'mail.auto_email_kinds': ['person', 'robot'],
    'candidate.email': 'not-an-email',
    'candidate.linkedin': 'http://insecure.example',
    'locations.relocation_states': ['Washington'],
    'dice.searches': '[{"name":"x"}]',
    'indeed.extra_locations': 'not json',
    'dice.posted': 'TODAY',
    'mail.resume_filename': 'resume.docx',
    'nope.setting': 1,
    'mail.pitch.intro': 'x'.repeat(601),
  };
  const r = settings.saveSettings({ ...bad, 'mail.reply_check_minutes': 15 });
  assert.equal(r.ok, false);
  for (const k of Object.keys(bad)) assert.ok(r.errors[k], `${k} should be refused`);
  assert.ok(!r.errors['mail.reply_check_minutes'], 'a good field is not flagged');
  assert.match(r.errors['dice.searches'], /needs "query"/);
  assert.match(r.errors['indeed.extra_locations'], /not valid JSON/);
  assert.equal(readFileSync(CFG, 'utf8'), text, 'all or nothing: the good field was not saved either');
  assert.equal(backups().length, n);
  // rules across fields
  const x = settings.saveSettings({ 'mail.hard_max': 10, 'mail.daily_cap': 12 });
  assert.match(x.errors['mail.daily_cap'], /hard max/);
  const y = settings.saveSettings({ 'pay.salary_target': 1000 });
  assert.match(y.errors['pay.salary_target'], /below the salary floor/);
  assert.equal(readFileSync(CFG, 'utf8'), text);
});

test('the Gmail client upload takes only a Desktop app client, chmod 600', () => {
  const installed = { installed: { client_id: '1234567890-abc.apps.googleusercontent.com', project_id: 'job-agent-1', client_secret: 'GOCSPX-SECRET123', redirect_uris: ['http://localhost'] } };
  const web = { web: { client_id: '1-x.apps.googleusercontent.com', client_secret: 's' } };
  assert.match(settings.saveGmailClient(web, gmail.CLIENT_PATH).error, /Web application.*Desktop app/);
  assert.match(settings.saveGmailClient({ installed: { client_id: '1-x.apps.googleusercontent.com' } }, gmail.CLIENT_PATH).error, /client_secret is missing/);
  assert.match(settings.saveGmailClient('{oops', gmail.CLIENT_PATH).error, /not JSON/);
  assert.match(settings.saveGmailClient({ installed: { client_id: 'abc', client_secret: 's' } }, gmail.CLIENT_PATH).error, /client_id/);
  assert.match(settings.saveGmailClient({ type: 'service_account' }, gmail.CLIENT_PATH).error, /service-account/);
  assert.equal(gmail.hasClient(), false, 'nothing written for a bad file');
  const ok = settings.saveGmailClient(JSON.stringify(installed), gmail.CLIENT_PATH);
  assert.equal(ok.ok, true);
  assert.ok(!JSON.stringify(ok).includes('SECRET123'));
  assert.equal(statSync(gmail.CLIENT_PATH).mode & 0o777, 0o600);
  assert.equal(gmail.readClient().clientId, installed.installed.client_id);
});

test('GET never carries the client secret or the token', () => {
  writeFileSync(gmail.TOKEN_PATH, JSON.stringify({ access_token: 'ya29.ACCESS', refresh_token: '1//REFRESHTOKEN', expires_at: Date.now() + 3e6 }));
  mailer.setSetting('mail.account', 'alex.doe@example.com');
  const s = settings.readSettings({ gmail, mailer });
  assert.equal(s.gmail.connected, true);
  assert.equal(s.gmail.accountMatches, true);
  assert.equal(s.gmail.client.kind, 'desktop');
  const out = JSON.stringify(s);
  for (const secret of ['SECRET123', 'GOCSPX', 'ya29.ACCESS', 'REFRESHTOKEN']) assert.ok(!out.includes(secret), secret);
});

test('the preview uses unsaved pitch values and saves nothing', () => {
  const text = readFileSync(CFG, 'utf8');
  const p = settings.previewEmails({ 'mail.pitch.role': 'Platform Engineer', 'mail.signature': 'Alex\nalex.doe@example.com' }, { composeDice, me: mailer.me });
  assert.match(p.person.subject, /Platform Engineer$/);
  assert.match(p.person.text, /^Hi Jordan,/);
  assert.match(p.person.text, /Alex\nalex\.doe@example\.com$/);
  assert.match(p.ats.subject, /^Application: /);
  assert.match(p.relocation.text, /happy to relocate to Portland, OR/);
  assert.equal(readFileSync(CFG, 'utf8'), text);
});

test('HTTP: /settings, /api/settings, and cross-site writes refused', async () => {
  const port = await new Promise((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port: n } = s.address(); s.close(() => ok(n)); }); });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(port), JOB_AGENT_NO_MAILER: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) { try { await fetch(`${base}/health`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    const page = await fetch(`${base}/settings`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>Settings · Job Agent<\/title>/);
    const get = await (await fetch(`${base}/api/settings`)).text();
    assert.ok(get.includes('"candidate.name"'));
    assert.ok(!/SECRET123|REFRESHTOKEN|client_secret|refresh_token/.test(get));
    const foreign = await fetch(`${base}/api/settings`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{"mail.daily_cap":1}' });
    assert.equal(foreign.status, 403);
    const bad = await fetch(`${base}/api/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"mail.daily_cap":1000}' });
    assert.equal(bad.status, 400);
    assert.ok((await bad.json()).errors['mail.daily_cap']);
    const good = await fetch(`${base}/api/settings`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: '{"mail.daily_cap":9}' });
    assert.equal(good.status, 200);
    assert.equal(fileJson().mail.daily_cap, 9);
    const web = await fetch(`${base}/api/settings/gmail-client`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ json: '{"web":{"client_id":"1-x.apps.googleusercontent.com","client_secret":"s"}}' }) });
    assert.equal(web.status, 400);
  } finally {
    child.kill();
  }
});
