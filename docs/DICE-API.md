# Dice — how search and job detail actually work

Mapped on 2026-12-14 by installing a fetch/XHR logger in a signed-in dice.com tab and using
the UI normally: search, click a card, page forward. Then every call was replayed by hand.
Same approach as [`JOBRIGHT-API.md`](JOBRIGHT-API.md).

## The short version

Dice is a Next.js App Router site. Its real backend (`/v1/dice/jobs/search`) is called only
from Dice's servers. The browser never calls it directly, so there's no JSON API to copy
from the Network tab. But **every Dice page also exists as a React Server Component (RSC)
payload**: send the same URL with the header `RSC: 1` and you get `text/x-component`
instead of HTML. The data we need is embedded in it as plain JSON objects.

| What the UI does | What we call | Returns |
|---|---|---|
| Search / page N | `GET /jobs?<params>` with `RSC: 1` | The search response, `{data:[…30 jobs], meta:{…}, _links}` |
| Open a job | `GET /job-detail/<guid>` with `RSC: 1` | The recruiter, the **apply-to email**, contract terms, description HTML, skills |
| Click a card in split view | `POST /jobs` with `next-action: <42-char id>`, body `["<guid>","$undefined","<company>"]` | Same detail as above. **Don't use it:** the action id is a build hash that changes with every Dice deploy. |
| Recruiter online dot | `POST /jobs` with `next-action`, body `[["<recruiterId>"]]` | `{status:"Online"/"Offline", activeTime}`. Nice for ranking, not needed. Same build-hash problem. |
| Match-score widget | `GET /platform/api/jobs/<guid>/legacy-job-detail-match-score` | Dice's match % vs your Ideal Job (JSON) |

All calls are same-origin from a dice.com tab with your session cookies. **Run them from a
content script in your real Chrome.** Dice loads a fingerprinting beacon (`/vc7eq8/ag/g/c`)
on every page, so a Node script on the Mac would look like a bot.

## Search — `GET /jobs?…` + `RSC: 1`

Parameters that work, verified by checking `meta` and the results:

| Param | Example | Effect |
|---|---|---|
| `q` | `cloud engineer` | Keywords. **Relevance is loose**: "cloud engineer" also returns SAP ABAP, Salesforce, Jira admin and PM jobs, so our own title filter is mandatory. |
| `location` | `Seattle, WA, USA` | Geocoded server-side, with `meta.searchedLocation` echoing lat/long |
| `radius` | `50` | Miles (default 30) |
| `page` | `2` | 1-based |
| `filters.postedDate` | `ONE` / `THREE` / `SEVEN` | Today, last 3 days, last 7 days |
| `filters.employerType` | `Recruiter` / `Direct Hire` / `Other` | Works, but see the caveat below |
| `filters.employmentType` | `CONTRACTS`, `FULLTIME`, `PARTTIME`, `THIRD_PARTY` | Works |
| `filters.workplaceTypes` | `Remote` / `Hybrid` / `On-Site` | Narrows the results (136 of 145) but doesn't make them exact. Filter again ourselves. |
| `pageSize` | — | **Ignored, always 30** |
| `sortBy` / `sort` / `filters.sortBy` | — | **Ignored, always `relevance`.** No date sort exists. |

**Polling strategy that follows from this:** use `filters.postedDate=ONE` and read pages
1…`meta.pageCount`. Today's matches for one query are 20–30 jobs, so usually one page. A job
is "new" when its `guid` isn't in the DB yet.

`meta`: `currentPage, pageCount, pageSize (30), totalResults, sortBy, searchId,
searchedLocation{radius, name, latitude, longitude}, facetQueryResults[]` (counts per
filter value, handy for the board).

Each job in `data[]`:
```
guid, id, title, summary (≈150 chars), postedDate, modifiedDate,
companyName, companyProfileId, clientBrandId, employerType ("Recruiter"|"Direct Hire"|"Other"),
employmentType ("Contract" | "Full-time" | "Third Party, Contract" …), salary (free text),
jobLocation{city,state,region,country,displayName}, workplaceTypes[], isRemote,
workFromHomeAvailability, easyApply, willingToSponsor, positionId, detailsPageUrl, score
```

## Job detail — `GET /job-detail/<guid>` + `RSC: 1` (≈95 KB)

Pull these objects out by key (find `"key":`, then read the balanced `{…}`):

| Key | Shape | Notes |
|---|---|---|
| `applicationDetail` | `{type, url, email, ccEmail}` | `type` = `APPLY_TO_EMAIL` (Easy Apply forwards your application to `email`) or `APPLY_TO_URL` (company ATS). **The email isn't shown anywhere on the page, but it's in the payload.** |
| `initialData` | `{id, firstName, lastName, jobTitle, company{name}, privateEmailVisible, shareableLink, fullName}` | The recruiter. `id` = recruiter id (also the `/recruiter-profile/<id>` slug). Absent when the post has no named poster. |
| `employmentDetail` | `{contract:{types:["CONTRACT_W2","CONTRACT_CORP_TO_CORP","CONTRACT_INDEPENDENT"], term:"12 Months"}}` | Lets us drop C2C-only jobs and know if W2 is offered |
| `__html` (×2) | two T rows: a schema.org **JobPosting JSON-LD** (larger; has `baseSalary` min/max even when the card says "Depends on Experience", `employmentType`, `hiringOrganization`) and the description HTML | Skills, end client ("Client: Microsoft"), clearance keywords, sometimes a second email; pay from the JSON-LD. Other T rows on the page are SVG paths and a session JWT; the parser never reads them. |
| `jobGuid, legacyJobId, jobTitle, companyName, applyType, skills` | | Header data |

## Measured coverage (cloud engineer · Seattle 30 mi · posted today, 28 jobs)

| | Count |
|---|---|
| Fetched OK (≈55 requests in ~3 min, 1.5–2.5 s apart) | 28/28, no 403 or 429 |
| `APPLY_TO_EMAIL` with an address | **21/28 (75%)** |
| `APPLY_TO_URL` (Zscaler, Costco, UnitedHealth, General Dynamics, Randstad …) | 7/28, with no email: apply on their site |
| Named recruiter (`initialData`) | 16/28 |
| Address is an **ATS inbox**, not a person (`ceipalsubsrouting.com`, `ceipalresumeinbox.com`, `oorwin.ai`) | 6 of the 21 |
| **A person's work email** (e.g. `jdoe5@agency.example`) | **≈15/28 (54%)** |

### Caveats that change the design
1. **Emailing the apply-to address is applying.** For `APPLY_TO_EMAIL` jobs, Dice's own Easy
   Apply just sends your résumé there. So our email is an application plus a personal note,
   which counts for double-submission rules.
2. **ATS routing addresses** (CEIPAL, Oorwin, and probably others) are parsed by software.
   Send them a clean application email (résumé attached, short body), not a "quick chat?" note.
   Keep a list of these domains and flag them in the panel.
3. **`employerType` is unreliable.** Staffing firms (StoneGate, Kforcetech, Cyma, VDart, eTeam,
   Decision Six) post as "Direct Hire". Classify agency vs employer ourselves from the
   company name, a known-agency list, and description phrases ("our client", "C2C", "W2/C2C").
4. **One person can post many jobs** (one recruiter posted 2 of the 28). The recruiter
   cooldown must be per address, not per job.

## Pacing used, and what's safe

- Search: one request per saved search per tick, plus page 2 only when `pageCount > 1`.
- Detail: only for jobs that pass the title, location and exclusion filters, 2–5 s apart.
- In the test: ~10 searches + ~45 details in ~3 min with no throttling. Production runs well below that (a tick every 20 min, a handful of new jobs each).
- Any non-200, any HTML where `text/x-component` was expected, or a redirect to login → stop and show red in the panel.
