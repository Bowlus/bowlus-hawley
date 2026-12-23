# Asana Portfolio Import

Hawley mirrors the production Asana scope used for worker assignment tracking:

- `Fabrication - 2026` (`1212620750946278`)
- `VINs - 2026` (`1212620750946276`)
- `VINs - 2025` (`1209131297411860`)
- `Service - 2026` (`1216220166218947`)
- `Service - 2027` (`1221097209131909`)

It also mirrors the standalone `Engineering Changes` project
(`1212721039355237`). Engineering Changes is a direct project scope rather
than an Asana portfolio. Its full nested task tree is mirrored, so assigned
work remains visible even when it sits below multiple ECO/function levels.
Its assigned tasks are valid worker-tracking work, but they are excluded from
production load, capacity, phase pace, and burn-down.
Its first event-cursor baseline recrawls this direct project alone, so it does
not delay the one-minute VIN/Fabrication freshness loop.

The source import is read-only against Asana. It writes only to local Postgres.

## Command

```powershell
npm run pg:pull:asana
```

Useful scoped checks:

```powershell
npm run pg:pull:asana -- --portfolio fabrication --limit-projects 1
npm run pg:pull:asana -- --portfolio vin --skip-subtasks
npm run pg:pull:asana -- --portfolio vin2025
npm run pg:pull:asana -- --portfolio vins
npm run pg:pull:asana -- --portfolio engineering
npm run pg:pull:asana -- --portfolio service
```

## Mirrored Tables

- `raw.asana_portfolios`
- `raw.asana_portfolio_projects`
- `raw.asana_projects`
- `raw.asana_tasks`
- `raw.asana_task_project_memberships`

`raw.asana_tasks.raw_json` keeps the full requested task payload. The importer
also breaks out the fields needed for fast worker/reporting queries: task name,
parent task, assignee, completion state, completed date, start/due dates,
actual time, project, modified time, permalink, subtask count, and custom field
payload.

`raw.asana_task_project_memberships` is intentionally separate from
`raw.asana_tasks.project_gid` because Asana tasks can live in multiple projects
and sections. This keeps Hawley from prematurely flattening Asana's model while
we build the faster worker page.

## Rev1 Alignment Notes

The existing Shop Ops Rev1 bootstrap script maps these portfolios this way:

- Fabrication portfolio -> `Cycle Project`
- VINs - 2026 and VINs - 2025 portfolios -> `VIN Project`
- Engineering Changes direct project -> `Engineering Change`
- Service - 2026 and Service - 2027 portfolios -> `Service Project`

Hawley stores that `task_type` on `raw.asana_portfolio_projects` so the later
normalization layer can reproduce the Rev1 distinctions instead of treating all
Asana projects as identical.

The importer requests completed tasks using:

```text
completed_since=1970-01-01T00:00:00.000Z
```

That is deliberate. The fast worker/reporting layer needs historical completed
tasks and actual time, not only open tasks.

## Field Coverage

Asana does not have Airtable-style hidden fields, but the API only returns fields
that are explicitly requested. Hawley currently requests:

- task identity, subtype, parent, created/modified timestamps
- completion state, completed timestamp, start/due dates
- assignee GID/name/email
- `actual_time_minutes`
- `num_subtasks`
- project/section memberships
- custom field identity, display value, text/number/date values, enum values
- notes and permalink

The production portfolio importer follows Rev1's practical model and pulls
top-level project tasks plus first-level subtasks by default. Increase
`HAWLEY_ASANA_SUBTASK_DEPTH` or pass `--subtask-depth N` if deeper nesting
becomes operationally important there. The direct Engineering Changes mirror
is intentionally different: it follows the full subtask tree so administrative
tracking work is not omitted by nesting depth.

### VINs - 2025 tracking boundary

VINs - 2025 is imported as a permanent Hawley VIN source so its open tasks can
be assigned with `Assigned On` and tracked in the worker app. The import does
not by itself place legacy projects into current production pacing; a task only
appears in a worker's daily assignment list when it is assigned to that worker
for that date (or remains unfinished carryover).

`vin` refreshes only VINs - 2026 for a targeted project/event refresh.
`vin2025` refreshes only VINs - 2025, while `vins` (and the default `both`)
refreshes both VIN portfolios.

### Service tracking boundary

Service, repair and CPO tasks appear on a worker's page like any other task: an
assignee plus `Assigned On`. They are excluded from phase/cycle load, worker
capacity, average task times and the unmapped-task review, even when the task
has a Cycle or sits in a section named after a phase.

If Hawley's Asana login cannot open a Service portfolio, the import skips it
with a warning (`skippedPortfolios` in the run summary) instead of failing. A
project added to a Service portfolio arrives with the nightly refresh; after
that its changes follow the one-minute event watcher. Each new year's portfolio
has to be added to `PORTFOLIOS` in `pull-asana.js` and to `asana-scope.js`.

## First Import Baseline

First SW_Machine full import run: 2026-07-06.

Source scope:

- `Fabrication - 2026`: 11 projects
- `VINs - 2026`: 19 projects

Imported counts:

- `raw.asana_portfolios`: 2
- `raw.asana_portfolio_projects`: 30
- `raw.asana_projects`: 30
- `raw.asana_tasks`: 10,829
- `raw.asana_task_project_memberships`: 11,110

Run summary:

- project task/subtask rows fetched: 10,966
- distinct Asana task GIDs: 10,829
- source records read: 10,998
- local Postgres rows inserted/updated during run: 22,292
