---
status: ready
importance: critical
category: extensions
repo: egregore-lens
depends_on: []
---

# Phase 2 — Action Board Becomes the Ticketing System

Upgrade the Action Board's data model to a real ticket system (multica-grade),
move persistence from localStorage to SQLite, and fix the two known defects
(dead-slot detail drawer, stale Extensions page card).

## Context

Action Board (`src/ui/extensions/action-board/`) is the only bundled extension.
Current model: `ActionView = list|kanban|calendar`, stage-like statuses,
localStorage via `createExtensionStorage("action-board")`. Reference model:
`~/Projects/Research/multica/packages/core/types/issue.ts`.

## Goals

- **Ticket schema** (TS + python mirror + SQLite):
  - `status`: `backlog | todo | in_progress | in_review | done | blocked | cancelled`
  - `priority`: `urgent | high | medium | low | none`
  - `assignee`: `{ type: "user" | "profile" | "squad", id }` (squad accepted
    by the schema now, routing semantics arrive with overseer work later)
  - `acceptance_criteria: string` — the agent's definition of done
  - `origin`: `{ type: "user" | "agent" | "plan" | "comment" | "autopilot", id }`
  - `parent_id` (sub-tickets), `project_id`, `repo`
  - `metadata`: flat KV, primitive values only, enforced (`waiting_on`,
    `pr_number`, pipeline state — written by agents via tools)
- **Persistence**: `action_items` table in `cache/ui-cache.sqlite3`; IPC
  `action_items_list/create/update/delete`; one-time localStorage migration on
  first load (keep the old key as `.bak`).
- **Lifecycle on the bus**: emit `ticket.created / claimed / status_changed /
  blocked / completed` (recorded lane). The dashboards' activity stream and
  "My Actions" widget read these.
- **Blocked semantics, egregore-fashion**: when an agent sets `blocked` it MAY
  record `metadata.waiting_on`, but the actual unblocking is direct —
  `session.notify(...)` (`appspace/sessions.py:347`) to the agent/user that
  can unblock, delivered episodic-real-time at the next safe boundary. The
  board displays `waiting_on`; nothing polls it.
- **Fix: detail drawer dead slot** — `action_board_detail` activates toward
  `windows.slots.right`, which nothing renders. Route it through
  `CONTRIBUTION_SURFACE_ROUTES` (`src/ui/workbench/routing/paneActivation.ts`)
  to `openSurface` with right affinity, same as explorer/notes.
- **Fix: stale plan card** — `src/ui/features/app-pages/ExtensionsPage.tsx`
  hardcodes "Action item model and store — next" although shipped. Remove the
  hardcoded card; render from the registry.
- Kanban columns become the status set (cancelled hidden by default);
  list view gains priority + assignee columns.

## Non-goals

- No Projects view inside Action Board (the dashboard, phase 3, covers it).
- No TickTick/Linear sync changes. No autopilot scheduler yet (schema's
  `origin.type:"autopilot"` is forward-compat only).

## Design notes

- Statuses are agent-loop states: `in_review` is where draft-comment review
  (phase 5) lands; `blocked` pairs with notify. Don't invent extra states.
- Agent writes (status changes, metadata) come through a small tool surface on
  the bridge; reuse the existing extension assistant path
  (`actionBoardAssistant.ts`) where possible.
- Migration: map old stages — `staged→todo`, `executing→in_progress`,
  `backlog→backlog`, `done→done`.

## Tasks

- [x] New ticket types in `actionBoardModel.ts` (+ python schema mirror)
- [x] SQLite table + IPC commands + contract types (`tauriDomains.ts`,
      `LensRuntimeContract`, testRuntime/mock ports)
- [x] localStorage → SQLite migration with `.bak` retention + test
- [x] Store swap in `actionBoardStore.ts` (async load, optimistic update)
- [x] Status-set kanban columns; list view priority/assignee columns;
      calendar unaffected check
- [x] Bus lifecycle events emitted from the IPC layer
- [x] `blocked` flow: setting blocked with `waiting_on` triggers
      `session.notify` to the waiting-on target when it maps to a live
      session/profile
- [ ] Add `action_board_detail` to `CONTRIBUTION_SURFACE_ROUTES`; verify the
      drawer opens from list + kanban (screenshot)
- [x] Replace hardcoded ExtensionsPage plan card with registry-driven content
- [ ] Gates green: typecheck, ratchet, build, python tests; screenshot of
      kanban with new columns and the working detail drawer

## Acceptance

Tickets survive app restart (SQLite). An agent moving a ticket to `blocked`
with `waiting_on: "reviewer"` causes the reviewer session to receive a
`<notification>` envelope. Detail drawer opens in the right region. Extensions
page shows no stale copy.

## Handoff

Backend/product-state slice landed: `action_items` now lives in
`cache/ui-cache.sqlite3` with indexed ticket fields plus the full item JSON;
IPC commands `action_items_list/create/update/delete` are registered and typed
through `tauriDomains.ts`, `LensRuntimeContract`, and `testRuntime`. The
Action Board store now loads from SQLite, keeps an optimistic local cache, and
migrates legacy `items:v1` localStorage into SQLite while preserving
`items:v1.bak`; `actionBoardStore.test.ts` covers first-run migration and the
already-migrated guard.

The ticket model now uses the planned statuses
`backlog/todo/in_progress/in_review/done/blocked/cancelled`, priority
`urgent/high/medium/low/none`, structured assignee, origin,
`acceptance_criteria`, `parent_id`, `egregoreProjectId`, `repo`, and flat
primitive metadata. IPC emits recorded ticket lifecycle facts for create,
claim/status-change/block/complete. Blocked tickets with
`metadata.waiting_on` now best-effort notify a matching live session id or live
runtime profile id through Egregore `session.notify(...)`, with focused tests
covering both target styles. Action Board rows and Kanban cards show priority,
assignee, and waiting-on cues, and the detail drawer exposes an editable
`Waiting on` field. The stale Extensions page plan card is removed. The
`action_board_detail` activation is routed through the tiled surface layer as a
dynamic page surface; it still needs a full app screenshot verification.

Route follow-up: `action_board_detail` is now in the tiled surface routing map
with regression coverage in `src/ui/workbench/routing/paneActivation.test.ts`.
A Vite preview smoke pass confirmed the Action surface opens in the right
region without the missing-surface error, and `actionBoardStore.test.ts` now
covers `revealActionBoardDetail()` requesting `action_board_detail` in the
right slot. Kanban cards now open detail on card click/keyboard activation,
matching list rows; the small open icon still works. Backend-backed item
hydration was not reliable in static Vite mode, so list + Kanban screenshots
still need a real app visual pass before the route/screenshot task is checked.

Open items: frontend migration needs a dedicated localStorage migration test;
final screenshot gate remains. Latest focused checks passed:
`npm run test -- src/ui/workbench/routing/paneActivation.test.ts src/ui/extensions/action-board/actionBoardStore.test.ts`,
`npm run build`, and targeted Lens Python tests for action items plus project
data schema. `npm run check:ui-architecture` passes architecture/runtime checks
but still fails the style audit on the existing
`src/ui/workbench/AuxLaneSmokeHarness.tsx` Tailwind ratchet item.
