/*
 * JobRight Recommended-list adapter: parser and ingest on a throwaway database.
 * Items copy the shape of GET /swan/recommend/list/jobs recorded on 2026-12-14
 * (docs/JOBRIGHT-API.md §5), trimmed to the keys extension/harvester.js sends.
 */
import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'job-agent-jr-'));
process.env.JOB_AGENT_DB = join(tmp, 'jr.db');
const jr = await import('../lib/jobright.js');
const jrStore = await import('../lib/jobright-store.js');
const store = await import('../lib/dice-store.js');
const { db, upsertJob } = await import('../lib/db.js');
after(() => rmSync(tmp, { recursive: true, force: true }));

const HOURS_AGO = (h) => new Date(Date.now() - h * 3600e3).toISOString().replace('T', ' ').slice(0, 19);

function item(id, title, company, extra = {}) {
  const { jobResult = {}, ...top } = extra;
  return {
    displayScore: 88.4, rankDesc: 'Strong Match',
    jobResult: {
      jobId: id, jobTitle: title, jobSeniority: 'Senior Level', jobLocation: 'Seattle, WA', jobLocations: ['Seattle, WA'],
      jobLocationWorkModels: [{ location: 'Seattle, WA', workModel: ['Hybrid'] }], isRemote: false, workModel: 'Hybrid',
      publishTime: HOURS_AGO(2), salaryDesc: '$150K/yr - $190K/yr', minSalary: 150000, maxSalary: 190000,
      employmentType: 'Full-time', jobSummary: `${company} is hiring a ${title}.`,
      jdResponsibilitySummary: `${title} running AWS infrastructure with Terraform and Kubernetes.`,
      coreResponsibilities: ['Build and run EKS clusters', 'Own Terraform modules'],
      qualifications: { mustHave: ['5+ years with AWS', 'Kubernetes in production'], preferredHave: ['Python'] },
      detailQualifications: { mustHave: { yoe: ['5+ years'], education: [], hardSkill: ['Terraform'], softSkill: [] } },
      skillSummaries: ['Infrastructure as code'], jdCoreSkills: [{ skill: 'AWS', score: 3, type: 'hard_skill' }, { skill: 'Terraform', score: 3, type: 'hard_skill' }],
      originalUrl: `https://job-boards.greenhouse.io/acme/jobs/${id}`, applyLink: `https://job-boards.greenhouse.io/acme/jobs/${id}`,
      isClearanceRequired: false, isCitizenOnly: false, isDeleted: false, applicantsCount: 25, repost: false,
      ...jobResult,
    },
    companyResult: { companyId: `c-${company}`, companyName: company },
    ...top,
  };
}

const count = (sql, ...a) => db.prepare(sql).get(...a).n;

test('an item parses: UTC posted time, yearly pay, remote, Dice guid, text for scoring', () => {
  const p = jr.parseItem(item('p1', 'Cloud Engineer', 'Acme', { jobResult: {
    publishTime: '2026-12-14 17:42:22', jobLocation: 'United States', jobLocations: ['United States'],
    jobLocationWorkModels: [{ location: 'United States', workModel: ['Remote'] }], workModel: 'Remote',
    applyLink: 'https://www.dice.com/job-detail/0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0?utm=jr',
  } }));
  assert.equal(p.postedAt, '2026-12-14T17:42:22.000Z');
  assert.deepEqual(p.pay, { min: 150000, max: 190000, unit: 'year' });
  assert.equal(p.isRemote, true);
  assert.equal(p.diceGuid, '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0');
  assert.deepEqual(p.skills, ['AWS', 'Terraform']);
  assert.match(p.descriptionText, /Kubernetes in production/);
  assert.match(p.descriptionText, /Own Terraform modules/);
  assert.equal(p.url, 'https://jobright.ai/jobs/info/p1');
  assert.equal(p.jobrightScore, 88);
  assert.equal(jr.parseItem({ jobResult: {} }), null);
  assert.equal(jr.diceGuidOf('https://jobs.lever.co/x/1'), null);
});

test('a matching job is shortlisted and listed with its employer apply link; misses are skipped with reasons', () => {
  const r = jrStore.ingestRecommend({ items: [
    item('m1', 'Senior Cloud Engineer', 'Acme Robotics'),
    item('m2', 'Cloud Engineer', 'Gov Systems', { jobResult: { isClearanceRequired: true } }),
    item('m3', 'Cloud Engineer', 'Austin Startup', { jobResult: { jobLocation: 'Austin, TX', jobLocations: ['Austin, TX'], jobLocationWorkModels: [], workModel: 'Onsite' } }),
    item('m4', 'Account Executive', 'Acme Robotics'),
    item('m5', 'Cloud Engineer', 'Gone Inc', { jobResult: { isDeleted: true } }),
  ] });
  assert.equal(r.ok, true);
  assert.equal(r.found, 5);
  assert.equal(r.new, 4);
  assert.equal(r.matched, 1);
  assert.equal(r.skippedDeleted, 1);

  const m1 = store.roleRow('m1');
  assert.equal(m1.status, 'shortlisted');
  assert.equal(m1.source, 'jobright');
  assert.equal(m1.url, 'https://jobright.ai/jobs/info/m1');
  assert.equal(m1.jobrightUrl, 'https://jobright.ai/jobs/info/m1');
  assert.equal(m1.jobrightScore, 88);
  assert.equal(m1.applyUrl, 'https://job-boards.greenhouse.io/acme/jobs/m1');
  assert.equal(m1.applySite, 'Greenhouse');
  assert.equal(m1.applyEffort, 'quick');
  assert.equal(m1.guid, null);
  assert.equal(m1.easyApplyUrl, null);
  assert.equal(m1.w2, 'fulltime');
  assert.ok(m1.score >= 60, `score ${m1.score}`);
  assert.ok(m1.matchedSkills.includes('terraform'));
  assert.ok(m1.postedAt);

  assert.deepEqual(store.roleRow('m2').skipReasons, ['clearance:flag']);
  assert.deepEqual(store.roleRow('m3').skipReasons, ['location']);
  assert.ok(store.roleRow('m4').skipReasons.includes('title'));
  assert.equal(store.roleRow('m5'), null);
  assert.ok(store.cards({ tab: 'matches' }).cards.some((c) => c.jobId === 'm1'));

  // The next hourly read sees the same jobs: nothing new, nothing duplicated.
  const again = jrStore.ingestRecommend({ items: [item('m1', 'Senior Cloud Engineer', 'Acme Robotics', { displayScore: 91 })] });
  assert.equal(again.new, 0);
  assert.equal(again.known, 1);
  assert.equal(count(`SELECT COUNT(*) n FROM jobs WHERE job_id = 'm1'`), 1);
  assert.equal(store.roleRow('m1').jobrightScore, 91);
});

test('a JobRight job that is a Dice post goes to the Dice agent, linked back to JobRight', () => {
  const guid = 'aaaa1111-2222-3333-4444-555566667777';
  const dice = `https://www.dice.com/job-detail/${guid}`;
  const r = jrStore.ingestRecommend({ items: [
    item('d1', 'Site Reliability Engineer', 'Northwind Consulting', { jobResult: { applyLink: dice, originalUrl: dice, salaryDesc: '$70/hr - $80/hr', minSalary: 70, maxSalary: 80, employmentType: 'Contract' } }),
    item('d2', 'Cloud Engineer', 'Elsewhere LLC', { jobResult: { applyLink: 'https://www.dice.com/job-detail/bbbb1111-2222-3333-4444-555566667777', jobLocation: 'Austin, TX', jobLocations: ['Austin, TX'], jobLocationWorkModels: [], workModel: 'Onsite' } }),
  ] });
  assert.equal(r.diceNew, 2);
  assert.equal(r.new, 0);
  assert.equal(count(`SELECT COUNT(*) n FROM jobs WHERE job_id IN ('d1','d2')`), 0, 'no JobRight copy of a Dice post');

  assert.ok(store.pendingDetails().includes(guid), 'the Dice agent reads it next tick');
  assert.ok(!store.pendingDetails().includes('bbbb1111-2222-3333-4444-555566667777'), 'outside Seattle: filtered before any Dice request');
  const row = store.roleRow(`dice:${guid}`);
  assert.equal(row.source, 'dice');
  assert.equal(row.search, 'JobRight');
  assert.equal(row.url, dice);
  assert.equal(row.jobrightUrl, 'https://jobright.ai/jobs/info/d1');
  assert.deepEqual([row.payMin, row.payMax, row.payUnit], [70, 80, 'hour']);

  const again = jrStore.ingestRecommend({ items: [item('d1', 'Site Reliability Engineer', 'Northwind Consulting', { jobResult: { applyLink: dice } })] });
  assert.equal(again.diceKnown, 1);
});

test('a job you applied to through JobRight gets its details but stays applied', () => {
  upsertJob({ jobId: 'a1', title: 'Platform Engineer', company: 'Applied Co', sourceList: 'applied', appliedAt: '2026-12-10T00:00:00Z' });
  assert.equal(store.roleRow('a1'), null, 'Applied-list jobs are not in the sheet until read from Recommended');
  jrStore.ingestRecommend({ items: [item('a1', 'Platform Engineer', 'Applied Co')] });
  const a1 = store.roleRow('a1');
  assert.equal(a1.status, 'applied');
  assert.equal(a1.applied, true);
  assert.equal(a1.appliedAt, '2026-12-10T00:00:00Z', "JobRight's apply time");
  assert.ok(a1.score > 0);
  assert.ok(store.cards({ tab: 'applied' }).cards.some((c) => c.jobId === 'a1'));

  // The same company + title under another JobRight id: you already applied.
  jrStore.ingestRecommend({ items: [item('a2', 'Platform Engineer', 'Applied Co')] });
  assert.deepEqual(store.roleRow('a2').skipReasons, ['applied_before']);
});

test('the same company + title already listed is skipped as a duplicate; skip and applied work on JobRight rows', () => {
  jrStore.ingestRecommend({ items: [item('u1', 'Senior Platform Engineer', 'Twin Corp')] });
  jrStore.ingestRecommend({ items: [item('u2', 'Senior Platform Engineer', 'Twin Corp', { jobResult: { jobLocation: 'Bellevue, WA' } })] });
  assert.equal(store.roleRow('u1').status, 'shortlisted');
  assert.deepEqual(store.roleRow('u2').skipReasons, ['duplicate']);

  assert.equal(store.setJobStatus('u1', 'applied'), 1);
  assert.equal(store.roleRow('u1').status, 'applied');
  assert.equal(store.roleRow('u1').applied, true);
  assert.ok(store.roleRow('u1').appliedAt);
  assert.equal(store.roleRow('u1').emailSent, false);
  assert.equal(store.setJobStatus('u1', 'skipped'), 1);
  assert.deepEqual(store.roleRow('u1').skipReasons, ['manual']);
  assert.equal(store.roleRow('u1').applied, false, 'moving off applied by hand clears it');
});

test('bad input is refused; poll runs are kept per site', () => {
  assert.equal(jrStore.ingestRecommend({}).ok, false);
  jrStore.recordRun({ trigger: 'manual', pages: 2, found: 40, newJobs: 3, matched: 1 });
  assert.equal(jrStore.runs()[0].found, 40);
  assert.equal(store.diceStats().lastJobrightRun.found, 40);
  assert.equal(store.diceStats().lastRun, null, 'no Dice run recorded');
});
