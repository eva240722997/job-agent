/*
 * End-to-end: spawn the real MCP server on a seeded temp database and speak
 * JSON-RPC to it over stdio, exactly as Claude Code does.
 */
import { test, before, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { migrate } from '../lib/migrations.js';

const tmp = mkdtempSync(join(tmpdir(), 'job-agent-mcp-'));
const dbPath = join(tmp, 'mcp.db');
let child, nextId = 1;
const waiting = new Map();
const stray = [];

function seed() {
  const db = new DatabaseSync(dbPath);
  migrate(db);
  const ts = new Date().toISOString();
  const job = db.prepare(`INSERT INTO jobs (job_id,title,company,location,source_list,score,first_seen,last_seen,status,status_at,fit_score)
                          VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  job.run('j1', 'Cloud Engineer', 'Acme Cloud', 'Seattle, WA', 'recommend', 91, ts, ts, 'shortlisted', ts, 82);
  job.run('j2', 'Site Reliability Engineer', 'Initech', 'Kirkland, WA', 'recommend', 95, ts, ts, 'shortlisted', ts, 90);
  job.run('j3', 'Platform Engineer', 'Globex', 'Remote', 'applied', 70, ts, ts, 'applied', ts, null);
  const src = db.prepare(`INSERT INTO job_sources VALUES (?,?,?,?,?,?,?,?)`);
  src.run('jobright', 'j1', 'j1', 'https://jobright.ai/jobs/info/j1', 'recommend', 91, ts, ts);
  src.run('linkedin', '4100000001', 'j1', 'https://www.linkedin.com/jobs/view/4100000001', 'search', null, ts, ts);
  src.run('jobright', 'j2', 'j2', null, 'recommend', 95, ts, ts);
  src.run('jobright', 'j3', 'j3', null, 'applied', 70, ts, ts);
  const person = db.prepare(`INSERT INTO contacts (linkedin_url,full_name,company,email,email_status,relationship,first_seen,last_seen)
                             VALUES (?,?,?,?,?,?,?,?)`);
  person.run('https://www.linkedin.com/in/p1', 'Pat Ortiz', 'Acme Cloud', 'pat@acme.example', 'found', 'previous_company', ts, ts);
  person.run('https://www.linkedin.com/in/p2', 'Sam Recruiter', 'Acme Cloud', null, 'unknown', null, ts, ts);
  db.prepare(`INSERT INTO job_contacts (job_id, contact_id, bucket) VALUES ('j1',1,'previous_company'), ('j1',2,'beyond_network')`).run();
  db.prepare(`INSERT INTO outreach (key,job_id,contact_id,channel,body_text,status,created_at,updated_at)
              VALUES ('j1|1|email|initial','j1',1,'email','Hi Pat','drafted',?,?)`).run(ts, ts);
  db.close();
}

function call(method, params) {
  const id = nextId++;
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout waiting for ${method}`)), 5000);
    waiting.set(id, (m) => { clearTimeout(t); res(m); });
  });
}
const tool = async (name, args = {}) => {
  const r = await call('tools/call', { name, arguments: args });
  assert.ok(r.result, JSON.stringify(r));
  return { isError: !!r.result.isError, text: r.result.content[0].text };
};
const toolJson = async (name, args) => {
  const r = await tool(name, args);
  assert.equal(r.isError, false, r.text);
  return JSON.parse(r.text);
};

before(() => {
  seed();
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'mcp/server.js'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, JOB_AGENT_DB: dbPath, PORT: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line); // every stdout line must be JSON-RPC
    const cb = waiting.get(msg.id);
    if (cb) { waiting.delete(msg.id); cb(msg); } else stray.push(msg);
  });
});

after(() => {
  child?.kill();
  rmSync(tmp, { recursive: true, force: true });
});

test('initialize negotiates the protocol and announces tools', async () => {
  const r = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  assert.equal(r.result.protocolVersion, '2025-06-18');
  assert.deepEqual(r.result.capabilities, { tools: { listChanged: false } });
  assert.equal(r.result.serverInfo.name, 'job-agent');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const old = await call('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(old.result.protocolVersion, '2025-11-25', 'unknown version -> our latest');
});

test('tools/list exposes the three read-only tools with schemas', async () => {
  const r = await call('tools/list', {});
  const names = r.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['job_get', 'jobs_list', 'pipeline_status']);
  for (const t of r.result.tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.handler, undefined, 'handlers stay server-side');
  }
});

test('pipeline_status summarises the seeded pipeline', async () => {
  const s = await toolJson('pipeline_status');
  assert.equal(s.candidate.name, 'Alex Doe');
  assert.equal(s.jobs.total, 3);
  assert.deepEqual(s.jobs.byStatus, { shortlisted: 2, applied: 1 });
  assert.equal(s.jobs.atExcludedCompanies, 1);
  assert.deepEqual(s.jobs.bySource, { jobright: 3, linkedin: 1 });
  assert.equal(s.people.total, 2);
  assert.equal(s.people.formerColleagues, 1);
  assert.equal(s.outreach.awaitingApproval, 1);
  assert.equal(s.dashboard.running, false);
  assert.ok(s.targeting.excludedCompanies.includes('Initech'));
});

test('jobs_list hides excluded companies unless asked', async () => {
  const r = await toolJson('jobs_list', { status: 'shortlisted' });
  assert.deepEqual(r.jobs.map((j) => j.jobId), ['j1']);
  assert.equal(r.jobs[0].sources, 'jobright,linkedin');
  assert.equal(r.jobs[0].people, 2);
  assert.equal(r.jobs[0].peopleWithEmail, 1);

  const all = await toolJson('jobs_list', { status: ['shortlisted'], include_excluded: true, sort: 'fit' });
  assert.deepEqual(all.jobs.map((j) => [j.jobId, j.excluded]), [['j2', true], ['j1', false]]);

  const li = await toolJson('jobs_list', { source: 'linkedin' });
  assert.deepEqual(li.jobs.map((j) => j.jobId), ['j1']);

  const q = await toolJson('jobs_list', { query: 'globex', limit: 500 });
  assert.equal(q.total, 1);
});

test('job_get returns people, sources and outreach for one job', async () => {
  const j = await toolJson('job_get', { job_id: 'j1' });
  assert.equal(j.title, 'Cloud Engineer');
  assert.equal(j.sources.length, 2);
  assert.deepEqual(j.people.map((p) => [p.name, p.relationship, p.excluded]),
    [['Pat Ortiz', 'previous_company', false], ['Sam Recruiter', null, false]]);
  assert.equal(j.outreach[0].status, 'drafted');
});

test('tool errors come back as isError results, protocol errors as JSON-RPC errors', async () => {
  const missing = await tool('job_get', { job_id: 'nope' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /no job with id nope/);

  const badStatus = await tool('jobs_list', { status: 'hired' });
  assert.equal(badStatus.isError, true);

  const unknownTool = await call('tools/call', { name: 'send_everything', arguments: {} });
  assert.equal(unknownTool.error.code, -32602);

  const unknownMethod = await call('resources/list', {});
  assert.equal(unknownMethod.error.code, -32601);

  assert.equal((await call('ping', {})).result && true, true);
  assert.deepEqual(stray, [], 'no unsolicited stdout messages (notifications got no reply)');
});
