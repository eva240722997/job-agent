/*
 * Indeed adapter: parser and ingest on a throwaway database. The fixtures copy
 * the shape of the real pages checked on 2026-12-14 (docs/INDEED-API.md): job
 * cards in window.mosaic.providerData["mosaic-provider-jobcards"]=…; paging in
 * window._initialData=…; the job page in window._rootProps = {…};
 */
import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'job-agent-indeed-'));
process.env.JOB_AGENT_DB = join(tmp, 'indeed.db');
const indeed = await import('../lib/indeed.js');
const istore = await import('../lib/indeed-store.js');
const store = await import('../lib/dice-store.js');
after(() => rmSync(tmp, { recursive: true, force: true }));

const jk = (n) => n.toString(16).padStart(16, 'a');
const hoursAgo = (h) => Date.now() - h * 3600e3;

function cardOf(n, title, company, extra = {}) {
  return {
    jobkey: jk(n), displayTitle: title, title, company, formattedLocation: 'Seattle, WA', jobLocationCity: 'Seattle', jobLocationState: 'WA',
    remoteLocation: false,
    taxonomyAttributes: [{ label: 'job-types', attributes: [{ label: 'Full-time' }] }, { label: 'remote', attributes: [{ label: 'Hybrid work' }] }, { label: 'benefits', attributes: [{ label: '401(k)' }] }],
    jobTypes: [], salarySnippet: { currency: 'USD', text: '$150,000 - $185,000 a year' }, extractedSalary: { min: 150000, max: 185000, type: 'YEARLY' },
    createDate: hoursAgo(5), pubDate: hoursAgo(30), indeedApplyable: false, sponsored: false, expired: false,
    viewJobLink: `/viewjob?jk=${jk(n)}&from=serp`, ...extra,
  };
}

function searchHtml(cards, { total = cards.length, pageNum = 1, next = true, bot = false } = {}) {
  const provider = { metaData: { mosaicProviderJobCardsModel: { results: cards, pageNumber: pageNum, bot, loggedIn: true, what: 'q', where: 'Seattle, WA' } }, oneGraphUrl: 'https://apis.indeed.com/graphql' };
  const init = { searchTitleBarModel: { totalNumResults: total }, pageNum, pageLinks: [{ label: String(pageNum), href: '' }, ...(next ? [{ label: String(pageNum + 1), href: `/jobs?q=x&start=${pageNum * 10}&pp=abc` }] : [])] };
  return `<!DOCTYPE html><html><head><script>window.mosaic = window.mosaic || {};window.mosaic.providerData["mosaic-provider-jobcards"]=${JSON.stringify(provider)};window.mosaic.providerData["other"]={"x":"}"};</script>`
    + `<script>window._initialData=${JSON.stringify(init)};</script></head><body>…</body></html>`;
}

function viewHtml(key, { desc = '<p>Build AWS infrastructure with <b>Terraform</b>, Kubernetes (EKS) and Python. Own SLOs and on-call.</p>', apply = 'company', jobType = 'Full-time', remote = false } = {}) {
  const v = {
    jobKey: key, jobTitle: 'x', jobLocation: 'Seattle, WA',
    jobInfoWrapperModel: { jobInfoModel: {
      sanitizedJobDescription: desc,
      jobInfoHeaderModel: { companyName: 'Acme', formattedLocation: 'Seattle, WA 98101', remoteLocation: remote, remoteWorkModel: null, salaryMin: null, salaryMax: null, salaryType: null, jobTypes: null },
      jobMetadataHeaderModel: { jobType },
    } },
    indeedApplyButtonContainer: apply === 'indeed' ? { indeedApplyUrl: 'https://smartapply.indeed.com/x' } : null,
    viewJobButtonLinkContainerModel: apply === 'company' ? { viewJobButtonLinkModel: { href: '/applystart?jk=x' } } : null,
  };
  return `<html><script>window._initialData = {ssr: true, viewJobClientSideModel: window._rootProps.preloadedVJData};</script>`
    + `<script>window._rootProps = ${JSON.stringify({ preloadedVJData: v })};</script></html>`;
}

const cfg = { indeed: { radius: 25, fromage: 3, location: 'Seattle, WA' } };

test('a search page parses: cards, total, next page, bot flag; pages without data are null', () => {
  const p = indeed.parseSearch(searchHtml([cardOf(1, 'Cloud Engineer', 'Acme'), cardOf(1, 'Cloud Engineer', 'Acme'), cardOf(2, 'SRE', 'Beta', { remoteLocation: true })], { total: 19 }));
  assert.equal(p.jobs.length, 2, 'deduped by jobkey');
  assert.equal(p.total, 19);
  assert.equal(p.nextStart, 10);
  assert.equal(p.bot, false);
  const [a, b] = p.jobs;
  assert.equal(a.jk, jk(1));
  assert.equal(a.workModel, 'Hybrid');
  assert.equal(a.employment, 'Full-time');
  assert.deepEqual(a.pay, { min: 150000, max: 185000, unit: 'year' });
  assert.equal(a.url, `https://www.indeed.com/viewjob?jk=${jk(1)}`);
  assert.ok(a.postedAt);
  assert.equal(b.isRemote, true);
  assert.equal(b.workModel, 'Remote');
  assert.equal(indeed.parseSearch('<html>Additional verification required</html>'), null);
  assert.equal(indeed.parseSearch(searchHtml([], { bot: true })).bot, true);
  assert.equal(indeed.parseSearch(searchHtml([cardOf(3, 'x', 'y')], { next: false })).nextStart, null);
  assert.equal(indeed.searchPath({ query: 'cloud engineer' }, cfg, 10), '/jobs?q=cloud+engineer&l=Seattle%2C+WA&radius=25&fromage=3&sort=date&start=10');
  assert.equal(indeed.searchPath({ query: 'cloud engineer', location: 'Remote', fromage: 1 }, cfg), '/jobs?q=cloud+engineer&l=Remote&fromage=1&sort=date', 'nationwide remote has no radius');
});

test('a job page parses: description text, job type, apply type', () => {
  const d = indeed.parseDetail(viewHtml(jk(1), { apply: 'indeed', jobType: 'Contract' }));
  assert.equal(d.jk, jk(1));
  assert.match(d.descriptionText, /Terraform/);
  assert.doesNotMatch(d.descriptionText, /<b>/);
  assert.equal(d.employment, 'Contract');
  assert.equal(d.applyType, 'INDEED_APPLY');
  assert.equal(indeed.parseDetail(viewHtml(jk(2))).applyType, 'COMPANY_SITE');
  assert.equal(indeed.parseDetail('<html></html>'), null);
});

test('search -> cheap filters -> job page -> score; Indeed jobs list with their apply path', () => {
  const html = searchHtml([
    cardOf(11, 'Senior Cloud Engineer', 'Acme Cloud'),
    cardOf(12, 'Senior Fuel Handling System Design Engineer, Nuclear', 'System One'),
    cardOf(13, 'Platform Engineer', 'Old Co', { createDate: hoursAgo(24 * 5) }),
    cardOf(14, 'Site Reliability Engineer', 'Easy Co', { indeedApplyable: true }),
    cardOf(15, 'Cloud Engineer', 'Low Pay Co', { salarySnippet: { text: '$40 - $45 an hour' }, extractedSalary: { min: 40, max: 45, type: 'HOURLY' } }),
  ], { total: 19 });
  const r = istore.ingestSearch({ search: 'Cloud Engineer', page: 1, html });
  assert.equal(r.ok, true);
  assert.equal(r.found, 5);
  assert.equal(r.old, 1, 'older than 72 h: not stored');
  assert.equal(r.new, 4);
  assert.equal(r.passed, 2);
  assert.match(r.nextPath, /^\/jobs\?q=cloud\+engineer&.*&start=10$/, 'page 2 of the configured search');
  assert.deepEqual(store.roleRow(`indeed:${jk(12)}`).skipReasons, ['title']);
  assert.deepEqual(store.roleRow(`indeed:${jk(15)}`).skipReasons, ['pay_below_floor']);

  const pending = istore.pendingDetails();
  assert.deepEqual(pending.sort(), [jk(11), jk(14)].sort());
  const d1 = istore.ingestDetail({ jk: jk(11), html: viewHtml(jk(11)) });
  assert.equal(d1.status, 'shortlisted');
  const d2 = istore.ingestDetail({ jk: jk(14), html: viewHtml(jk(14), { apply: 'indeed', desc: '<p>Requires an active Secret clearance. AWS.</p>' }) });
  assert.equal(d2.status, 'skipped');

  const c = store.roleRow(`indeed:${jk(11)}`);
  assert.equal(c.source, 'indeed');
  assert.equal(c.url, `https://www.indeed.com/viewjob?jk=${jk(11)}`);
  assert.equal(c.applyUrl, c.url);
  assert.equal(c.applySite, 'company site via Indeed');
  assert.equal(c.guid, null);
  assert.equal(c.easyApplyUrl, null);
  assert.equal(c.jobrightUrl, null);
  assert.ok(c.matchedSkills.includes('terraform'));
  assert.equal(store.roleRow(`indeed:${jk(14)}`).applySite, 'Indeed Apply');
  assert.ok(store.cards({ tab: 'matches' }).cards.some((x) => x.jobId === `indeed:${jk(11)}`));
  assert.equal(store.setJobStatus(`indeed:${jk(11)}`, 'applied'), 1);

  // Seen again next hour: nothing new.
  assert.equal(istore.ingestSearch({ search: 'Cloud Engineer', html }).new, 0);
});

test('a configured search pages up to max_pages; zero results and bot pages are handled', () => {
  const s = istore.pollSettings().searches[0];
  assert.ok(s.path.startsWith('/jobs?q='));
  const p1 = istore.ingestSearch({ search: s.name, page: 1, html: searchHtml([cardOf(21, 'Cloud Engineer', 'P Co')]) });
  assert.match(p1.nextPath, /start=10/);
  const p2 = istore.ingestSearch({ search: s.name, page: 2, html: searchHtml([cardOf(22, 'Cloud Engineer', 'Q Co')], { pageNum: 2 }) });
  assert.equal(p2.nextPath, null, 'max_pages is 2');

  const filler = istore.ingestSearch({ search: s.name, html: searchHtml([cardOf(23, 'Cloud Engineer', 'Filler', { createDate: hoursAgo(24 * 200) })], { total: 0 }) });
  assert.equal(filler.new, 0);
  const bot = istore.ingestSearch({ search: s.name, html: searchHtml([], { bot: true }) });
  assert.equal(bot.ok, false);
  assert.equal(bot.block, true);
  const challenge = istore.ingestSearch({ search: s.name, html: '<html>Just a moment…</html>' });
  assert.equal(challenge.block, true);
});

test('each search also runs nationwide remote and in CA; a remote card under a far city passes, an onsite one does not', async () => {
  const cfg = (await import('../lib/config.js')).refreshConfig();
  const all = istore.searchesOf(cfg).map((x) => ({ name: x.name, path: indeed.searchPath(x, cfg) }));
  const names = all.map((x) => x.name);
  assert.equal(all.length, 15);
  assert.deepEqual(names.slice(0, 4), ['Cloud Engineer', 'Cloud Engineer · Remote', 'Cloud Engineer · CA', 'SRE']);
  assert.match(all[0].path, /l=Seattle%2C\+WA&radius=50&/);
  assert.match(all[1].path, /^\/jobs\?q=cloud\+engineer&l=Remote&fromage=1&sort=date$/);
  assert.match(all[2].path, /^\/jobs\?q=cloud\+engineer&l=California&fromage=3&sort=date$/, 'a state has no radius');

  const remoteTag = { taxonomyAttributes: [{ label: 'remote', attributes: [{ label: 'Remote' }] }] };
  const r = istore.ingestSearch({ search: 'Cloud Engineer · Remote', page: 1, html: searchHtml([
    cardOf(41, 'Senior Cloud Engineer', 'Far Co', { formattedLocation: 'Nashville, TN', jobLocationCity: 'Nashville', jobLocationState: 'TN', ...remoteTag }),
    cardOf(42, 'Cloud Engineer', 'Home Co', { formattedLocation: 'Remote', remoteLocation: true, taxonomyAttributes: [] }),
    cardOf(43, 'Cloud Engineer', 'Office Co', { formattedLocation: 'Nashville, TN', jobLocationCity: 'Nashville', jobLocationState: 'TN', taxonomyAttributes: [] }),
    cardOf(44, 'Cloud Engineer', 'Near Co', { formattedLocation: 'Puyallup, WA', jobLocationCity: 'Puyallup', taxonomyAttributes: [] }),
  ]) });
  assert.equal(r.new, 4);
  assert.equal(r.passed, 3);
  assert.deepEqual(store.roleRow(`indeed:${jk(43)}`).skipReasons, ['location']);
  assert.equal(store.roleRow(`indeed:${jk(41)}`).search, 'Cloud Engineer · Remote');
  assert.match(r.nextPath, /l=Remote&fromage=1&sort=date&start=10/);
  const p2 = istore.ingestSearch({ search: 'Cloud Engineer · Remote', page: 2, html: searchHtml([cardOf(45, 'x', 'y')], { pageNum: 2 }) });
  assert.equal(p2.nextPath, null, 'remote searches stop after 2 pages');
});

test('each run takes the next 5 searches in turn, so a burst never hits Indeed\'s rate limit', () => {
  const seen = [];
  for (let k = 0; k < 4; k++) {
    const p = istore.pollSettings();
    assert.equal(p.searches.length, 5);
    assert.equal(p.rateLimitWaitMinutes, 120);
    seen.push(p.batch, p.searches[0].name);
    istore.recordRun({ trigger: 'alarm', startedAt: new Date().toISOString(), searches: 5, pages: 5, found: 0, newJobs: 0, details: 0, matched: 0 });
  }
  const batches = seen.filter((_, i) => i % 2 === 0);
  const firsts = seen.filter((_, i) => i % 2 === 1);
  assert.equal(new Set(batches.slice(0, 3)).size, 3, 'three different batches');
  assert.equal(batches[3], batches[0], 'then round again');
  assert.equal(firsts[3], firsts[0]);
  assert.ok(batches.every((b) => /^[1-3]\/3$/.test(b)));
});

test('the same role under a second jobkey is a duplicate; a taken-down job is set aside', () => {
  istore.ingestSearch({ search: 'x', html: searchHtml([cardOf(31, 'Senior Platform Engineer', 'Twin Inc'), cardOf(32, 'Senior Platform Engineer', 'Twin Inc'), cardOf(33, 'Cloud Engineer', 'Gone Co')]) });
  istore.ingestDetail({ jk: jk(31), html: viewHtml(jk(31)) });
  istore.ingestDetail({ jk: jk(32), html: viewHtml(jk(32)) });
  assert.equal(store.roleRow(`indeed:${jk(31)}`).status, 'shortlisted');
  assert.deepEqual(store.roleRow(`indeed:${jk(32)}`).skipReasons, ['duplicate']);
  const gone = istore.ingestDetail({ jk: jk(33), html: '' });
  assert.equal(gone.ok, false);
  assert.deepEqual(store.roleRow(`indeed:${jk(33)}`).skipReasons, ['gone']);
  istore.recordRun({ trigger: 'manual', found: 7 });
  assert.equal(store.diceStats().lastIndeedRun.found, 7);
});
