---
status: ready
importance: critical
category: workbench
owner: earl
---

# Projects Suite — Master Plan

Lens becomes the workbench for an agent **fleet**: projects are efforts spanning
multiple repos, coordinated through a per-project **nerve center** (`.internal`
workspace) that agents write and the user reads through native dashboards,
wikis, and tickets.

**Reference prototype** (all target shapes, screenshot-verified):
`docs/prototypes/projects-dashboard.html` — open in a browser; states via hash:
no hash = home, `#detail` = project dashboard, `#doc` = plan with draft
comments, `#coding` = coding mode, `#mux` = fleet chat overlay.

**Design memory**: `~/.claude/projects/-home-earldennison-Projects-egregore-lens/memory/project_projects_extension_design.md`

## Phases

| # | Doc | What ships | Depends on |
|---|-----|-----------|------------|
| 1 | [01-nerve-center.md](01-nerve-center.md) | Per-project workspace folders, plans indexer, doc IPC, bus events | — |
| 2 | [02-action-board-tickets.md](02-action-board-tickets.md) | Ticket schema (multica-grade), SQLite persistence, dead-slot fix | — (parallel with 1) |
| 3 | [03-projects-dashboard.md](03-projects-dashboard.md) | `lens.projects` extension, widget host, home + detail dashboards, rail morph | 1, 2 |
| 4 | [04-wiki-panel.md](04-wiki-panel.md) | Right-panel wiki (Plans/Docs/Reports tabs), native doc rendering | 1 |
| 5 | [05-draft-comments.md](05-draft-comments.md) | Inline comments on draft plans, routed via `session.notify` | 1, 4 |
| 6 | [06-fleet-chat-concierge.md](06-fleet-chat-concierge.md) | Floating chat primitive, fleet overlay, concierge profile | 3 |
| 7 | [07-coding-mode.md](07-coding-mode.md) | VS Code-ish editing view: CM6 editable, tree, terminal, Changes | 2, 5 |

Order: 1 and 2 can run in parallel. 3 and 4 can run in parallel after their
deps. 5 → 6 → 7 sequential is safest, but 6 only needs 3.

## Conventions for the executing agent

- **Check off tasks in the phase doc itself**: flip `- [ ]` to `- [x]` as you
  complete each one. The task list is the contract; do not consider a phase
  done with unchecked boxes.
- **Gates before declaring done** (frontend): `npm run typecheck`,
  `npm run ratchet`, `npm run build`. Python: run the lens test suite
  (`src-tauri/src-python`). All green or the phase is not done.
- **Visual work requires visual verification**: screenshot the running app or
  use the WebKit Inspector at `127.0.0.1:9229`. Never sign off UI from CSS
  alone.
- Edit files with proper edit tooling, never shell/python heredocs.
- Conventional-commit messages. Never add Co-Authored-By or any Claude
  attribution.
- Each phase doc has a **Handoff** section — fill in anything the next phase
  needs to know that emerged during implementation (decisions, gotchas,
  renamed symbols).
- When blocked on a product decision, stop and ask; do not guess silently.

## Architecture spine (read once, applies to all phases)

- **Nerve center**: `LENS_DATA_HOME/projects/<id>/` already exists
  (`_ensure_project_internal_workspace`,
  `src-tauri/src-python/lens/bridge_parts/sessions_parts/part_01.py:890`)
  with `artifacts/ notes/ inbox/`. Phase 1 extends it. The user never browses
  it as files (only "Open folder"); all UI renders its *content*.
- **Backend project model is already rich** — `Project`, `ProjectDetail`,
  `project_resources`, `runtime_links`, `work_links`
  (`src/runtime/implementations/tauriDomains.ts:107-203` + python mirrors).
  **No UI consumes `getProject` yet.** The dashboards are its first consumer.
- **Event bus**: `~/Projects/egregore-v2/egregore/core/bus.py` —
  `emit(lane, obj)`, lanes ephemeral/consumed/recorded; every emit notifies
  live subscribers. Activity streams subscribe and filter; typed facts via
  `@event` give kinds like `tool.task_completed`.
- **Agent-to-agent communication is episodic-real-time**:
  `session.notify(message, source=, level=, agent_id=, priority=)`
  (`~/Projects/egregore-v2/egregore/core/appspace/sessions.py:347`) is the ONE
  notification verb — composes the `<notification>` envelope (Lens already
  custom-renders these, commit 6dd8d66) and delivers at the lane's next safe
  boundary. `broadcast_notify` rings every live session. Comments, blockers,
  and handoffs ride this; `waiting_on` ticket metadata is a *record for the
  board*, never a polling mechanism.
- **Tiling/layout law**: the tiled layout store is the single source of truth;
  layoutMax booleans mirror it; all pane activation for surface-backed
  contributions goes through `CONTRIBUTION_SURFACE_ROUTES` →
  `tiledLayout.openSurface` (`src/ui/workbench/routing/paneActivation.ts`).
  Never touch the dead `windows.slots.*` paths.
- **External references** (interaction models to port, not dependencies):
  crit comment schema `~/Projects/Research/crit/session.go:106`; multica
  ticket model `~/Projects/Research/multica/packages/core/types/issue.ts`;
  impeccable critiques `.impeccable/critique/` (report-shaped).
