# Job Agent

A local, zero-dependency agent for a job search.

- **Find jobs.** A Chrome extension (MV3) reads new postings from Dice, JobRight and Indeed in your own signed-in tabs, and the server reads LinkedIn's public job pages.
- **Score and store them.** A Node server filters, scores and de-duplicates the postings into one SQLite file, and lists them on a roles sheet.
- **Let Claude Code read it.** An MCP server gives Claude Code read-only access to the pipeline.

```
 your Chrome (signed in)                         this machine
 ┌───────────────────────────────┐              ┌──────────────────────────────────────┐
 │ dice.com / jobright.ai /      │  same-origin │ server/server.js  127.0.0.1:8787      │
 │ indeed.com tab                │  fetch only  │   filters · score · clusters          │
 │   content script ─────────────┼──> the site  │   roles sheet /roles · dashboard /    │
 │        │                      │              │   settings /settings · pollers        │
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
| **Dice** | 20 min ± jitter, active hours | Saved searches (RSC), then each new job's detail page | It scores the job and stores the apply link (Easy Apply or the company site). |
| **JobRight** | hour | The Recommended list (JSON API) | Dice posts in it go to the Dice flow. The rest are scored and appear with their apply link. |
| **Indeed** | hour, 5 searches per run in turn | Search results, then the job page of each new card that passes the filters | It scores the job and stores the apply link (Indeed Apply or the company site). |
| **LinkedIn** | hour, active hours | The public, signed-out job search and job pages, read by the server with no account | It scores the job and stores the apply link. |

Every job goes through the same rules (`lib/leads.js`, `lib/dice.js`):
- the title must match the include list and not the exclude list;
- the company must not be on the excluded list;
- the job must not need a security clearance;
- the pay must not be below your floor.

Location is sorted three ways by `placeFit`:
- `remote`: remote anywhere in the US;
- `local`: one of your nearby towns, checked as whole words and with a check against other states, so "Kent, OH" doesn't count as Kent, WA;
- `move`: any place in your relocation states.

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
- **One row per role.** When several agencies post the same role, the posts are clustered into one:
  - a cluster needs the same core title (with level and work-mode words removed);
  - and either the same end client, or description shingles with Jaccard similarity ≥ 0.6.
- **Local server hardening.** The server sends no CORS headers. It refuses writes from other origins, and it checks the Host header against DNS rebinding.
- **One SQLite file, two processes.** The HTTP server and the MCP server share `node:sqlite` in WAL mode. Schema changes are versioned migrations (`PRAGMA user_version`).
- **Zero dependencies, 104 tests.** The tests use `node:test`, with saved-response fixtures and a throwaway database.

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

**Claude Code:** register `npm run mcp` as a stdio MCP server. Its tools are all read-only:

| Tool | Returns |
|---|---|
| `pipeline_status` | Jobs by stage and source, excluded companies and limits |
| `jobs_list` | Jobs, filtered by status, source, query or minimum fit score |
| `job_get` | One job with its listings and event history |

## Configuration

Edit everything at **http://127.0.0.1:8787/settings**. It also has links from the dashboard, the roles sheet and the side panel. The main sections:
- **Job search**: titles, places, pay and exclusions.
- **Sites**: searches, schedule and pacing.

Every save is checked first, and nothing is written if any field is wrong. The previous file is copied to `data/config-backups/` (the last 20 are kept), and each site picks up the change on its next run.

The settings live in `config/targeting.json`, which is git-ignored. Without it, the agent runs on the example file, and your first save on the Settings page creates your own copy. The main sections:

| Key | What it controls |
|---|---|
| `candidate` | Name and résumé path |
| `titles` | Include, exclude and "loose domain" title lists |
| `locations` | `metros` (nearby towns), `remote`, `relocation_states` |
| `pay`, `exclude`, `boost` | Pay floors and targets, excluded companies, clearance words, boost keywords |
| `dice`, `indeed`, `jobright`, `linkedin_jobs` | Searches, extra locations, page limits, pacing, active hours |

## Layout

| Path | What it is |
|---|---|
| `extension/` | MV3 extension: `background.js` (alarms, runs, auto-reload), `dice-agent.js`, `indeed-agent.js`, `harvester.js` (JobRight), `sidepanel.*`, `autoskip.js` |
| `server/` | HTTP API, dashboard, roles sheet and settings page |
| `lib/` | Parsers, stores, scoring (`leads.js`), clustering, `settings.js`, migrations |
| `mcp/` | MCP server (JSON-RPC 2.0 over stdio) |
| `config/targeting.example.json` | Example config, also the one the tests run on |
| `docs/` | Reverse-engineering notes for Dice, Indeed, JobRight and LinkedIn's public job pages |
| `test/` | `node:test` suites and fixtures |

## Responsible use

The site adapters call undocumented endpoints with your own session. They run at human pace and stop when a site pushes back. Job boards' terms may restrict automated access, so read them and keep the pacing conservative.

## License

MIT
