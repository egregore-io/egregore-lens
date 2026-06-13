---
status: ready
importance: high
category: extensions
repo: egregore-lens
depends_on: [01-nerve-center, 02-action-board-tickets]
---

# Phase 3 — `lens.projects` Extension: Widget Dashboards + Rail Morph

The first UI consumer of the rich project backend: a bundled extension whose
home and project-detail pages are widget dashboards (movable / resizable /
persisted), with the left rail morphing to project scope.

**Shape reference**: prototype home (no hash) and `#detail`.

## Goals

- Register `lens.projects` in `src/ui/extensions/bundled.ts` (status
  installed), contributing a main-region page surface. Existing core
  ProjectsRail keeps working; this phase does not replace it.
- **Widget host**: renders an ordered list of `{widgetId, span: half|full,
  height?}`; drag-to-reorder via a grip, span toggle, height resize; layout
  persisted per scope (`home` / `project:<id>`) in the nerve center
  (`docs/../ui/dashboard.json` via phase-1 IPC — project state agents can
  read), home layout in extension storage.
- **Widget registry**: widgets declare `id, title, defaultSpan, minHeight,
  render(scope)`. Extensions can contribute widgets (the Action items widget
  is contributed by `lens.action-board` and renders its disabled-fallback when
  that extension is off).
- **Widgets v1**: `actions` (ticket query via phase 2), `sessions`,
  `activity` (bus subscription filtered to scope), `fleet` (running agents
  from session runtime), `fleet-activity` (events/day bar chart; by-project on
  home, by-repo in a project).
- **Home page**: greeting + one-line digest, actions (grouped by project),
  projects tiles, fleet, activity, chart.
- **Project detail**: header (name, purpose/instructions edit, ⌨ Coding mode
  + New session buttons), repo strip from `project_resources`, then the
  widget grid. First consumer of `getProject`/`ProjectDetail`.
- **Rail morph**: inside a project the rail keeps global nav on top
  (Home/Extensions/Settings) then project chip, fleet (working agents,
  clickable — wiring lands in phase 6; emit a callback now), switch-project
  list.
- **Activity stream plumbing**: verify the bridge forwards bus events to the
  frontend (existing session event stream); add a scoped subscription helper
  `useBusActivity(scope)` with backfill from the session store ("Show more").

## Non-goals

- Wiki panel (phase 4). Chat overlay/concierge (phase 6). No new chart
  library — CSS bars are fine at this fidelity.

## Design notes

- One set of components, a `scope: "all" | projectId` prop — home and detail
  are the same host. Do not fork.
- Respect the layout law: the dashboard is a page surface in main; it never
  touches region slots directly.
- Project purpose/instructions edit uses `update_project` IPC (already
  exists).

## Tasks

- [x] Extension registration + page surface route (main region)
- [x] Widget host: render, grip drag-reorder, span toggle, height resize
- [x] Layout persistence: project scope → nerve center file via phase-1 IPC;
      home scope → extension storage
- [x] Widget registry + extension-contributed widget mechanism (Action items
      widget moves under `lens.action-board` contribution w/ disabled note)
- [x] `useBusActivity(scope)` subscription + backfill; activity widget
- [x] Fleet widget from session runtime store (profile, repo, live state)
- [x] Sessions widget (recent, jump-to-chat)
- [x] Fleet-activity chart widget (by-project / by-repo)
- [x] Home page assembly (greeting/digest line included)
- [x] Project detail assembly: header + repo strip + widget grid; consumes
      `getProject`
- [x] Rail morph (global nav retained; fleet section; switch-project)
- [ ] Gates green + screenshots: home, project detail, a drag-reordered
      layout surviving reload

## Acceptance

Home and project pages render live data. Rearranging widgets persists across
restart. Disabling `lens.action-board` swaps the actions widget for the
explanatory note. The repo strip shows real `project_resources`.

## Handoff

Initial Projects extension slice landed. `lens.projects` is now registered as
an installed bundled extension with a main-region `projects-dashboard` surface.
The surface renders a home dashboard from `listProjects` + `listActionItems`
and a project-detail dashboard from `getProject`, including header actions,
repo strip, scoped actions, sessions, fleet placeholders, activity readout, and
CSS bar chart scaffolding. `ExtensionsPage` copy now describes multiple bundled
extensions instead of Action Board as the only surface.

Widget layout controls are now wired through `dashboardLayout.ts`: grip
drag-reorder, up/down reorder, half/full span toggle, and height resize. Home
layout persists to `createExtensionStorage("projects-dashboard")`; project
layout persists through `project_dashboard_layout_read/write` to
`LENS_DATA_HOME/projects/<id>/ui/dashboard.json`, with `dashboard.updated` bus
facts and `projects_changed` emitted on write.

Evidence: `projects-dashboard/register.test.ts` verifies bundled registration,
main slot, and main chrome. `dashboardLayout.test.ts` covers normalization,
movement, span toggling, height clamping, and schema-tagged payloads.
`test_project_data_schema.py` covers `ui/` directory creation and dashboard
layout persistence. Latest focused checks passed:
`PYTHONPATH=src-tauri/src-python python3 -m py_compile src-tauri/src-python/lens/schemas.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_05.py src-tauri/src-python/lens/commands/session.py`,
`PYTHONPATH=src-tauri/src-python python3 -m unittest src-tauri/src-python/lens/tests/test_project_data_schema.py`,
`npm run test -- src/ui/extensions/projects-dashboard/register.test.ts src/ui/extensions/projects-dashboard/dashboardLayout.test.ts src/ui/extensions/action-board/actionBoardStore.test.ts`,
and `npm run build`. `npm run check:ui-architecture` passed architecture and
runtime-boundary checks but failed the style audit on an unrelated existing
`src/ui/workbench/AuxLaneSmokeHarness.tsx` Tailwind ratchet.

Widget registry follow-up landed: `ExtensionHost` now exposes
`dashboardWidgets`, registered extensions retain their contributed widgets, and
the Projects dashboard renders widgets from `listProjectDashboardWidgets()`
instead of hardcoded widget bodies. `lens.projects` owns the built-in Projects,
Sessions, Fleet, Fleet Activity, and Activity widgets; `lens.action-board` owns
the Actions widget plus the disabled fallback note used when the widget is
unavailable. `register.test.ts` covers ownership and registry enumeration.

Activity stream follow-up landed: `useBusActivity(scope)` backfills recent
persisted `SessionEvent` rows from project sessions (or recent home sessions)
through `runtime.sessions.listEvents`, subscribes to live
`runtime.events.onSessionEvent`, filters by project session ids /
`payload.project_id`, and powers the Activity widget with a "Show more" path.
`projectActivity.test.ts` covers row summarization, project filtering, persisted
backfill, and live merge/dedupe behavior. Latest focused checks passed:
`npm run test -- src/ui/extensions/projects-dashboard/projectActivity.test.ts src/ui/extensions/projects-dashboard/register.test.ts src/ui/extensions/projects-dashboard/dashboardLayout.test.ts`
and `npm run build`; `npm run check:ui-architecture` still passes
architecture/runtime checks and fails only the existing
`src/ui/workbench/AuxLaneSmokeHarness.tsx` style ratchet.

Fleet widget follow-up landed: `useProjectFleet` refreshes fleet sessions from
`runtime.sessions.list` on Home and `runtime.projects.get` in project scope,
subscribes to `sessions_changed`, listens for `lens:sessions-refresh`, and
overlays the active session runtime state through the extension host
`useExtensionSessionStore` facade so in-flight work shows as running even before
the next backend list refresh. The Fleet widget now renders running/idle counts
plus session rows with agent label, profile/provider label, repo/project
context, and live task status.
`projectFleet.test.ts` covers running-first ordering, active in-flight overlay,
project scoping, archive filtering, and repo/project labels. Latest focused
checks passed:
`npm run test -- src/ui/extensions/projects-dashboard/projectFleet.test.ts src/ui/extensions/projects-dashboard/projectActivity.test.ts src/ui/extensions/projects-dashboard/register.test.ts src/ui/extensions/projects-dashboard/dashboardLayout.test.ts`
and `npm run build`; latest `npm run check:ui-architecture` now passes UI
architecture, runtime-boundary, and style audit checks.

Sessions widget follow-up landed: project-detail sessions are sorted by latest
activity, archived sessions are omitted, untitled rows fall back to the session
id, and each row is now a real button that opens/focuses a main-region chat
surface before selecting the runtime session through the extension host
`useExtensionSessionStore` facade. `useOpenWorkbenchChat` exposes the layout
operation through `@/ui/extensions/host`, keeping widget code inside the
extension boundary while relying on the existing chat surface/session reducer
dedupe. `projectSessions.test.ts` covers recent-session ordering, archive
filtering, and title fallback. Latest focused checks passed:
`npm run test -- src/ui/extensions/projects-dashboard/projectSessions.test.ts src/ui/extensions/projects-dashboard/projectFleet.test.ts src/ui/extensions/projects-dashboard/projectActivity.test.ts src/ui/extensions/projects-dashboard/register.test.ts src/ui/extensions/projects-dashboard/dashboardLayout.test.ts`,
`npm run build`, and `npm run check:ui-architecture`.

Fleet-activity chart follow-up landed: `useFleetActivity` backfills recent
runtime `SessionEvent` rows from scope sessions, subscribes to live session
events, and feeds CSS bar buckets from `projectFleetActivity.ts`. Home buckets
last-day activity by project (falling back to unassigned session events);
project-detail buckets by linked repo resource when event payloads expose
`resource_id` / repo / cwd / path hints, otherwise into an unscoped project
bucket. `projectFleetActivity.test.ts` covers home project grouping, repo hint
matching, unscoped fallback, and the daily window. Latest focused checks passed:
`npm run test -- src/ui/extensions/projects-dashboard/projectFleetActivity.test.ts src/ui/extensions/projects-dashboard/projectSessions.test.ts src/ui/extensions/projects-dashboard/projectFleet.test.ts src/ui/extensions/projects-dashboard/projectActivity.test.ts src/ui/extensions/projects-dashboard/register.test.ts src/ui/extensions/projects-dashboard/dashboardLayout.test.ts`,
`npm run build`, and `npm run check:ui-architecture`.

Rail morph follow-up landed: the rail now detects an active main-region
`lens.projects/projects-dashboard` surface with `projectId`, builds a scoped rail
projection from real project/session metadata, and swaps the default session
sections for a project chip, project home link, working-agent Fleet rows,
project sessions, and a switch-project list. Fleet/session rows still use the
existing session open/rename/pin/project actions, and switching projects routes
through the bundled Projects dashboard surface rather than separate rail state.
`projectRailScope.test.ts` covers active dashboard detection plus non-archived,
running-first project fleet ordering. Latest focused checks passed:
`npm run test -- src/ui/features/projects/rail/projectRailScope.test.ts`,
`npm run build`, and `npm run check:ui-architecture`.

Still open: required screenshots for home, project detail, and drag-reordered
layout persistence. Screenshot attempt notes: `npm run dev -- --host
127.0.0.1 --port 1467` failed with the OS file-watcher `ENOSPC` limit; static
`vite preview` loaded the shell but backend IPC fell back to HTML/JSON parse
errors; a temporary mock Electron bridge served from `127.0.0.1:1468` did not
execute scripts in the in-app browser; Playwright fallback could not start
because `/opt/google/chrome/chrome` is missing. Code gates remain green, but the
visual capture gate is intentionally unchecked.

Prototype-alignment pass (June 12, follow-up review): the dashboard was
re-shaped against `docs/prototypes/projects-dashboard.html` after a review
found it diverging. Changes: Activity widget dropped its debug readout and now
renders prototype-shaped rows (colored ◆ glyph by event tone, mono event-kind
label, right-aligned age) with a small "Show more" link; Actions widget groups
home-scope rows under colored project headers with checkbox + stage-chip
("executing" green / "waiting on you" amber via `metadata.waiting_on` /
"staged" / "backlog") + agent + age columns; Fleet rows use pulsing status
dots, a repo `where` chip, and a flush-right status tail; Fleet Activity is a
vertical bar chart (count above, label below, per-project color); Projects
tiles use colored ▣ glyphs; widget headers are grip + title + span toggle only
(arrows + height slider removed; height is native CSS `resize: vertical`,
persisted on pointer-up, dragged widgets fade via `data-dragging`); repo strip
chips show role + trusted/read-only badge; the project hero uses the colored
project dot instead of an icon box; a nerve-center strip (path + "Open
folder") landed, backed by a new `open_project_workspace` IPC
(`part_05.py`, `commands/session.py`, `schemas.py`, runtime contract,
`extensionRuntime`/host exports; test in `test_project_data_schema.py`).
`project-wiki` and `project-coding` surfaces are now `listed: false`
(`ExtensionSurfaceContribution.listed`) so the rail launcher shows one
Projects entry instead of three peer apps; they remain programmatically
openable companions.

Deliberately deferred: greeting first-name + "Customize" button (no
user-name source exists in Lens settings yet — needs a product decision) and
moving the Concierge hero button to an ambient floating affordance.
