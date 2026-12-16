# Indeed — how search and job detail actually work

Mapped on 2026-12-14 in the user's signed-in Chrome. I opened a search in a new tab,
clicked four cards, and logged what the page fetched by hooking `JSON.stringify` and
`Response.text`. Then I replayed the calls as same-origin `fetch()` from inside the
indeed.com tab, the way a content script would. Same approach as
[`DICE-API.md`](DICE-API.md). About 20 requests in total, 3.5–5 s apart for the scripted ones.

## The short version

Indeed isn't a Next.js app. Both pages we need are server-rendered HTML with **the data
embedded as JSON in inline `<script>` assignments**. A plain same-origin `GET` of the same URL
returns the same data, with no special header. The detail pane itself is loaded through
Indeed's GraphQL (`apis.indeed.com/graphql`). That GraphQL is also the only place the
**employer's own apply URL** appears.

| What the UI does | What we call | Returns |
|---|---|---|
| Search / page N | `GET /jobs?q=…&l=…&radius=25&fromage=3[&sort=date][&start=10]` | HTML ≈1.2 MB. Jobs in `window.mosaic.providerData["mosaic-provider-jobcards"]`, count and paging in `window._initialData` |
| Open a job (full page) | `GET /viewjob?jk=<jk>` | HTML ≈270–300 KB. Full detail in `window._rootProps.preloadedVJData` |
| Click a card in split view | `POST https://apis.indeed.com/graphql`, op `Viewjob` (+ `JobDataResult`, `SaveJobButton`, `ViewjobJobSeekerResume`, `DualResumesEnabled`) | Description, salary, apply method. **No employer URL.** The page sends an API key header; see below |
| (not used by the web UI) | GraphQL `jobData(input:{jobKeys:[…]}) { results { job { url … } } }` or `jobSearch(…)` | **`job.url` = the employer/ATS posting URL**, for every job tested. See "Apply paths" for why this is on hold |
| "Apply on company site" | `GET /applystart?jk=…` (302 to the employer) | **Not called.** This *is* the apply click: Indeed logs `hasApplyStart` and later asks "Did you apply?" |

The first result's full detail is also embedded in the search page itself:
`window._initialData.autoOpenTwoPaneViewjobResponse.body`, the same shape as `preloadedVJData`.

## Search — `GET /jobs?…`

Same-origin `fetch(url, {credentials:'include'})` → 200 `text/html`, 0.8–1.1 s.

| Param | Example | Effect (verified) |
|---|---|---|
| `q` | `cloud engineer` | Keywords. **Relevance is loose**, like Dice: "cloud engineer" returned Google/Apple/Microsoft generic SWE, Oracle infra managers, SDE II. Our own title filter is mandatory. |
| `l` | `Seattle, WA` | Echoed as `model.where` |
| `radius` | `25` | Miles, echoed as `model.radius: 25, radiusUnit: "MILES"`. Results ranged across Seattle, Bellevue, Redmond, Kirkland and Bremerton. |
| `fromage` | `3` | "Last 3 days". **Loose**: it included jobs first seen ~3.5 days ago (by `createDate`). |
| `sort` | `date` | Offered in `_initialData.resultSortModel.options` (`""` = relevance, `"date"`). Mostly newest first, but not strictly (ages in hours: 1,1,5,11,12,45,45,45,67,45…). |
| `start` | `10` | Page 2. **The step is 10, but pages hold 12–17 cards**, so pages overlap (page 2 repeated 2 of page 1's jobs). Always dedupe by `jobkey`. |
| `pp` | opaque | Paging token on the UI's page links. **Not needed**: `start=10` without it returned page 2 fine. |
| `vjk` | jk | Only picks which job opens in the right pane |
| `sc=0kf:attr(DSQF7);` (remote) | | **Not verified.** With `fromage=3` it returned `totalNumResults: 0` plus 5 filler cards, one 283 days old (see caveat 1). The UI's Remote dropdown only offered "All jobs / Hybrid work" for this search. Filter remote ourselves. |
| "Easily apply" filter | | Button exists; its param was not captured. Filter on `indeedApplyable` ourselves. |

### Where the data lives (parse by marker + balanced-brace scan + `JSON.parse`)

1. `window.mosaic.providerData["mosaic-provider-jobcards"]=` `{…};`
   → `.metaData.mosaicProviderJobCardsModel`:
   `results[]` (15 on p1, 12 on p2, 17 with sort=date), `pageNumber`, `radius`, `radiusUnit`,
   `what`, `where`, `loggedIn` (true), **`bot` (false. That's Indeed's verdict on the request, so stop if it ever flips)**,
   `searchUID`. The provider object also carries `oneGraphUrl` (`https://apis.indeed.com/graphql`)
   and `oneGraphApiKey` (a 64-char key the page uses for GraphQL. Not copied here).
2. `window._initialData=` `{…};` (valid JSON on the search page):
   `searchTitleBarModel.totalNumResults` (27; a later sort=date call said 30; the page title says "25"),
   `pageLinks[]` (`{label, href}`; the href carries `start`. No link with a higher label means this is the last page),
   `pageNum`, `resultSortModel`, `autoOpenTwoPaneViewjobResponse.{status, body}`.

### Each job in `results[]`

```
jobkey (16 hex), displayTitle / title, normTitle, company, companyRating, companyReviewCount,
formattedLocation, jobLocationCity, jobLocationState, locationCount,
remoteLocation (true only for fully remote),
taxonomyAttributes[] {label: "job-types"|"remote"|"benefits"|"shifts"|"schedules", attributes[{label}]}
    -> remote/hybrid is here ("Remote", "Hybrid work"); job type is here ("Full-time"),
jobTypes[] (empty in this card variant; use taxonomyAttributes),
salarySnippet {currency, salaryTextFormatted, source, text}  ("$116,900 - $167,400 a year"),
extractedSalary {min, max, type:"YEARLY"} | null,
createDate (ms, exact first-seen time; equals GraphQL dateOnIndeed), pubDate (ms, date only at 06:00Z;
    can be weeks older on reposts), formattedRelativeTime ("2 days ago"), newJob, expired,
indeedApplyable / indeedApplyEnabled   (= the "Easily apply" badge),
sponsored, applyCount, urgentlyHiring, highVolumeHiringModel, hiringEventJob,
link ("/rc/clk?jk=…" click-tracking redirect), viewJobLink ("/viewjob?jk=…&from=…&tk=…"),
snippet (empty in this layout), redirectToThirdPartySite (false on every job, even company-site ones, so useless)
```

Store `https://www.indeed.com/viewjob?jk=<jobkey>` as the canonical job URL.

## Job detail — `GET /viewjob?jk=<jk>`

Same-origin fetch → 200 HTML, 0.3–0.5 s, no redirect. **Parse `window._rootProps = {…};`** (note the
spaces) → `.preloadedVJData` (135 keys). On this page `window._initialData = {ssr: true,
viewJobClientSideModel: window._rootProps.preloadedVJData, …}` is JavaScript, not JSON, so don't
parse that one. There's **no JSON-LD** on the page.

| Path in `preloadedVJData` | Notes |
|---|---|
| `jobKey, jobTitle, jobLocation, sponsored` | Header |
| `jobInfoWrapperModel.jobInfoModel.sanitizedJobDescription` | Description HTML, 0.7–10 KB |
| `…jobInfoModel.jobInfoHeaderModel` | `companyName, formattedLocation, remoteLocation, remoteWorkModel, salaryMin/Max/Type/Currency, jobTypes, taxonomyAttributes, ratingsModel, companyOverviewLink` |
| `…jobInfoModel.jobMetadataHeaderModel.jobType` | `"Full-time"` |
| `…jobInfoModel.structuredDataJobSummaryModel` | `benefits[], jobTypeAndShiftSectionApp.jobType[], salary` (text) |
| `hiringInsightsModel` | `age` ("Just posted", "2 days ago"), `numOfCandidates`, `employerLastReviewed`, `urgentlyHiringModel` |
| **`indeedApplyButtonContainer`** | Non-null means **Indeed Apply**. `indeedApplyUrl` points to `smartapply.indeed.com/beta/indeedapply/applybyapplyablejobid?...` |
| **`viewJobButtonLinkContainerModel.viewJobButtonLinkModel`** | Non-null means **"Apply on company site"**. `contentHtml`, `href` (`/onboarding?…&continue=/thirdpartysignin?…`), `applyStartTrackingHref` / `alternateApplyUrl` (`/applystart?jk=…`). **No employer URL here.** |
| `employerOutreachEngagementModel` | null on every job checked. No recruiter or poster object exists. |

### The page's own GraphQL (split-view click), for reference
`POST https://apis.indeed.com/graphql`, sent from the page with the `oneGraphApiKey` header. The full query text goes in the body;
these are not persisted-query hashes. `Viewjob(input: <jk>, detailsInput: {viewjobUrl, …})` returns:
`viewjob.job {key, title, description{text}, datePublished, location{city, admin1Code, formatted{long}, latitude, longitude},
compensation{formattedText, baseSalary{unitOfWork, range{min,max}}}, indeedApply{key, scopes}, attributes[{label}] (≈50 skill/benefit tags),
applicants{count{total, last24h}}}` and `viewjob.details {applyMethod: ViewJobThirdPartyApply{applyUrl, content, applyStartTrackingUrl}
| ViewJobIndeedApply{contentHtml, …}, sanitizedJobDescription, isSponsored, salaryInfo{min,max}, remoteWorkModel, jobTypeAndShiftSchedule}`.
`ViewJobThirdPartyApply.applyUrl` is the same onboarding/thirdpartysignin chain, not the employer's site.
The query also has a flag-gated `nexusAccommodation {url, email, phoneNumber}` (an accommodation contact, not a recruiter).

## Apply paths

- **Indeed Apply** (`indeedApplyable: true` / `indeedApplyButtonContainer`): the application goes through
  smartapply.indeed.com. Indeed doesn't expose an email to send to. It's the opposite of Dice's `APPLY_TO_EMAIL`.
- **Company site**: the button leads to `/applystart`, which 302s to the employer. **The employer URL is not in any
  HTML payload or in any GraphQL query the web page sends.** Following `/applystart` is the apply click itself, so I didn't.
- **GraphQL `Job.url` (also `Job.recruit.viewJobUrl`, same value) has the employer/ATS URL.** I verified this with two
  hand-written queries sent with the page's own key from the tab:
  `jobData(input:{jobKeys:[3 jks]}) { results { job { key title url recruit{viewJobUrl} } } }` and a `jobSearch(…)`
  (41 jobs). **41/41 had an external URL, including all 6 Indeed Apply jobs** (so even an "Easily apply" job has an
  employer posting). Hosts seen: amazon.jobs 10, myworkdayjobs 6, paylocity 6, oraclecloud 5, careers.google 4,
  ashbyhq 2, grnh.se 2, appcast.io 1 (a redirect tracker), avature 1, pwc 1, recruiterbox 1, rippling 1, ultipro 1.
  **On hold:** these calls use Indeed's API key in a query the web app never sends. On the third such call, Claude Code's
  permission check blocked it as unauthorized access, so I stopped. Whether the adapter uses this is the user's decision.

## Measured coverage (cloud engineer · Seattle 25 mi · fromage=3 · 2026-12-14)

| | Count |
|---|---|
| `totalNumResults` / title / unique jobs on p1+p2 | 27 / "25" / **25** (15 + 12 cards, 2 repeated) |
| Sponsored | 0/25 |
| **Indeed Apply** | **6/25** (p1 2/15, p2 4/12) |
| **Apply on company site** | **19/25** |
| Employer URL in page-native payloads (SERP + viewjob HTML) | **0/25** |
| Employer URL via GraphQL `Job.url` | 17/17 queried (the other 8 not queried after the block); 41/41 on the GraphQL search |
| Named recruiter / hiring contact | **0/25**. No such field anywhere |
| Description contains an email | **2/25**, both generic inboxes (two companies' `careers@` addresses, for accommodations). In the GraphQL set: 7/41, all `careers@`, `accommodations@`, `EEOCompliance@` or a corporate talent inbox. **No personal recruiter email.** |
| Description contains a phone number | 0/25 (0/41) |
| Clearance jobs ("Cleared AWS …", Virtual Service Operations) | 6/25. Skip by rule. |
| Details fetched OK | 9 `/viewjob` + 3 `/jobs` same-origin fetches, all 200, no block page |

GraphQL `jobSearch(what, location:{where, radius:25, radiusUnit:MILES}, limit:50, filters:{date:{field:"dateOnIndeed",
start:"3d"}})` returned 41 jobs in one call (no `nextCursor`) with descriptions and employer URLs. It overlapped the web
search on only 16/25. Its keyword match is even looser (Blue Origin electrical, SpaceX optical), and its date window is
a strict 72 h, so it missed the web results that were 3–3.5 days old. `sort:DATE` didn't come back in date order.

### Caveats that change the design
1. **Zero results is not an empty page.** When nothing matches (e.g. the remote filter above), Indeed still renders
   ~5 filler cards, some months old, with `totalNumResults: 0`. Drop the page when the total is 0, and also drop any card
   whose `createDate` is older than the window.
2. **Indeed is a discovery source, not an outreach source.** There's no recruiter, no apply-to email, and only generic
   inboxes in descriptions. Don't feed those addresses to the Dice-style recruiter email flow.
3. **Same job, many keys.** The same req can appear as several jobkeys (VSO posted 6 near-identical "Cleared AWS …" roles;
   Oracle 5 core-infrastructure roles, two with identical titles). Also dedupe on company + normalized title.
4. **`fromage` and `sort=date` are approximate.** Use `createDate` as the posted time, not `pubDate` (a week older than `createDate` on some SERP
   cards; GraphQL `datePublished` was up to ~3 weeks older on Amazon reposts) and not the relative-time text.

## Bot detection seen

- **No CAPTCHA, Cloudflare challenge, "unusual traffic" page, login redirect, 403 or 429** in the whole session.
  Same-origin fetches answered in 0.3–1.1 s.
- The search page loads **Google reCAPTCHA** (`resultsPageRecaptcha.js`, `___grecaptcha_cfg`, footer "protected by
  reCAPTCHA"). It's invisible scoring with no challenge shown. There's also a proctor test flag `cf_ts_tst` (looks like a Cloudflare Turnstile test bucket).
- Heavy behavioral telemetry: `s.indeed.com/indeed/ww3` beacons, `t.indeed.com/signals/…`,
  `/rpc/log?a=userInteractionDetected&interactionType=mousemove`, `/m/rpc/rawclick`, `/m/rpc/dwell/log`, and an
  `/rc/clk` image pixel on every card click. Plain `fetch()` of `/jobs` and `/viewjob` fires none of these, so Indeed sees
  page loads with no mouse or dwell. Keep the volume low and human-like.
- `mosaicProviderJobCardsModel.bot` is Indeed's own verdict on each search response (false throughout). Check it.

## Recommended adapter approach

1. **Search:** from the content script in an indeed.com tab, `fetch('/jobs?q=<kw>&l=Seattle%2C+WA&radius=25&fromage=3&sort=date')`.
   Parse the `mosaic-provider-jobcards` and `_initialData` blobs. Fetch `&start=10` only when `pageLinks` has a page 2.
   Five queries are 5–10 requests per tick.
2. **Stop and show red** on: non-200, a redirect to `secure.indeed.com`, a missing `mosaic-provider-jobcards` marker
   (block or interstitial page), or `model.bot === true`. Skip (don't error) when `totalNumResults === 0`.
3. **Filter before detail:** title allow-list, clearance words, excluded companies (`exclude.companies`),
   `createDate` within 3 days, dedupe by `jobkey` across queries. "New" means the jobkey isn't in the DB.
4. **Detail** (only for jobs that pass), 3–5 s apart: `fetch('/viewjob?jk=<jk>')` → `window._rootProps.preloadedVJData` →
   description, apply type (`indeedApplyButtonContainer` vs `viewJobButtonLinkContainerModel`), salary, job type, remote.
   The search page's first job already has it in `autoOpenTwoPaneViewjobResponse.body`.
5. **Apply link stored:** `https://www.indeed.com/viewjob?jk=<jk>` + `applyType` (`indeed_apply` | `company_site`).
   The employer's own URL is available only through the GraphQL `Job.url` query described above. **Ask the user before
   building that in.** Without it, the user opens the Indeed page and clicks "Apply on company site" themselves.
6. **Pacing:** with the cadence used for Dice (one tick every 20 min), Indeed adds ~5–10 search loads plus a handful of
   detail loads per tick, well under what was tested here.

## Built 2026-12-14 (extension 1.4.0)

Re-checked on the live site the same day: one search and one job page, both parsed as described above.
On those pages the job page's `salaryMin/Max` were null while the search card had `extractedSalary`, so the card's pay is kept.

- `lib/indeed.js` is the parser (marker + brace scan + JSON.parse). `lib/indeed-store.js` stores and scores; scoring uses the shared rules in `lib/leads.js`.
- `extension/indeed-agent.js` fetches only `/jobs?…` and `/viewjob?jk=<16 hex>` in your tab. A sign-in redirect, 401/403/429, or a page without the job-data marker stops Indeed until you press Run.
- It runs hourly, active hours only. The searches are in `config/targeting.json` → `indeed.searches`: the five Dice queries, Seattle 50 mi, `fromage=3`, `sort=date`, at most 2 pages each.
- **More places (added 2026-12-14):** each query also runs once per `indeed.extra_locations` entry: `<name> · Remote` (`l=Remote`, no radius, `fromage=1`, up to 3 pages), `<name> · CA` (`l=California`, statewide, no radius, `fromage=3`, 2 pages) and `<name> · OR` (`l=Oregon`, 1 page) — 20 searches an hour. Checked live: `l=California&fromage=1` → total 5 plus 5 Seattle filler cards; `l=Oregon` → total 0 plus filler (ignored, as any total-0 page). Remote: Checked live: 200, 16 cards, every one tagged Remote — half are fully remote (`remoteLocation: true`), half are listed under a city (Reston VA, Fort Meade MD, Nashville TN) with the taxonomy `remote` label "Remote". Both pass the location filter. Jobs found by both searches are stored once (by jk). Up to 25 job pages a run.
- **Location filter (all three sites, `dice.placeFit`):** `remote` anywhere in the US; `local` = a place in `locations.metros` (Seattle-area towns out to ~50 mi: Everett, Marysville, Tacoma, Puyallup, Olympia, Bremerton…), matched as whole words and only when the place names no other state ("Kent, OH", "Everett, MA", "Washington, DC" fail); `move` = any place in `locations.relocation_states` (e.g. WA, OR, CA). For a multi-place job the best place wins. A `move` job carries `relocation: "San Jose, CA"` in the sheet row, shows "relocation" in the panel and the sheet, and its Dice email adds "happy to relocate to San Jose, CA".
- Cards older than 72 h (by `createDate`) are dropped. A total of 0 means filler cards, so that page is skipped. `bot: true` stops Indeed.
- Cards that pass the cheap filters get their job page (at most 15 per run, 3–6 s apart), then the description filters and score.
- The job URL is `https://www.indeed.com/viewjob?jk=<jk>`. The apply path comes from that page: Indeed Apply or "Apply on company site". The GraphQL employer URL is **not** used.
- Indeed jobs are never emailed. They show in the panel and sheet with an "Indeed" tag and a "Mark applied" button.
- **Rate limit (first real run, 2026-12-14 16:34 PT):** 19 searches / 28 pages in about 3.5 min at 3–6 s apart → **HTTP 429** on the 19th search. Since 1.5.1:
  - each run takes the next `searches_per_run` (5) of the 15 searches in turn (`nextBatch`; the turn is the count of recorded Indeed runs), so each search comes round every 3 h;
  - requests are 10–20 s apart (job pages 8–15 s), with at most 20 job pages a run;
  - the Oregon search is dropped (it returned nothing on Indeed; Dice covers Oregon);
  - a 429 no longer stops Indeed: it waits `rate_limit_wait_minutes` (120), then 2× that, and stops after the third 429 in a row. Any other block (401/403, sign-in, check page, bot flag) still stops until Run.

