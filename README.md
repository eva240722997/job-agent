# Job Agent

A local, zero-dependency agent for a job search.

- **Find jobs.** A Chrome extension (MV3) reads new postings from Dice, JobRight and Indeed in your own signed-in tabs.
- **Score and store them.** A Node server filters, scores and de-duplicates the postings into one SQLite file.
- **Email recruiters, with your approval.** Recruiter emails are written from templates and go out through the Gmail API only after you approve them.
- **Let Claude Code read it.** An MCP server gives Claude Code read-only access to the pipeline.

```
 your Chrome (signed in)                         this machine
 ┌───────────────────────────────┐              ┌──────────────────────────────────────┐
 │ dice.com / jobright.ai /      │  same-origin │ server/server.js  127.0.0.1:8787      │
 │ indeed.com tab                │  fetch only  │   filters · score · clusters          │
 │   content script ─────────────┼──> the site  │   roles sheet /roles · dashboard /    │
 │        │                      │              │   Gmail API sender + reply checker    │
 │ service worker (alarms) ──────┼── HTTP ─────>│           │                           │
 │ side panel (cards, Run, mode) │              │           ▼                           │
 └───────────────────────────────┘              │   data/job-agent.db (SQLite, WAL)     │
                                                │           ▲                           │
 Claude Code ── MCP stdio ──> mcp/server.js ────┼───────────┘  config/targeting.json    │
                                                └──────────────────────────────────────┘
```

## What it does

| Source | Every… | What it reads | What happens next |
|---|---|---|---|
| **Dice** | 20 min ± jitter, active hours | Saved searches (RSC), then each new job's detail page | It picks out the recruiter and the apply-to email, sorts the address into person, ATS inbox or shared inbox, and drafts an email. |
| **JobRight** | hour | The Recommended list (JSON API) | Dice posts in it go to the Dice flow. The rest are scored and appear with their apply link. |
| **Indeed** | hour, 5 searches per run in turn | Search results, then the job page of each new card that passes the filters | It scores the job and stores the apply link (Indeed Apply or the company site). Indeed jobs are never emailed. |

Every job goes through the same rules (`lib/leads.js`, `lib/dice.js`):
- the title must match the include list and not the exclude list;
- the company must not be on the excluded list;
- the job must not need a security clearance;
- the pay must not be below your floor.

Location is sorted three ways by `placeFit`:
- `remote`: remote anywhere in the US;
- `local`: one of your nearby towns, checked as whole words and with a check against other states, so "Kent, OH" doesn't count as Kent, WA;
- `move`: any place in your relocation states. The email then offers to relocate there.

Each job then gets a fit score from 0 to 100, built from title, skills overlap, pay, employment type and boost keywords.

## Engineering highlights

- **No DOM scraping.** Each site is read through the JSON or RSC endpoints its own web app calls, sent same-origin from a content script in a tab you're signed in to. The parsers (`lib/dice.js`, `lib/indeed.js`, `lib/jobright.js`) keep every key path in one place, and tests run them against saved-response fixtures. When a site changes, one test fails and nothing else breaks. The endpoint notes are in [`docs/`](docs).
- **MV3 constraints handled.**
  - Chrome's Private Network Access stops a public page from calling `127.0.0.1`, so all traffic to the local server goes through the service worker.
  - Polling runs on `chrome.alarms` with jitter, inside your active hours.
  - The extension reloads itself when its files change. The server watches `extension/` and serves `GET /api/reload`, and the worker waits for any run in progress to finish before it reloads.
- **Polite by design, with stop rules.**
  - Requests are paced (10–20 s apart on Indeed).
  - Searches rotate in batches, so one run never sends a burst.
  - An HTTP 429 means wait and retry with backoff: 2 h, then 4 h, then stop.
  - A sign-in wall, a challenge page or a bot flag stops that site until you press Run. It never tries to get around a challenge.
- **One email per role.** When several agencies post the same role, the posts are clustered and only one contact is picked:
  - a cluster needs the same core title (with level and work-mode words removed);
  - and either the same end client, or description shingles with Jaccard similarity ≥ 0.6;
  - each recruiter also has a 14-day cooldown.
- **Guarded email.** **Review** is the default: nothing is sent until you approve it. **Auto** sends only when every guard passes:
  - the fit score is high enough;
  - the address was published in the posting;
  - W2 terms;
  - the post wins its cluster;
  - the recruiter is outside the cooldown;
  - the daily cap is not reached, it is a weekday within business hours, and the random spacing has passed.

  Safety around sending:
  - A bounce spike or a Gmail auth error pauses sending.
  - A send whose outcome is unknown is never retried.
  - Headers are checked against injection.
  - Templates claim only skills listed in `mail.claim_skills`.
- **Local server hardening.** The server sends no CORS headers. It refuses writes from other origins, and it checks the Host header against DNS rebinding. The Gmail token is stored `chmod 600` and never reaches the browser.
- **One SQLite file, two processes.** The HTTP server and the MCP server share `node:sqlite` in WAL mode. Schema changes are versioned migrations (`PRAGMA user_version`).
- **Zero dependencies, 104 tests.** The tests use `node:test`, with a fake Gmail and a throwaway database.

## Quick start

Requires Node ≥ 22.13 (built-in `node:sqlite`).

```bash
npm test                                            # runs on config/targeting.example.json
cp config/targeting.example.json config/targeting.json   # then make it yours (git-ignored)
npm start                                           # http://127.0.0.1:8787  (/roles = the roles sheet)
```

**Chrome extension:**
1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and pick `extension/`.
4. Open dice.com, jobright.ai or indeed.com while signed in, then open the side panel from the toolbar.

**Gmail (optional):** open **/settings → Gmail** and follow the checklist ([`docs/GMAIL-SETUP.md`](docs/GMAIL-SETUP.md) has the same steps). You create your own OAuth client, and nothing is sent until you approve it in the panel.

**Claude Code:** register `npm run mcp` as a stdio MCP server. Its tools are all read-only:

| Tool | Returns |
|---|---|
| `pipeline_status` | Jobs by stage and source, people, outreach waiting for approval, excluded companies and caps |
| `jobs_list` | Jobs, filtered by status, source, query or minimum fit score |
| `job_get` | One job with its listings, people, outreach and events |

## Configuration

Edit everything at **http://127.0.0.1:8787/settings**. It also has links from the dashboard, the roles sheet and the side panel. The page has five sections:
- **Gmail**: a setup checklist that takes the OAuth client file, plus Connect, Send test to me and Disconnect.
- **Sending**: Review or Auto mode, pause, the daily cap, the send window and the Auto guards.
- **You & email pitch**: shows a live preview of each email template.
- **Job search**.
- **Sites**: searches, schedule and pacing.

Every save is checked first, and nothing is written if any field is wrong. The previous file is copied to `data/config-backups/` (the last 20 are kept), and each site picks up the change on its next run.

The settings live in `config/targeting.json`, which is git-ignored. Without it, the agent runs on the example file, and your first save on the Settings page creates your own copy. The main sections:

| Key | What it controls |
|---|---|
| `candidate` | Name, email, résumé path, and `on_resume`: the employers and schools a referral opener may mention |
| `titles` | Include, exclude and "loose domain" title lists |
| `locations` | `metros` (nearby towns), `remote`, `relocation_states` |
| `pay`, `exclude`, `boost` | Pay floors and targets, excluded companies, clearance words, boost keywords |
| `dice`, `indeed`, `jobright` | Searches, extra locations, page limits, pacing, active hours |
| `mail` | Caps, send window, spacing, cooldown, Auto rules, `exclude_posters`, signature, `claim_skills`, `pitch` |

`mail.pitch` holds every fact about the candidate that appears in an email or a LinkedIn note: role, intro, credential, work status, notice period, and `note_intro` / `note_intro_shared` for connection notes. The code adds only facts about the job. A referral opener ("we've both worked at …", "fellow … alum") names only what `candidate.on_resume` lists, so an older employer that a job board still knows about, but your résumé leaves out, is never claimed.

## Layout

| Path | What it is |
|---|---|
| `extension/` | MV3 extension: `background.js` (alarms, runs, auto-reload), `dice-agent.js`, `indeed-agent.js`, `harvester.js` (JobRight), `sidepanel.*`, `autoskip.js` |
| `server/` | HTTP API, dashboard, roles sheet and settings page |
| `lib/` | Parsers, stores, scoring (`leads.js`), clustering, mail templates, `mailer.js`, `gmail.js`, `email-finder.js`, `settings.js`, migrations |
| `mcp/` | MCP server (JSON-RPC 2.0 over stdio) |
| `config/targeting.example.json` | Example config, also the one the tests run on |
| `docs/` | Reverse-engineering notes for Dice, Indeed and JobRight, and the Gmail setup |
| `test/` | `node:test` suites and fixtures |

## Responsible use

The site adapters call undocumented endpoints with your own session. They run at human pace and stop when a site pushes back. Job boards' terms may restrict automated access, so read them and keep the pacing conservative.

Emails go only to addresses published in the posting. A guessed address is marked as guessed and is never sent automatically.

## License

MIT
