/*
 * Targeting rules added 2026-12-15: the clearance switch, no-contact companies
 * (jobs fine, people not), companies where any engineer title counts, Dice's
 * stray C2C tag on full-time jobs, the employer behind a Dice-named job,
 * JobRight's annualized hourly pay, and re-judging jobs already skipped.
 */
import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'job-agent-rules-'));
process.env.JOB_AGENT_DB = join(tmp, 'rules.db');
const { getConfig, isNoContactCompany, isExcludedCompany, skipsClearance } = await import('../lib/config.js');
const dice = await import('../lib/dice.js');
const { parseItem } = await import('../lib/jobright.js');
const { db } = await import('../lib/db.js');
const leads = await import('../lib/leads.js');
after(() => rmSync(tmp, { recursive: true, force: true }));

const base = getConfig();
const withRules = (over) => ({
  ...base,
  exclude: { ...base.exclude, ...over.exclude },
  titles: { ...base.titles, ...over.titles },
  _excludedCompact: base._excludedCompact,
  _noContactCompact: (over.exclude?.no_contact_companies || []).map((x) => x.toLowerCase().replace(/[^a-z0-9]+/g, '')),
});

test('no-contact companies: jobs pass, people are off limits', () => {
  const cfg = withRules({ exclude: { no_contact_companies: ['Hooli'] } });
  assert.equal(isExcludedCompany('Hooli, Inc.', cfg), false);
  assert.equal(isNoContactCompany('Hooli, Inc.', cfg), true);
  assert.equal(isNoContactCompany('Initech', cfg), true, 'excluded companies are no-contact too');
  assert.equal(isNoContactCompany('Wonka', cfg), false);
  assert.deepEqual(dice.prefilter({ title: 'Site Reliability Engineer', company: 'Hooli', location: 'Remote', isRemote: true, workplaceTypes: ['Remote'] }, cfg), []);
});

test('clearance skips only while exclude.skip_clearance is on', () => {
  const j = { title: 'Cloud Engineer', company: 'Wonka', employmentType: 'Full-time' };
  const d = { descriptionText: 'Active TS/SCI clearance required.', contractTypes: [] };
  assert.equal(skipsClearance(base), true, 'default on');
  assert.ok(dice.postfilter(j, d, base).some((w) => w.startsWith('clearance')));
  const off = withRules({ exclude: { skip_clearance: false } });
  assert.equal(dice.postfilter(j, d, off).some((w) => w.startsWith('clearance')), false);
});

test('open_companies: any engineer title there counts, hardware still not', () => {
  const cfg = withRules({ titles: { open_companies: ['Contoso'], exclude: [...base.titles.exclude, 'electrical engineer'] } });
  assert.equal(dice.titleMatch('Lead Principal Systems Software Engineer', cfg, 'Wonka'), null);
  assert.equal(dice.titleMatch('Lead Principal Systems Software Engineer', cfg, 'Contoso'), '~contoso');
  assert.equal(dice.titleMatch('Principal Electrical Engineer, Server Platform', cfg, 'Contoso'), null);
  assert.equal(dice.titleMatch('Product Manager', cfg, 'Contoso'), null, 'engineer titles only');
});

test('a stray C2C tag does not make a full-time job "no W2"', () => {
  assert.equal(dice.w2Status({ contractTypes: ['CONTRACT_CORP_TO_CORP'], employmentType: 'Full-time' }), 'fulltime');
  assert.equal(dice.w2Status({ contractTypes: ['CONTRACT_CORP_TO_CORP'], employmentType: 'Full-time, Third Party' }), 'no');
  assert.equal(dice.w2Status({ contractTypes: ['CONTRACT_CORP_TO_CORP'], employmentType: 'Contract' }), 'no');
  assert.equal(dice.w2Status({ contractTypes: [], employmentType: 'Full-time', text: 'C2C only' }), 'no');
});

test('the employer behind a job the board lists under its own name', () => {
  assert.equal(dice.employerFromUrl('http://www.metacareers.com/jobs'), 'Meta');
  assert.equal(dice.employerFromUrl('https://eeho.fa.us2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_45001/job/1'), 'Oracle');
  assert.equal(dice.employerFromUrl('https://acme.wd5.myworkdayjobs.com/x'), 'Acme');
  assert.equal(dice.employerFromUrl('https://job-boards.greenhouse.io/hooli/jobs/1'), 'Hooli');
  assert.equal(dice.employerFromUrl('https://click.appcast.io/t/x'), null);
  assert.equal(dice.employerFromUrl('not a url'), null);
  assert.equal(dice.isBoardName('Dice'), true);
  assert.equal(dice.isBoardName('Dice Holdings Research'), false);
});

test('JobRight hourly pay stays hourly (its min/maxSalary are annualized)', () => {
  const p = parseItem({ jobResult: { jobId: 'h1', jobTitle: 'SRE', salaryDesc: '$55/hr - $60/hr', minSalary: 114400, maxSalary: 124800 }, companyResult: { companyName: 'Wonka' } });
  assert.deepEqual([p.pay.min, p.pay.max, p.pay.unit], [55, 60, 'hour']);
  const y = parseItem({ jobResult: { jobId: 'y1', jobTitle: 'SRE', salaryDesc: '$150K/yr - $180K/yr', minSalary: 150000, maxSalary: 180000 }, companyResult: { companyName: 'Wonka' } });
  assert.deepEqual([y.pay.min, y.pay.max, y.pay.unit], [150000, 180000, 'year']);
});

test('rejudge reopens jobs a rule no longer skips, keeps your own skips', () => {
  const ins = db.prepare(`INSERT INTO jobs (job_id, title, company, location, work_model, employment, source, first_seen, last_seen, status, status_at, fit_flags, dedupe_key, description, detail_at)
    VALUES (?, ?, ?, 'Remote', 'Remote', 'Full-time', 'jobright', ?, ?, 'skipped', ?, ?, ?, ?, ?)`);
  const ts = new Date().toISOString();
  ins.run('jobright:c1', 'Site Reliability Engineer', 'Wonka', ts, ts, ts, '["clearance:ts/sci"]', 'wonka|sre1', 'Kubernetes Terraform AWS. TS/SCI clearance required.', ts);
  ins.run('jobright:c2', 'Platform Engineer', 'Wonka', ts, ts, ts, '["manual"]', 'wonka|pe', 'Kubernetes. TS/SCI clearance required.', ts);
  ins.run('jobright:c3', 'Barista', 'Wonka', ts, ts, ts, '["title"]', 'wonka|barista', 'Coffee.', ts);

  const on = leads.rejudge(base, { force: true });
  assert.equal(on.reopened.length, 0, 'with the clearance skip on nothing reopens');

  const off = withRules({ exclude: { skip_clearance: false } });
  const r = leads.rejudge(off, { force: true });
  assert.deepEqual(r.reopened.map((x) => x.jobId), ['jobright:c1']);
  const st = (id) => db.prepare('SELECT status, fit_flags FROM jobs WHERE job_id = ?').get(id);
  assert.notEqual(st('jobright:c1').status, 'skipped');
  assert.equal(st('jobright:c1').fit_flags, null);
  assert.equal(st('jobright:c2').status, 'skipped', 'manual skips stay');
  assert.equal(st('jobright:c3').status, 'skipped');
});

test('a clearance job needs 70 (fit or board score) to be shortlisted', () => {
  const cfg = withRules({ exclude: { skip_clearance: false, clearance_min_score: 70 } });
  assert.equal(dice.shortlistStatus(65, {}, cfg), 'shortlisted');
  assert.equal(dice.shortlistStatus(65, { clearance: true }, cfg), 'scored');
  assert.equal(dice.shortlistStatus(65, { clearance: true, boardScore: 86 }, cfg), 'shortlisted');
  assert.equal(dice.shortlistStatus(50, { clearance: true, boardScore: 95 }, cfg), 'scored', 'still needs the general minimum');
  assert.equal(dice.shortlistStatus(72, { clearance: true }, cfg), 'shortlisted');
  assert.equal(dice.needsClearance('Must hold an active TS/SCI.', cfg), true);
  assert.equal(dice.needsClearance('Kubernetes, AWS.', cfg), false);
});
