/*
 * LinkedIn jobs from the public guest pages: the card and job-page parsers,
 * the store (cheap filters, then filter + score on the description), and the
 * poller's manners: it stops at the first bot-check page or HTTP 429 and
 * pauses, and never sends cookies. Fixtures copy the shape of the pages
 * recorded on 2026-12-15.
 */
import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'job-agent-li-jobs-'));
process.env.JOB_AGENT_DB = join(tmp, 'li.db');
const li = await import('../lib/linkedin-jobs.js');
const store = await import('../lib/linkedin-jobs-store.js');
const { db } = await import('../lib/db.js');
after(() => rmSync(tmp, { recursive: true, force: true }));

const today = new Date().toISOString().slice(0, 10);
const card = (id, title, company, location, extra = '') => `<li>
  <div class="base-card base-search-card" data-entity-urn="urn:li:jobPosting:${id}">
    <a class="base-card__full-link" href="https://www.linkedin.com/jobs/view/x-${id}?position=1&amp;trk=public"></a>
    <div class="base-search-card__info">
      <h3 class="base-search-card__title">
        ${title}
      </h3>
      <h4 class="base-search-card__subtitle">
        <a class="hidden-nested-link" href="https://www.linkedin.com/company/x">${company}</a>
      </h4>
      <div class="base-search-card__metadata">
        <span class="job-search-card__location">${location}</span>
        ${extra}
        <time class="job-search-card__listdate" datetime="${today}">2 hours ago</time>
      </div>
    </div>
  </div>
</li>`;
const page = (...cards) => cards.join('\n');

const detail = ({ easy = true, closed = false, text = 'We run Kubernetes on AWS with Terraform. Full-time, W2.' } = {}) => `<section class="top-card-layout">
  <a class="topcard__org-name-link" href="x">Hooli</a>
  <span class="topcard__flavor topcard__flavor--bullet">Seattle, WA</span>
  <figcaption class="num-applicants__caption">Be among the first 25 applicants</figcaption>
  ${closed ? '<figure class="closed-job"><figcaption>No longer accepting applications</figcaption></figure>' : ''}
  <button class="apply-button" data-tracking-control-name="${easy ? 'public_jobs_apply-link-onsite' : 'public_jobs_apply-link-offsite_sign-up-modal'}">Apply</button>
  ${easy ? '' : '<code id="applyUrl" style="display: none"><!--"https://www.linkedin.com/jobs/view/externalApply/1?url=https%3A%2F%2Fhooli.com"--></code>'}
</section>
<div class="show-more-less-html__markup">
  <p>About the team</p><ul><li>${text}</li><li>Python, Linux, Prometheus</li></ul>
</div>
<ul class="description__job-criteria-list">
  <li><h3 class="description__job-criteria-subheader">Seniority level</h3>
      <span class="description__job-criteria-text description__job-criteria-text--criteria">Mid-Senior level</span></li>
  <li><h3 class="description__job-criteria-subheader">Employment type</h3>
      <span class="description__job-criteria-text description__job-criteria-text--criteria">Full-time</span></li>
</ul>`;
const CHECK = `<html><head><meta http-equiv="refresh" content="1;url=https://www.linkedin.com" /><script>var _0x26bb58=1;</script></head></html>`;

test('search URL: keywords, place, workplace, posted window, Easy Apply, page', () => {
  const u = new URL(li.searchUrl({ query: 'site reliability engineer', location: 'United States', workplace: 'remote', postedHours: 24, easyApplyOnly: true }, 10));
  assert.equal(u.pathname, '/jobs-guest/jobs/api/seeMoreJobPostings/search');
  assert.equal(u.searchParams.get('keywords'), 'site reliability engineer');
  assert.equal(u.searchParams.get('f_WT'), '2');
  assert.equal(u.searchParams.get('f_TPR'), 'r86400');
  assert.equal(u.searchParams.get('f_AL'), 'true');
  assert.equal(u.searchParams.get('start'), '10');
  assert.equal(new URL(li.searchUrl({ query: 'x', location: 'Seattle', distance: 50 })).searchParams.get('distance'), '50');
});

test('search cards: id, title, company, place, date, salary; entities decoded', () => {
  const p = li.parseSearch(page(
    card('4001', 'Site Reliability Engineer', 'Hooli', 'Seattle, WA'),
    card('4002', 'Cloud Engineer &amp; SRE', 'Pied Piper', 'United States', '<span class="job-search-card__salary-info">$150,000.00 - $180,000.00</span>'),
    card('4001', 'Site Reliability Engineer', 'Hooli', 'Seattle, WA'),
  ));
  assert.equal(p.count, 2, 'a repeated card counts once');
  assert.deepEqual([p.jobs[0].id, p.jobs[0].title, p.jobs[0].company, p.jobs[0].location], ['4001', 'Site Reliability Engineer', 'Hooli', 'Seattle, WA']);
  assert.equal(p.jobs[0].url, 'https://www.linkedin.com/jobs/view/4001/');
  assert.equal(p.jobs[1].title, 'Cloud Engineer & SRE');
  assert.deepEqual([p.jobs[1].pay.min, p.jobs[1].pay.max, p.jobs[1].pay.unit], [150000, 180000, 'year']);
  assert.deepEqual(li.parseSearch(''), { jobs: [], count: 0 }, 'an empty page is the end of the list');
  assert.equal(li.parseSearch(CHECK), null, 'a check page is not a list');
});

test('job page: description, criteria, Easy Apply vs company site, closed', () => {
  const d = li.parseDetail(detail());
  assert.match(d.descriptionText, /Kubernetes on AWS/);
  assert.match(d.descriptionText, /• Python, Linux/);
  assert.equal(d.employment, 'Full-time');
  assert.equal(d.seniority, 'Mid-Senior level');
  assert.equal(d.easyApply, true);
  assert.equal(d.company, 'Hooli');
  const off = li.parseDetail(detail({ easy: false }));
  assert.equal(off.easyApply, false);
  assert.match(off.applyUrl, /externalApply/);
  assert.equal(li.parseDetail(detail({ closed: true })).closed, true);
  assert.equal(li.parseDetail(CHECK), null);
  assert.equal(store.isCheckPage(CHECK), true);
  assert.equal(store.isCheckPage(detail()), false);
});

test('store: cards get the cheap filters, job pages are filtered and scored', () => {
  const s = { name: 'SRE · Remote', query: 'sre', workplace: 'remote', easyApplyOnly: true };
  const out = store.ingestSearch({ search: s, html: page(
    card('5001', 'Site Reliability Engineer', 'Hooli', 'United States'),
    card('5002', 'Account Executive', 'Hooli', 'United States'),
    card('5003', 'Platform Engineer', 'Initech', 'United States'),
  ) });
  assert.deepEqual([out.found, out.new, out.passed], [3, 3, 1]);
  const row = (id) => db.prepare('SELECT * FROM jobs WHERE job_id = ?').get(id);
  assert.equal(row('linkedin:5001').status, 'discovered');
  assert.equal(row('linkedin:5001').easy_apply, 1);
  assert.equal(row('linkedin:5001').work_model, 'Remote');
  assert.equal(row('linkedin:5002').status, 'skipped');
  assert.match(row('linkedin:5003').fit_flags, /excluded_company/);
  assert.deepEqual(store.pendingDetails(10), ['5001']);

  const again = store.ingestSearch({ search: s, html: page(card('5001', 'Site Reliability Engineer', 'Hooli', 'United States')) });
  assert.equal(again.new, 0, 'seen jobs are only touched');

  const d = store.ingestDetail({ id: '5001', html: detail() });
  assert.equal(d.ok, true);
  assert.ok(['shortlisted', 'scored'].includes(d.status));
  assert.ok(row('linkedin:5001').fit_score > 0);
  assert.equal(row('linkedin:5001').apply_type, 'LINKEDIN_EASY_APPLY');
  assert.deepEqual(store.pendingDetails(10), []);

  const blocked = store.ingestDetail({ id: '5001', html: CHECK });
  assert.equal(blocked.block, true, 'a check page changes nothing');
  assert.notEqual(row('linkedin:5001').status, 'skipped');
});

test('poller: no cookies, stops at the first check page and pauses', async () => {
  const calls = [];
  const res = (status, body) => ({ status, text: async () => body });
  let n = 0;
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('/search')) return res(200, n++ === 0 ? page(card(String(6000 + n), 'Cloud Engineer', 'Hooli', 'Seattle, WA')) : '');
    return res(200, CHECK);
  };
  const out = await store.runOnce({ fetchImpl, sleep: async () => {}, force: true });
  assert.match(out.error, /blocked/);
  assert.ok(out.pausedUntil, 'paused after a block');
  for (const c of calls) {
    assert.equal(c.opts.headers.cookie, undefined, 'never sends a cookie');
    assert.equal(c.opts.credentials, undefined);
  }
  const paused = await store.runOnce({ fetchImpl, sleep: async () => {} });
  assert.equal(paused.paused, true, 'a timer run waits out the pause');

  const r429 = await store.runOnce({ fetchImpl: async () => res(429, ''), sleep: async () => {}, force: true });
  assert.match(r429.error, /HTTP 429/);
});
