# Hawley Admin Operations

Last updated: 2026-07-29

The Hawley Admin page is the operations control layer for shop-floor execution.
It lives in the Hawley worker web app at:

```text
/admin.html
```

The current admin surface has two active sections:

- Dashboard
- Project Creator

It is intentionally built as a place for more admin-only features over time.

## Last Two Days Of Changes

Recent work moved Hawley closer to a Postgres-first shop execution system:

- Employee account login was added behind `HAWLEY_AUTH_ACTIVE`.
- Nightly HB refresh and nightly Airtable worker-actuals backfill were added.
- Airtable `Tasks`, `Production`, `VINs`, and `Models` are mirrored into
  Postgres/HB tables for admin project creation.
- Airtable `CNC Parts Master` and `CNC Sheets` are mirrored into Postgres
  nightly. Hawley rebuilds task-template part, sheet, and material bridges from
  those source-owned Airtable relationships. They are reference context only:
  they do not change pacing or worker-assignment calculations.
- The Admin Dashboard now recreates the PLH-style pacing visuals from
  Postgres/HB data instead of the Daily Assignment Tracker runtime flow.
- Redundant admin summary panels were removed, leaving the visual pacing panels
  and a collapsed Configuration drawer for diagnostics.
- The dashboard now supports non-destructive true phase pacing overlays by cycle
  and phase.
- The Project Creator now supports both VIN and Fabrication project scopes,
  with preview-first behavior and a guarded Asana write path.

## People

Admin > People adds and changes the people in Hawley. It writes `hb.work_force` (worker list) and `core.app_users`
(sign-ins), matched by email. Use the person's Asana email, or their Asana tasks won't reach their worker page.

- Add someone with a role, department, hours per day and a temporary password. Office staff can have a sign-in only.
- Change a role or password. A new password signs the person out everywhere.
- Turn off access when someone leaves. They are signed out and leave the worker list; their history is kept.
- Admins can't change their own role or turn off their own access. Emails in `HAWLEY_AUTH_ADMIN_EMAILS` or
  `HAWLEY_AUTH_MANAGER_EMAILS` get that role back at every restart, so their role is fixed on this page.
- Every change is recorded in `core.app_auth_events` as `admin_people_*`, with who made it. Passwords are never recorded.

## Admin Dashboard

The dashboard is a Postgres-native version of the useful PLH dashboard signals.
It does not call the legacy Daily Assignment Tracker at runtime.

The main dashboard panels are:

- `Phase Pace Projection`
- `Phase-Cycle Burn-Down`
- shop efficiency gauges by Frames, Fab, Installation, and Shop
- collapsed Configuration drawer for source proof, schedule alignment, source
  runs, and true pace controls

Primary data sources:

- `hb.cycles`
- `hb.production_schedule`
- `hb.rev1_task_instances`
- `hb.phase_cycle_load_rev1`
- `hb.worker_phase_allocation_rev1`
- `hb.worker_cycle_bank_rev1`
- `hb.phase_cycle_pace_overrides`
- `raw.asana_tasks`
- `reporting.worker_daily_utilization`

The dashboard does not depend on the legacy Daily Assignment Tracker to know
whether the shop is on pace. The Phase-Cycle Burn-Down selects the freshest
complete phase-cycle source: it uses `hb.phase_cycle_load_rev1` when its HB
rebuild is at least as recent as the Airtable snapshot, and otherwise uses
`raw.airtable_phase_cycle_load`. This avoids displaying an incomplete or stale
HB rebuild while preserving event-driven HB freshness when it is current.

The Admin Dashboard automatically requests fresh dashboard data every 60
seconds while the page is visible. Returning to a backgrounded tab triggers an
immediate catch-up request. The refresh updates only dashboard state, so it does
not reset unsaved Project Creator input. Worker and manager assignment views use
the same 60-second refresh cadence.

The Capacity Recommendation workflow is staged and preview-first. When one or
more workers have already been staged, the next preview uses the remaining
unstaged gap. Its balance graphic labels the first bar **After staged work** and
the second bar **After this preview**; both cards and bars use the same staged
capacity values. Nothing is reassigned in Asana until **Commit combined plan**
is selected.

Phase pace sparklines use the green line for ideal productive burn-down at 7
hours 40 minutes per assigned worker per workday. This comes from the 7:00 a.m.
to 3:30 p.m. shift less two 10-minute breaks and one 30-minute lunch. The yellow
line is the projection at the current completion rate. A vertical marker shows
the last safe workday the remaining load can start and still finish by cycle
end. The calculation is `ceil(remaining hours / ideal daily phase hours)` and
counts backward from the final cycle workday. The timeline no longer draws a
dashed capacity projection.

Phase rows intentionally separate capacity from schedule pace. `On Track` and
`Off Track` are capacity decisions: a row is off track only when remaining work
exceeds remaining capacity. A separate `On Pace` or `Behind Pace` chip compares
completion with the phase's standard or true-phase target. This allows a phase
to be capacity-covered while still showing that work needs to accelerate.

`Frames` combines Frames 1 VIN work and Frames 2 component work into one
presentation row. During the transition that starts with C12, Frames 1 tasks
retain their VIN-project membership and gain a matching Fabrication-project
membership: `Frames 1 - VIN Lower` in F12.26 and `Frames 1 - VIN Upper` in
F13.26. Frames 2 is the existing cycle-batched component work (`Frames 2 - A`
and `Frames 2 - B`). Hawley treats the Fabrication Frames 1 placement as the
canonical execution location, preserves the VIN and cycle custom fields, and
counts the task once in Frames capacity.

Current-cycle load, completed hours, and remaining hours count only task
instances linked to that cycle's production-schedule rows. Unlinked tasks that
merely share a phase-cycle record are excluded because they may be carryover or
out-of-order prototype work. For example, C11 work on VINs 325/326 must not be
counted as C12 Frames load. C12 VINs 327/328 enter the row after their task
instances are created and linked to their C12 A1/A2 schedule rows.

The True Pace Starts table includes a persistent `Just in time` mode. Enabling
it sets the effective true start to the phase's current last safe start. Hawley
recalculates that date whenever remaining load or active staffing changes. A
manual date save returns the phase to manual mode; Reset removes the override.

Capacity uses active concurrent station staffing, not the total number of
workers qualified for or assigned some tasks in a phase during the cycle. Phase
F is capped at one concurrently assigned worker; additional Phase F-qualified
workers do not multiply its pacing capacity.

## Manager-Controlled Task Time Studies

An admin can open a worker's assigned-task page, choose **Add custom study** on
an open task, and name the measurement (for example, `Bending`). The worker
then sees a small Start/Stop control for that named lap while the normal task
timer is running. This supports focused studies without creating Asana subtasks
or modifying the source task shape.

Only an admin can apply or end a study. Ending it removes the lap control; it
can be re-applied later if the study resumes. A lap is a measured subset of the
normal task timer, not additional labor. Hawley closes any open lap when its
parent task timer stops, ends, completes, or is schedule-auto-stopped. Study
minutes therefore do not change Asana time entries, worker actuals, efficiency,
pacing, or capacity.

### Template-driven Bending study

`Tasks → Has Bending?` in Airtable is the source flag for the `Bending` study.
Hawley refreshes this flag at startup and every five minutes. A server-side
reconciliation then checks open assignments every minute and adds a ready
Bending lap control
only to open **FAB** assignments (`FAB`, `FAB-A/B`, or `FAB 1–3`) for a checked
template on the current workday. The reconciliation does not depend on a
manager or worker page being open, and it never creates, infers, or backfills
study time for a previous day. This is not automatic time
capture: the worker still starts and stops the Bending lap while the normal
task timer is running. The flag can be changed in Airtable without an app code
change. Ending an auto-created study keeps it ended for that worker, task, and
day; it will still be available for a new assignment or a later workday.

For a one-time recovery of observations made before the feature was enabled,
an admin can apply a study to an assigned task (including a completed task) and
choose **Record past time**. The entry captures observed minutes, an optional
observed end time, and a note. It is explicitly labeled
`manual_retroactive` in reporting and is never treated as a live timer lap.

The Admin Dashboard Configuration drawer includes **Task Time Studies →
Download CSV**. The report covers the previous 90 days by default and includes
study label, task, worker, work date, observed timestamps, minutes, capture
mode, note, and record timestamp.

## True Phase Pacing

True pacing lets an admin shift the start date for a phase within a cycle
without changing source schedule rows, task data, or actual work history.

This handles cases where management intentionally delays a phase start because
available labor is being used to recover debt elsewhere. Without this overlay,
the phase can appear behind pace even when it has not actually been released to
start its current-cycle work.

The overlay table is:

```sql
hb.phase_cycle_pace_overrides
```

Important rules:

- Overrides are keyed by cycle number and normalized phase label.
- `true_start_date` must be a workday inside the selected cycle.
- Saving an override changes only the dashboard pacing view.
- It does not rewrite `hb.production_schedule`, `hb.rev1_task_instances`,
  Asana, Airtable, worker actuals, or historical debt.
- Resetting an override removes that phase/cycle overlay and returns the phase
  to the cycle default start date.

Dashboard behavior:

- The phase status can show `Queued` before the true start date.
- The phase card displays a shift chip such as `Shifted +2d`.
- The sparkline timeline shows the shifted start marker and pre-start window.
- Pace deltas are calculated against the phase-specific true workday progress,
  not the global cycle progress, when an override is active.

## Project Creator

The Project Creator is preview-first. It reads Hawley/Postgres data, builds the
proposed Asana project shape, and only writes when explicitly enabled.

VIN projects include only VIN production phases (A1/A2 and B-H) for the
selected VIN. CNC, FAB, and Frame support rows belong to the separate
Fabrication project for their selected cycle. Project creation instantiates the
configured Asana template, reuses matching sections already supplied by that
template, and creates only missing sections. Formula and other read-only Asana
custom fields are never written directly.

As soon as template instantiation returns an Asana project GID, Hawley records
that GID on the creation run before adding tasks. This preserves partial-project
evidence if a later Asana request fails and prevents an unsafe duplicate retry.

If Asana returns a 5xx response while creating the initial project shell, the
result is ambiguous: the project may have been created even though Asana did not
return its GID. Hawley marks each create request in the project notes with its
creation-run ID, then checks that marker for a short, bounded period before
returning an error. It never sends a second project-create request after that
ambiguous response, so an Asana timeout cannot create duplicate projects.
The initial create request has a shorter internal timeout than the DigitalOcean
App Platform request limit, which leaves Hawley enough time to perform that
check and return a readable application error instead of a gateway 504 page.
If the initial project shell was confirmed but a later Asana step failed,
selecting the same scope again resumes that failed run against its recorded
Asana project GID. Hawley does not create a second project shell for a resumed
run.

Project creation is queued after Hawley validates the preview. This keeps the
browser request short even when a project contains hundreds of tasks. Hawley
saves each Asana task GID as it is created; a resumed run skips those linked
tasks and creates only the remaining work. Root task chains are created with a
small bounded concurrency to reduce elapsed time without flooding Asana.

Safety gate:

```text
HAWLEY_ADMIN_PROJECT_CREATE_ENABLED=false
```

Set it to `true` only for an approved test/create window.

Shared sources:

- `hb.production_schedule` remains the production schedule source.
- `hb.task_templates` supplies task names, estimates, phases, workers, SOP
  links, model/frame filters, support phase, support offset, and parent/child
  task shape.
- `hb.vins` and `hb.models` provide VIN model/frame context.
- `hb.rev1_task_instances` is checked to avoid creating against already-linked
  legacy or Asana task instances.

### VIN Projects

VIN projects are selected by VIN.

The creator scans the production schedule for that VIN across its planned
phase/cycle rows, matches task templates by phase/model/frame, and previews the
tasks that belong in the VIN project.

Default name:

```text
VIN <number>
```

Target portfolio:

```text
HAWLEY_ASANA_VIN_PORTFOLIO_GID
```

### Fabrication Projects

Fabrication projects are selected by cycle.

The creator uses the production schedule to find fabrication support rows for
the selected cycle. It enforces that each selected row has that same cycle
number before previewing or creating a task, so stale client state cannot place
work into an adjacent Fabrication project. Current support buckets are:

- `FAB-A`
- `FAB-B`
- `FRAME-A`
- `FRAME-B`
- `CNC-A`
- `CNC-B`

Task templates can use supported phase and offset logic to anchor fabrication
support work to the VIN that is in a given phase for that cycle.

Default name:

```text
C<cycle> - Fabrication
```

Target portfolio:

```text
HAWLEY_ASANA_FABRICATION_PORTFOLIO_GID
```

## Asana Create Path

When the write gate is enabled, the create path:

1. Requires an admin user.
2. Requires `ASANA_PAT`.
3. Instantiates the configured Asana template project from
   `HAWLEY_ASANA_PROJECT_TEMPLATE_GID`.
4. Adds the new project to the VIN or Fabrication portfolio.
5. Creates Asana sections from the preview phase/section labels.
6. Creates root tasks and subtasks from the Postgres preview.
7. Writes pending native rows into `hb.rev1_task_instances` with
   `source_system = 'hawley_project_creator'`.
8. Records the run in `hb.project_creation_runs`.
9. Updates Hawley rows with the new Asana project/task GIDs after success.

The create path refuses to create a project when the selected scope already has
Asana-linked or legacy task instances. Use clean future test scopes for initial
validation.

## Environment Variables

```text
HAWLEY_ADMIN_PROJECT_CREATE_ENABLED=false
HAWLEY_AIRTABLE_TASKS_TABLE=Tasks
HAWLEY_AIRTABLE_PRODUCTION_TABLE=Production
HAWLEY_AIRTABLE_VINS_TABLE=VINs
HAWLEY_AIRTABLE_MODELS_TABLE=Models
HAWLEY_AIRTABLE_CNC_PARTS_MASTER_TABLE=CNC Parts Master
HAWLEY_AIRTABLE_CNC_SHEETS_TABLE=CNC Sheets
HAWLEY_ASANA_PROJECT_TEMPLATE_GID=1211664083967075
HAWLEY_ASANA_FABRICATION_PORTFOLIO_GID=1212620750946278
HAWLEY_ASANA_VIN_PORTFOLIO_GID=1212620750946276
HAWLEY_ADMIN_PLH_BASELINE_CYCLE=C5
HAWLEY_ADMIN_PLH_PHASES=
```

`HAWLEY_ADMIN_PLH_PHASES` can be left blank to use the default dashboard phase
filtering. Use it only when a deployment needs an explicit comma-separated phase
allowlist.

## Routine Admin Refresh

After changing Airtable planning tables such as `Tasks`, `Production`, `VINs`,
or `Models`, refresh Hawley before using the Project Creator:

```powershell
npm run pg:refresh-hawley-read-model
```

For app/schema changes:

```powershell
npm run pg:migrate
npm run pg:refresh-hawley-read-model
```

For source health checks without writes:

```powershell
npm run pg:source-health
```
