# LinkedIn jobs (public guest pages)

Job Agent reads LinkedIn job listings from the pages linkedin.com shows to a
visitor who is **not signed in**. The server fetches them itself, with no
cookies and no account. The signed-in LinkedIn account was restricted for
automation on 2026-12-10, so nothing here may touch an account.

Code: `lib/linkedin-jobs.js` (URLs + parsers) and `lib/linkedin-jobs-store.js`
(database + poller). Tests: `test/linkedin-jobs.test.mjs`.

## Endpoints (recorded 2026-12-15)

| What | URL | Answer |
| --- | --- | --- |
| Search | `/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=…&location=…&start=0` | HTML, ten `<li>` cards; an empty body after the last page |
| Job page | `/jobs-guest/jobs/api/jobPosting/<id>` | HTML: top card, description, criteria, apply button |

Search parameters used:
- `distance` is in miles.
- `f_WT` sets the workplace: 1 on-site, 2 remote, 3 hybrid.
- `f_TPR=r<seconds>` sets the posting window.
- `f_AL=true` keeps only Easy Apply jobs.
- `sortBy=DD` sorts newest first.
- `start` steps by 10.

Card fields:
- `data-entity-urn="urn:li:jobPosting:<id>"`
- `.base-search-card__title`
- `.base-search-card__subtitle` (the company)
- `.job-search-card__location`
- `<time datetime>`
- `.job-search-card__salary-info` (when the job shows pay)

Job page fields:
- `.show-more-less-html__markup` (the description)
- `.description__job-criteria-*` (seniority, employment type)
- `.num-applicants__caption`

The apply button tells you how to apply:
- `data-tracking-control-name="public_jobs_apply-link-onsite"` is **Easy Apply**.
- `…-offsite…` is the company site, with the redirect in `<code id="applyUrl"><!--"…"--></code>`.

## Limits

LinkedIn served its bot-check page on the third job page fetched within about
ten seconds. The check page has a `meta refresh` to linkedin.com plus an
obfuscated script. Search pages kept working. So the poller is slow on
purpose:

- Each run takes the next `searches_per_run` searches (default 4), at most
  `max_pages` pages each.
- Job pages come one at a time, 40–80 s apart, at most `max_details_per_run`
  (default 6) per run.
- On the first check page, HTTP 429 or 999, or any non-200 answer, the run
  stops and the poller pauses for `rate_limit_wait_minutes` (default 120). It
  never tries to get past a check.

A job whose page has not been read yet stays `discovered`. It is listed on
the Roles page but not scored on its text.

## Settings (`linkedin_jobs` in targeting.json)

- `enabled`: default false.
- `easy_apply_only`: default true. Dice, Indeed and JobRight already bring
  the company-site jobs.
- `searches`: default the Indeed searches.
- `places`: default Seattle 50 mi and nationwide remote.
- Timing: `posted_hours`, `max_pages`, `searches_per_run`, `poll_minutes`,
  `jitter_minutes`, `page_delay_ms`, `detail_delay_ms`,
  `max_details_per_run`, `rate_limit_wait_minutes`.

The poller runs inside the server, during `active_hours`. The first run
starts 90 s after the server starts. There is also a manual trigger:
`POST /api/linkedin-jobs/run` (`?force=1` ignores a pause).
`GET /api/linkedin-jobs/config` shows the next batch and any pause.
`GET /api/linkedin-jobs/poll-runs` lists past runs.

## Applying

Easy Apply needs a signed-in LinkedIn account, and this agent never signs in.
LinkedIn jobs are applied to like any other: on the company site when the job
page links to one.
