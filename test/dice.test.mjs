/*
 * Dice adapter: parser, classifiers, and the ingest pipeline end to end on a
 * throwaway database. Fixtures copy the shape of the real RSC payloads
 * recorded on 2026-12-14 (docs/DICE-API.md): results embedded as
 * {"data":[…],"meta":{…}}, the recruiter in initialData, the apply-to email in
 * applicationDetail, and the description in a byte-length-prefixed T row.
 */
import { test, before, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'job-agent-dice-'));
process.env.JOB_AGENT_DB = join(tmp, 'dice.db');
const dice = await import('../lib/dice.js');
const store = await import('../lib/dice-store.js');
after(() => rmSync(tmp, { recursive: true, force: true }));

/* -------------------------------------------------------------- fixtures */

const job = (guid, title, company, extra = {}) => ({
  id: `id-${guid}`, guid, title, summary: `${title} summary`, postedDate: '2026-12-14T15:07:22Z',
  modifiedDate: '2026-12-14T15:07:22Z', jobLocation: { city: 'Seattle', region: 'WA', displayName: 'Seattle, Washington, USA' },
  detailsPageUrl: `https://www.dice.com/job-detail/${guid}`, salary: '$70 - $80/hr', companyName: company,
  employmentType: 'Contract', employerType: 'Recruiter', easyApply: true, workplaceTypes: ['Hybrid'], isRemote: false,
  ...extra,
});

function searchRsc(jobs) {
  const list = { data: jobs, meta: { currentPage: 1, pageCount: 1, pageSize: 30, totalResults: jobs.length, sortBy: 'relevance', searchId: 's-1' }, _links: { self: { href: '/v1/dice/jobs/search?fields=id%7Cguid' } } };
  return [
    '0:{"P":null,"b":"build"}',
    '2e:["$","$L30",null,{"facets":{"data":[1,2]}}]',
    `5:["$","$L31",null,{"isSplitView":true,"jobList":${JSON.stringify(list)}}]`,
    '6:["$","div",null,{}]',
  ].join('\n') + '\n';
}

const ld = (descr, salary) => JSON.stringify({ '@context': 'https://schema.org', '@type': 'JobPosting', title: 'x', description: `${descr}<p>padding so the JSON-LD is the larger chunk</p>`, employmentType: 'CONTRACTOR', hiringOrganization: { name: 'Northwind' }, ...(salary ? { baseSalary: { '@type': 'MonetaryAmount', currency: 'USD', ...salary } } : {}) });

function detailRsc({ email = 'RShah5@northwind.example', type = 'APPLY_TO_EMAIL', recruiter = true, types = ['CONTRACT_W2', 'CONTRACT_CORP_TO_CORP'], html, salary = { minValue: 60, maxValue: 65 } }) {
  const descr = html ?? '<p>Client: Microsoft</p><ul><li>AWS, Terraform — Kubernetes ✓ on-call</li></ul><p>Call 425-555-0199 or mail recruiter@northwind.example</p>';
  const rec = recruiter ? `{"id":"r-1","firstName":"Ravi","lastName":"Shah","jobTitle":"Recruiter","company":{"name":"Northwind Consulting"},"privateEmailVisible":false,"fullName":"Ravi Shah"}` : 'null';
  return [
    `a5:["$","div",null,{"recruiterId":"r-1","initialData":${rec}}]`,
    `b0:["$","div",null,{"applyButtonData":{"jobApplyData":{"applicationDetail":{"type":"${type}","url":null,"email":${email ? `"${email}"` : 'null'},"ccEmail":null},"employmentDetail":{"contract":{"types":${JSON.stringify(types)},"term":"12 Months"}}}},"skills":["AWS","Terraform","Kubernetes"]}]`,
    // like the real page: a JSON-LD JobPosting (bigger) and the description, both via __html
    'c0:["$","script",null,{"type":"application/ld+json","dangerouslySetInnerHTML":{"__html":"$99"}}]',
    'c1:["$","div",null,{"dangerouslySetInnerHTML":{"__html":"$9a"}}]',
    `99:T${Buffer.byteLength(ld(descr, salary), 'utf8').toString(16)},${ld(descr, salary)}96:T10,eyJhbGciOiJSUzI1`,
    `9a:T${Buffer.byteLength(descr, 'utf8').toString(16)},${descr}d0:["$","p",null,{}]`,
    '',
  ].join('\n');
}

/* ---------------------------------------------------------------- parsing */

test('parseSearch finds the embedded result list and normalizes jobs', () => {
  const r = dice.parseSearch(searchRsc([job('g-1', 'Senior Site Reliability Engineer', 'Northwind Consulting')]));
  assert.equal(r.jobs.length, 1);
  assert.equal(r.meta.pageCount, 1);
  const j = r.jobs[0];
  assert.equal(j.guid, 'g-1');
  assert.equal(j.company, 'Northwind Consulting');
  assert.equal(j.location, 'Seattle, Washington, USA');
  assert.deepEqual(j.workplaceTypes, ['Hybrid']);
  assert.equal(j.url, 'https://www.dice.com/job-detail/g-1');
});

test('parseSearch returns null when there is no result list', () => {
  assert.equal(dice.parseSearch('0:{"P":null}\n<html>login</html>'), null);
});

test('parseDetail reads recruiter, apply email, contract terms and the T-row description (multibyte safe)', () => {
  const d = dice.parseDetail(detailRsc({}));
  assert.equal(d.applyType, 'email');
  assert.equal(d.applyEmail, 'rshah5@northwind.example');
  assert.deepEqual(d.recruiter, { id: 'r-1', firstName: 'Ravi', lastName: 'Shah', fullName: 'Ravi Shah', title: 'Recruiter', company: 'Northwind Consulting' });
  assert.deepEqual(d.contractTypes, ['CONTRACT_W2', 'CONTRACT_CORP_TO_CORP']);
  assert.equal(d.contractTerm, '12 Months');
  assert.deepEqual(d.skills, ['AWS', 'Terraform', 'Kubernetes']);
  assert.match(d.descriptionText, /^Client: Microsoft\n• AWS, Terraform — Kubernetes ✓ on-call\nCall 425-555-0199/);
  assert.ok(!d.descriptionText.includes('d0:'), 'T row stops at its byte length');
  assert.ok(!d.descriptionText.includes('schema.org') && !d.descriptionText.includes('padding'), 'description, not the JSON-LD');
  assert.deepEqual(d.pay, { min: 60, max: 65, unit: 'hour' });
  assert.equal(d.ldEmploymentType, 'CONTRACTOR');
});

test('a "Depends on Experience" card gets its pay from the JSON-LD', () => {
  store.ingestSearch({ searchId, rsc: searchRsc([job('p-1', 'Cloud Engineer', 'DOE Co', { salary: 'Depends on Experience' })]) });
  store.ingestDetail({ guid: 'p-1', rsc: detailRsc({ salary: { minValue: 85, maxValue: 95 } }) });
  const r = store.roles().find((x) => x.guid === 'p-1');
  assert.deepEqual([r.payMin, r.payMax, r.payUnit], [85, 95, 'hour']);
  store.ingestSearch({ searchId, rsc: searchRsc([job('p-2', 'Cloud Engineer', 'Low Co', { salary: 'DOE' })]) });
  store.ingestDetail({ guid: 'p-2', rsc: detailRsc({ salary: { minValue: 35, maxValue: 40 } }) });
  assert.deepEqual(store.roles().find((x) => x.guid === 'p-2').skipReasons, ['pay_below_floor']);
});

/* --------------------------------------------------------- classification */

test('parsePay handles hourly, yearly, bare ranges and DOE', () => {
  assert.deepEqual(dice.parsePay('$70 - $80/hr'), { min: 70, max: 80, unit: 'hour' });
  assert.deepEqual(dice.parsePay('USD 75.00 - 80.00 per hour'), { min: 75, max: 80, unit: 'hour' });
  assert.deepEqual(dice.parsePay('USD 143,400.00 - 202,575.00 per year'), { min: 143400, max: 202575, unit: 'year' });
  assert.deepEqual(dice.parsePay('80 - 90'), { min: 80, max: 90, unit: 'hour' });
  assert.deepEqual(dice.parsePay('$150k - $170k'), { min: 150000, max: 170000, unit: 'year' });
  assert.deepEqual(dice.parsePay('Depends on Experience'), { min: null, max: null, unit: null });
});

test('emailKind separates people, ATS inboxes and shared mailboxes', () => {
  assert.equal(dice.emailKind('rshah5@northwind.example'), 'person');
  assert.equal(dice.emailKind('abc123@ceipalsubsrouting.com'), 'ats');
  assert.equal(dice.emailKind('x@mail.oorwin.ai'), 'ats');
  assert.equal(dice.emailKind('jobs@acme.com'), 'shared');
  assert.equal(dice.emailKind('hr.team@acme.com'), 'shared');
  assert.equal(dice.emailKind(null), null);
});

test('w2Status reads contract types first, then the text', () => {
  assert.equal(dice.w2Status({ contractTypes: ['CONTRACT_W2'] }), 'yes');
  assert.equal(dice.w2Status({ contractTypes: ['CONTRACT_CORP_TO_CORP', 'CONTRACT_INDEPENDENT'] }), 'no');
  assert.equal(dice.w2Status({ text: 'Only C2C only, no W2' }), 'no');
  assert.equal(dice.w2Status({ text: 'Long term W2 role' }), 'yes');
  assert.equal(dice.w2Status({ employmentType: 'Full-time' }), 'fulltime');
  assert.equal(dice.w2Status({}), 'unknown');
});

test('endClient, phone and extra emails come out of the description', () => {
  assert.equal(dice.endClient('Job Title: SRE\nClient : MICROSOFT\nLocation: Bellevue'), 'MICROSOFT');
  assert.equal(dice.endClient('End Client - T-Mobile Location: Bothell'), 'T-Mobile');
  assert.equal(dice.endClient('Our client is looking for an SRE'), null);
  assert.equal(dice.phoneInText('reach me at (206) 555-0142 x2'), '(206) 555-0142');
  assert.equal(dice.phoneInText('ID 12345678901234'), null);
  assert.deepEqual(dice.emailsInText('send to a@b.com or A@B.com, not noreply@x.com or c@dice.com', ['z@z.com']), ['a@b.com']);
});

test('isAgency trusts signals over Dice\'s employerType label', () => {
  assert.equal(dice.isAgency({ company: 'Decision Six Inc.', employerType: 'Direct Hire', text: 'W2/C2C ok' }), true);
  assert.equal(dice.isAgency({ company: 'StoneGate-Technologies LLC', employerType: 'Direct Hire', text: '' }), true);
  assert.equal(dice.isAgency({ company: 'Costco Wholesale Corporation', employerType: 'Direct Hire', text: 'Join our team' }), false);
});

test('prefilter: title, excluded company, location, pay floor', () => {
  const ok = dice.parseSearch(searchRsc([job('a', 'Sr. Cloud Engineer', 'Acme')])).jobs[0];
  assert.deepEqual(dice.prefilter(ok), []);
  const sap = { ...ok, title: 'SAP ABAP Developer' };
  assert.deepEqual(dice.prefilter(sap), ['title']);
  assert.ok(dice.prefilter({ ...ok, company: 'Initech, Inc.' }).includes('excluded_company'));
  assert.ok(dice.prefilter({ ...ok, location: 'Austin, TX', city: 'Austin', workplaceTypes: ['On-Site'] }).includes('location'));
  assert.deepEqual(dice.prefilter({ ...ok, location: 'Austin, TX', city: 'Austin', isRemote: true }), []);
  assert.ok(dice.prefilter({ ...ok, salary: '$40 - $45/hr' }).includes('pay_below_floor'));
});

test('location: Seattle-area towns within 50 miles pass; same-named towns in other states do not', () => {
  const at = (location, extra = {}) => dice.locationOk({ location, workplaceTypes: ['On-Site'], ...extra });
  for (const l of ['Kent, WA', 'Puyallup, Washington, USA', 'Sumner, WA 98390', 'Olympia, WA', 'Bremerton, WA', 'SeaTac, WA', 'Seattle-Tacoma', 'Redmond, WA'])
    assert.equal(at(l), true, l);
  for (const l of ['Kent, OH', 'Kentland, IN', 'Everett, MA', 'Washington, DC', 'Washington, District of Columbia, USA', 'Des Moines, IA', 'Arlington, Virginia, USA', 'Portland, ME', 'Austin, TX', 'United States'])
    assert.equal(at(l), false, l);
  assert.equal(at('Austin, TX | Bellevue, WA'), true, 'any one of several places');
  assert.equal(at('Columbus, OH', { workplaceTypes: ['Remote'] }), true, 'remote anywhere in the US');
});

test('location: the West Coast (relocation_states WA, OR, CA) passes as a move, and says where to', () => {
  const fit = (location, w = ['On-Site']) => dice.placeFit({ location, workplaceTypes: w });
  assert.equal(fit('Bellevue, WA'), 'local');
  assert.equal(fit('Columbus, OH', ['Remote']), 'remote');
  for (const l of ['San Jose, CA', 'Sunnyvale, CA 94089', 'Los Angeles, California, USA', 'San Francisco Bay Area', 'Portland, OR', 'Redmond, Oregon', 'Spokane, WA', 'Washington State', 'California'])
    assert.equal(fit(l), 'move', l);
  assert.equal(fit('Austin, TX | San Diego, CA'), 'move');
  assert.equal(fit('San Diego, CA | Seattle, WA'), 'local', 'the best place wins');
  assert.equal(dice.moveTo({ location: 'Los Angeles, California, USA', workplaceTypes: ['Hybrid'] }), 'Los Angeles, California');
  assert.equal(dice.moveTo({ location: 'Sunnyvale, CA 94089' }), 'Sunnyvale, CA');
  assert.equal(dice.moveTo({ location: 'Austin, TX | San Diego, CA' }), 'San Diego, CA');
  assert.equal(dice.moveTo({ location: 'Seattle, WA' }), null);
  assert.equal(dice.moveTo({ location: 'Fresno, CA', workplaceTypes: ['Remote'] }), null);
});

test('loose title match: an engineer title with a cloud/devops word, scored lower than an exact title', () => {
  for (const ti of ['AWS Migration Engineer', 'DEVOPS SYSTEM ENGINEER', 'Vulnerability Assessment Automation Engineer (DevOps)', 'Cloud & AI Security Engineer(W2)']) {
    assert.ok(dice.titleMatch(ti)?.startsWith('~'), ti);
  }
  for (const ti of ['SAP ABAP Developer- S/4HANA conversion and Migration to the Cloud', 'Salesforce Architect (Genesys Cloud)', 'DevOps Platform Architect', 'Senior Data Scientist', 'Cloud Sales Engineer']) {
    assert.equal(dice.titleMatch(ti), null, ti);
  }
  assert.equal(dice.titleMatch('Senior Cloud Engineer'), 'cloud engineer');
  const d = { contractTypes: ['CONTRACT_W2'], descriptionText: '', skills: [] };
  const exact = dice.scoreJob({ title: 'Cloud Engineer', salary: '$70/hr', employmentType: 'Contract' }, d);
  const loose = dice.scoreJob({ title: 'DEVOPS SYSTEM ENGINEER', salary: '$70/hr', employmentType: 'Contract' }, d);
  assert.equal(exact.score - loose.score, 15);
  assert.ok(loose.why.includes('title has "devops"'));
});

test('sameRole: same client or near-identical text, and the same core title', () => {
  const t = 'Provide Tier 1 Tier 2 cloud infrastructure support incident management and request fulfilment for 100 production AWS applications and SaaS platforms';
  const a = { title: 'Cloud Support Engineer', endClient: null, shingles: dice.shingles(t) };
  const b = { title: 'Cloud Support Engineer - Hybrid', endClient: null, shingles: dice.shingles(`${t} locals only`) };
  assert.ok(dice.sameRole(a, b));
  assert.ok(dice.sameRole({ ...a, endClient: 'Woodgrove', shingles: new Set() }, { ...b, endClient: 'woodgrove', shingles: new Set() }));
  assert.ok(!dice.sameRole(a, { ...b, title: 'Platform Engineer' }));
});

/* ------------------------------------------------------ pipeline, real db */

let searchId;
before(() => {
  store.syncSearches();
  searchId = store.listSearches()[0].id;
});

test('saved searches come from targeting.json with the posted window from config', () => {
  const s = store.listSearches();
  assert.ok(s.length >= 5);
  assert.match(s[0].path, /^\/jobs\?q=cloud\+engineer&location=Seattle%2C\+WA%2C\+USA&radius=50&filters\.postedDate=(ONE|THREE|SEVEN)$/);
  const ca = s.find((x) => x.name === 'Cloud Engineer · CA');
  assert.match(ca.path, /^\/jobs\?q=cloud\+engineer&location=California%2C\+USA&radius=50&filters\.postedDate=ONE$/);
  assert.equal(ca.maxPages, 2);
  assert.equal(s.find((x) => x.name === 'Cloud Engineer · OR').maxPages, 1);
  assert.equal(s[0].maxPages, null, 'the Seattle searches use dice.max_pages');
});

test('ingest → filter → detail → classify → sheet row', () => {
  const page = searchRsc([
    job('g-1', 'Senior Site Reliability Engineer', 'Northwind Consulting'),
    job('g-2', 'SAP ABAP Developer', 'Decision Six'),
    job('g-3', 'Cloud Engineer', 'Initech'),
    job('g-4', 'DevOps Engineer', 'Remote Co', { jobLocation: { city: 'Austin', region: 'TX', displayName: 'Austin, TX' }, isRemote: true, workplaceTypes: ['Remote'], employmentType: 'Full-time', salary: 'USD 150,000 - 170,000 per year', employerType: 'Direct Hire' }),
    job('g-5', 'Platform Engineer', 'Onsite Co', { jobLocation: { city: 'Austin', region: 'TX', displayName: 'Austin, TX' }, workplaceTypes: ['On-Site'] }),
    job('g-6', 'Cloud Engineer', 'Cheap Co', { salary: '$40 - $45/hr' }),
  ]);
  const r = store.ingestSearch({ searchId, rsc: page });
  assert.deepEqual([r.ok, r.found, r.new, r.passed], [true, 6, 6, 2]);
  assert.deepEqual(new Set(store.pendingDetails()), new Set(['g-1', 'g-4']));

  const again = store.ingestSearch({ searchId, rsc: page });
  assert.equal(again.new, 0, 'a job is new only once');

  const d = store.ingestDetail({ guid: 'g-1', rsc: detailRsc({}) });
  assert.equal(d.ok, true);
  assert.equal(d.status, 'shortlisted');
  assert.ok(d.score >= 80, `score ${d.score}`);

  const row = store.roles().find((x) => x.guid === 'g-1');
  assert.equal(row.recruiter, 'Ravi Shah');
  assert.equal(row.recruiterTitle, 'Recruiter');
  assert.equal(row.email, 'rshah5@northwind.example');
  assert.equal(row.emailKind, 'person');
  assert.equal(row.phone, '(425) 555-0199');
  assert.equal(row.endClient, 'Microsoft');
  assert.equal(row.agency, true);
  assert.equal(row.w2, 'yes');
  assert.deepEqual(row.otherEmails, ['recruiter@northwind.example']);
  assert.ok(row.matchedSkills.includes('terraform') && row.matchedSkills.includes('kubernetes'));
  assert.equal(row.emailSent, false);
  assert.equal(row.recruiterUrl, 'https://www.dice.com/recruiter-profile/r-1');

  const skipped = Object.fromEntries(store.roles().filter((x) => x.status === 'skipped' && x.guid.startsWith('g-')).map((x) => [x.guid, x.skipReasons]));
  assert.deepEqual(skipped, { 'g-2': ['title'], 'g-3': ['excluded_company'], 'g-5': ['location'], 'g-6': ['pay_below_floor'] });

  assert.deepEqual(store.cards({ tab: 'matches' }).cards.filter((c) => c.guid.startsWith('g-')).map((c) => c.guid), ['g-1']);
  assert.equal(store.cards({ tab: 'pending' }).counts.pending, 1);
});

test('clearance and C2C-only jobs are skipped after the detail; ATS inboxes are labelled', () => {
  store.ingestSearch({ searchId, rsc: searchRsc([
    job('c-1', 'Cloud Engineer', 'Gov Staffing'),
    job('c-2', 'Platform Engineer', 'C2C Shop'),
    job('c-3', 'Platform Engineer', 'Inbox Co'),
  ]) });
  assert.equal(store.ingestDetail({ guid: 'c-1', rsc: detailRsc({ html: '<p>Active Secret clearance required. AWS.</p>' }) }).status, 'skipped');
  assert.equal(store.ingestDetail({ guid: 'c-2', rsc: detailRsc({ types: ['CONTRACT_CORP_TO_CORP'], html: '<p>Platform work on AWS.</p>' }) }).status, 'skipped');
  const c3 = store.ingestDetail({ guid: 'c-3', rsc: detailRsc({ email: 'j123@ceipalsubsrouting.com', recruiter: false, html: '<p>Platform team, Kubernetes, Terraform, AWS, on-call, W2.</p>' }) });
  assert.equal(c3.emailKind, 'ats');
  const rows = Object.fromEntries(store.roles().map((x) => [x.guid, x]));
  assert.deepEqual(rows['c-1'].skipReasons, ['clearance:clearance required']);
  assert.deepEqual(rows['c-2'].skipReasons, ['no_w2']);
  assert.equal(rows['c-3'].email, 'j123@ceipalsubsrouting.com');
  assert.equal(rows['c-3'].recruiter, null);
});

test('the same role from a second agency joins the first one\'s cluster', () => {
  store.ingestSearch({ searchId, rsc: searchRsc([job('g-7', 'Site Reliability Engineer - Senior', 'Other Agency')]) });
  store.ingestDetail({ guid: 'g-7', rsc: detailRsc({ email: 'bob@otheragency.example', recruiter: false }) });
  const rows = Object.fromEntries(store.roles().map((x) => [x.guid, x]));
  assert.equal(rows['g-7'].clusterId, 'dice:g-1');
  assert.equal(rows['g-1'].clusterSize, 2);
});

test('mark sent / skip by hand feed the sheet and the counters', () => {
  assert.equal(store.markSent('dice:g-1').ok, true);
  let row = store.roles().find((x) => x.guid === 'g-1');
  assert.equal(row.emailSent, true);
  assert.equal(row.sendMode, 'manual');
  assert.equal(store.diceStats().today.emailsSent, 1);
  assert.equal(store.markSent('dice:g-5').ok, false, 'no email contact on a skipped, undetailed job');

  assert.equal(store.setJobStatus('dice:g-7', 'skipped'), 1);
  row = store.roles().find((x) => x.guid === 'g-7');
  assert.deepEqual(row.skipReasons, ['manual']);
  assert.throws(() => store.setJobStatus('dice:g-7', 'replied'), /status must be one of/);
});

test('applied and emailed are separate columns: marking one keeps the other', () => {
  let row = store.roles().find((x) => x.guid === 'g-1');
  assert.equal(row.emailSent, true, 'emailed in the test above');
  assert.equal(row.applied, false);
  assert.equal(row.appliedAt, null);

  assert.deepEqual(store.markApplied('dice:g-1'), { ok: true, applied: true });
  row = store.roles().find((x) => x.guid === 'g-1');
  assert.equal(row.applied, true);
  assert.ok(row.appliedAt);
  assert.equal(row.status, 'applied');
  assert.equal(row.emailSent, true, 'still emailed');
  assert.equal(store.diceStats().today.applied, 1);
  assert.ok(store.cards({ tab: 'applied' }).cards.some((c) => c.jobId === 'dice:g-1'));

  // Emailing again does not hide the application.
  store.markSent('dice:g-1');
  assert.equal(store.roleRow('dice:g-1').status, 'applied');

  // Undo: back to emailed, not applied.
  assert.deepEqual(store.markApplied('dice:g-1', false), { ok: true, applied: false });
  row = store.roleRow('dice:g-1');
  assert.equal(row.applied, false);
  assert.equal(row.appliedAt, null);
  assert.equal(row.status, 'outreach_sent');
  assert.equal(row.emailSent, true);
  assert.equal(store.diceStats().today.applied, 0);
  assert.equal(store.markApplied('dice:nope').ok, false);
});

test('a filter change re-opens jobs skipped on the card, but never your own skips', () => {
  store.ingestSearch({ searchId, rsc: searchRsc([job('rf-1', 'Platform Reliability Specialist Engineer II', 'RF Co'), job('rf-2', 'Platform Reliability Specialist Engineer III', 'RF Two')]) });
  // simulate rows skipped by an older, stricter title rule
  const { db } = store.__test;
  db.prepare(`UPDATE jobs SET status = 'skipped', fit_flags = '["title"]' WHERE job_id IN ('dice:rf-1', 'dice:rf-2')`).run();
  store.setJobStatus('dice:rf-2', 'skipped');
  const out = store.refilter({ ...store.__test.cfg() });
  assert.equal(out.reopened, 1);
  const byGuid = Object.fromEntries(store.roles().filter((r) => r.guid.startsWith('rf-')).map((r) => [r.guid, r.status]));
  assert.deepEqual(byGuid, { 'rf-1': 'discovered', 'rf-2': 'skipped' });
  assert.ok(store.pendingDetails(500).includes('rf-1'));
});

test('poll runs are recorded', () => {
  const id = store.recordPollRun({ trigger: 'test', searches: 5, pages: 5, found: 40, newJobs: 6, details: 2, matched: 1 });
  assert.ok(id > 0);
  assert.equal(store.diceStats().lastRun.new_jobs, 6);
});
