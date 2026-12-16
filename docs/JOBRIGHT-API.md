# JobRight internal API — reverse-engineering notes

Captured 2026-08-20 against a live, signed-in session by patching `window.fetch`
and `XMLHttpRequest` on `jobright.ai` and driving the real UI.

All calls are **same-origin** to `https://jobright.ai/swan/*` and authenticate
purely with the session cookie. There is no bearer token and no custom auth
header, so any code running in a signed-in `jobright.ai` page (i.e. a content
script) can call them with `credentials: 'include'`.

The app uses **XHR (axios)**, not `fetch` — patch both if you re-verify this.

---

## 1. Applied jobs — `POST /swan/job/applied/jobs-v3`

```jsonc
// request
{ "pageSize": 30, "cursor": "<opaque string, omit on first page>" }
// response
{ "success": true, "errorCode": 10000,
  "result": { "list": [ /* job items */ ], "cursor": "…", "hasMore": true } }
```

**`pageSize` is capped at 30 server-side.** This matters more than it looks:
asking for 50 still returns 30 *and* desynchronises `hasMore`, so the walk
terminates early. Measured on this account:

| pageSize sent | pages walked | unique jobs |
|---|---|---|
| 50 | 3 | 90 ❌ |
| 30 | 5 | **144 ✅** (matches the UI's "Applied(144)") |

**`position` is not an offset.** An earlier attempt paginating with
`{position, pageSize}` returned 210 duplicates across 8 pages and only 30 unique
jobs. Use the cursor. `GET` on this path returns HTTP 400 / `errorCode 20000`.

Sibling endpoints with the same shape: `/swan/job/liked/jobs-v2`,
`/swan/recommend/auto-apply/jobs`. `/swan/job/applied/search-jobs` exists but
rejected every payload shape tried.

### Job item fields that matter

```
impId, displayScore, applyTime (epoch ms), applyStatus (0 = applied), source
jobResult.{ jobId, jobTitle, jobSeniority, jobLocation, workModel, employmentType,
            salaryDesc, jobSummary, originalUrl, applyLink,
            jobRecruiter, jobRecruiterProfileUrl,
            socialConnections[], personalSocialConnections{} }
companyResult.{ companyId, companyName, companyLinkedinURL, companyURL, … }
```

### The gold: connections ship with the job list

No separate "insider connections" endpoint exists — the people are already in
the job payload. One list call gives you every contact.

```jsonc
"socialConnections": [
  { "firstName": "…", "fullName": "…", "logoUrl": "…",
    "companyName": "…", "jobTitle": "…", "linkedinUrl": "https://www.linkedin.com/in/…" }
],
"personalSocialConnections": {
  "company": [ { …same fields…, "matchCompanyName": "…" } ],   // "From your previous company"
  "school":  [ … ]                                             // "From your school"
}
```

Bucket → UI card mapping: `socialConnections` = *Beyond your network*,
`personalSocialConnections.company` = *From your previous company*,
`personalSocialConnections.school` = *From your school*.

Measured over the full 144 applied jobs:

| metric | count |
|---|---|
| applied jobs | 144 |
| jobs with ≥1 `socialConnections` | 110 |
| `socialConnections` rows | 344 |
| unique people (by linkedinUrl) | 329 |
| `personalSocialConnections.company` rows | 241 |
| `personalSocialConnections.school` rows | 0 |

---

## 2. Work email — `GET /swan/email/linkedin-to-email?url=<linkedin profile url>`

```jsonc
{ "success": true, "errorCode": 10000, "errorMsg": null,
  "result": ["first.last@agency.example"] }
```

`result` is an **array that is often empty** — a 200 with `[]` means "looked up,
found nothing" and must be recorded distinctly from "never looked up". Verified:
one recruiter → 1 address; a colleague on the same card → `[]`.

Costs credits: `GET /swan/credit/balance-v2` reports per-action costs
`{ base: 1, tailor: 2, email: 2, autofill: 4, coverLetter: 2 }`. Throttle it and
cap each run. A variant `/swan/email/external-linkedin-to-email` exists for the
"paste any LinkedIn URL" box.

---

## 3. Subject and body are **not** an API

Clicking **Connect Now** fires only `POST /swan/event/submit` (analytics). The
modal's subject and body are templated client-side, so there is nothing to
scrape and nothing to wait for — we own the copy. The exact strings JobRight
produces (reproduced verbatim by `server/template.js`, template `referral`):

```
Subject: Seeking Your Advice on {jobTitle} Position at {companyName}

Hi {firstName},

I hope you're doing well.

I came across the {jobTitle} position at {companyName} and believe it aligns
perfectly with my skills and experience. I'm highly interested in applying for
this role.

Could you share any insights or advice about the role and the team? I've
**attached my resume** for your reference and would appreciate it if you could
forward it to the hiring team.

Thank you for your time and assistance.

Best regards,
{senderName}
```

Modal DOM, if you ever do need to read it: `#email` (input), `#subject` (input),
`#body .ql-editor` (Quill contenteditable).

---

## 4. Other endpoints seen (276 total in the JS bundles)

Useful neighbours: `/swan/job/apply/count` (per-status tab counts),
`/swan/credit/balance-v2`, `/swan/payment/subscription`,
`/swan/job/apply-status/save`, `/swan/job/unapply`, `/swan/agent/job/list`,
`/swan/resume-tailor/history`, `/swan/orion/get-cover-letter`.

Re-derive the full list from a signed-in page:

```js
const srcs = [...document.querySelectorAll('script[src]')].map(s => s.src)
  .filter(s => s.includes('_next/static'));
const found = new Set();
await Promise.all(srcs.map(async s => {
  const t = await (await fetch(s)).text();
  (t.match(/["'`]\/swan\/[A-Za-z0-9_\-\/{}$.]+/g) || []).forEach(m => found.add(m.slice(1)));
}));
[...found].sort();
```

## 5. Recommended list — `GET /swan/recommend/list/jobs` (mapped 2026-12-14)

What the Recommended page itself sends (seen in the network log):

```
GET /swan/recommend/list/jobs?refresh=true&sortCondition=0&position=0&count=20&syncRerank=false    first page: fresh snapshot
GET /swan/recommend/list/jobs?refresh=false&sortCondition=0&position=20&count=20&syncRerank=false  next pages: 40, 60, …
-> { success, errorCode: 10000, result: { jobList: [ …20 items… ], impId } }
```

- `refresh=true` re-ranks and starts a snapshot; `refresh=false` pages through it. 18 pages gave
  346 jobs with no duplicates. A call without `refresh` serves the *next* unseen jobs each time
  (two calls in a row: 0 overlap), so always start with `refresh=true`.
- POST is refused (400 / `errorCode 20000`).
- The list follows the filters saved in the JobRight UI (for example a city +5 locations, a title +5 titles,
  Past 24 hours, Hidden Jobs on). All 346 were under 24 h old.
- Item = `{ displayScore, rankDesc, jobResult{…}, companyResult{…} }`. Useful `jobResult` keys:
  `jobId, jobTitle, jobLocation, jobLocations[], jobLocationWorkModels[{location, workModel[]}], isRemote,
  workModel, publishTime ("2026-12-14 17:42:22", UTC), salaryDesc, minSalary, maxSalary, employmentType,
  jobSummary, jdResponsibilitySummary, coreResponsibilities[], qualifications{mustHave[], preferredHave[]},
  detailQualifications{mustHave{yoe, education, hardSkill, softSkill}}, skillSummaries[],
  jdCoreSkills[{skill, score, type}], applyLink (= originalUrl), isCompanySiteLink, isClearanceRequired,
  isCitizenOnly, isDeleted, applicantsCount, repost, socialConnections[], personalSocialConnections{}`.
  No full description HTML (the bullets are enough to score). A full item is ~16 KB; the keys above ~8 KB.

Measured on the 346 (12-14):

| | |
|---|---|
| Employer / ATS apply link (`applyLink`) | 346 / 346 (Greenhouse 38, Ashby 22, Lever 8, Workday, iCIMS, …) |
| … of which Dice posts (`dice.com/job-detail/<guid>`) | 90; only 6 of the first 27 were already known to the Dice agent |
| Named recruiter (`jobRecruiter`) | 0 |
| JobRight people at the company (LinkedIn) | 297 jobs |
| `isClearanceRequired` / `isCitizenOnly` | 14 / 20 |
| Remote / Onsite / Hybrid | 160 / 161 / 25 |
| WA / remote / elsewhere | 53 / 160 / 133 |

How Job Agent uses it (`lib/jobright.js`, `lib/jobright-store.js`, `extension/harvester.js`):
- Hourly, active hours only. Uses an open jobright.ai tab, or opens one in the background and closes it after.
- Pages are 1.5–3 s apart, 20 pages max. Only the keys above are sent to the server; the people stay in the tab.
- A Dice post becomes a Dice lead, so the Dice agent fetches the recruiter and email. Everything else gets
  the Dice filters and score.

## Caveats

These are private, undocumented endpoints: they can change without notice, they
are rate-limited/credit-metered, and this is your own account's data. Keep the
throttle in place and re-verify §1's pagination behaviour if job counts ever
look short.
