---
status: ready
importance: high
category: workbench
repo: egregore-lens
depends_on: [03-projects-dashboard]
---

# Phase 6 — Floating Chat, Fleet Multiplex, Concierge

One floating chat-window primitive, three uses: fleet-agent overlay chats,
the project concierge, and future popouts. Click a working agent in the rail →
its session chat floats over the dashboard; promote it into a main split when
the glance becomes a conversation.

**Shape reference**: prototype `#mux` (overlay) + concierge in `#detail` /
`#coding`.

## Goals

- **FloatingChatWindow primitive**: one component — header (status dot,
  title, profile/repo chips), body (existing chat transcript renderer bound to
  a session), composer, minimize-to-pill, drag positioning, close. The
  concierge and fleet overlays are instances; no per-use forks.
- **Fleet → overlay**: rail fleet entries (phase 3 callback) open the overlay
  bound to that agent's session. Clicking another fleet agent swaps the
  binding (one overlay v1). The overlay is read/write — composer sends into
  that session (multiplexed chat; the runtime already streams sessions
  concurrently).
- **⫝ Promote**: button converts the overlay into a real main-region split via
  `openSurface({kind:"chat"})` with the session bound, then closes the
  overlay. Respect the layout law throughout.
- **Floating layer scope**: overlays live above project views (dashboard,
  wiki, coding mode) and persist across them; leaving the project (Home)
  closes/minimizes them.
- **Concierge**: a `concierge` agent profile scoped to the project —
  scaffold gets (a) file_manager rooted at the nerve center read-only,
  (b) a status tool returning fleet/session/ticket digest (from the same
  stores the widgets use), (c) instructions to answer "where are we / what
  needs me" tersely and to reference docs as `[[wikilinks]]`.
  Lens renders concierge `[[wikilinks]]` as links that open the wiki panel
  (reuse phase 4 resolver inside the chat renderer for concierge sessions).
- Concierge window opens from a header affordance in project scope; its
  digest also powers the dashboard greeting line (one code path).

## Non-goals

- Multiple simultaneous overlays / tiling of floating windows (v2). Squad
  routing. Voice of the concierge beyond the digest + nerve-center reads.

## Design notes

- The session binding must reuse the existing chat surface state machinery —
  the floating window is a *presentation* of a chat surface, not a new chat
  implementation. If the transcript renderer assumes main-region mount,
  fix the assumption, don't fork the renderer.
- Concierge session lifecycle: created lazily per project on first open;
  reused thereafter; appears in the fleet list tagged `concierge` (excluded
  from "working" counts).

## Tasks

- [x] FloatingChatWindow component (header/body/composer/minimize/drag/close)
      presenting an existing chat surface binding
- [x] Fleet rail click → overlay open/swap; composer sends; streaming renders
- [x] ⫝ promote → main split via openSurface; overlay closes; session
      binding preserved (visual no-rehydrate check pending screenshot gate)
- [x] Floating layer scoping: persists across project views, hidden on Home
- [x] Concierge profile + scaffold (nerve-center read, status digest tool,
      wikilink instruction) registered backend-side
- [x] Concierge window affordance + lazy session creation/reuse
- [x] Wikilink rendering inside concierge chat → wiki panel navigation
- [x] Greeting digest line sourced from the same status tool
- [ ] Gates green + screenshots: overlay over dashboard, swap between two
      agents, promoted split, concierge answering with a working wikilink

## Acceptance

From the project rail: click a streaming agent → floating chat shows its live
transcript → send a message into it → promote to a main split seamlessly.
Concierge answers "where are we?" with a digest whose `[[plan]]` link opens
the wiki to that plan. Both windows are the same component.

## Handoff

Implemented the fleet overlay and concierge slices.

- Added `FloatingChatWindow` with header/status, transcript, existing composer,
  minimize, drag, close, and promote actions.
- Added `fleetChatEvents` so the rail can request an overlay without owning
  shell state.
- Project-scoped Fleet rows now open/swap the overlay instead of replacing the
  dashboard; project-session rows still open normal chat.
- `WorkbenchShell` owns the floating target, closes it when leaving the active
  project scope, and promotes via `layout.openSurface({ kind: "chat",
  placement: "split", sessionId })`.
- `ChatSurface` now honors a focused chat surface's `pane.sessionId`, which
  makes promoted/pinned chat surfaces select the intended runtime session.
- Added `project_status_digest` and `ensure_project_concierge_session` bridge
  commands, schemas, runtime contract entries, and direct-agent tool
  registration.
- Concierge sessions are lazily created per project, linked to the project,
  tagged as concierge terminal chats, reused on subsequent opens, and carry a
  session-owned profile snapshot rooted at the project nerve center with
  `file_manager`.
- The Projects dashboard header opens the concierge overlay and uses the same
  status digest for its greeting line.
- Concierge sessions are included in the fleet as `concierge` and excluded from
  running/idle worker counts.
- Concierge assistant markdown rewrites `[[wikilinks]]` to Project Wiki
  navigation links in both floating and promoted chat surfaces.

Validation:

- `PYTHONPATH=src-tauri/src-python python3 -m py_compile src-tauri/src-python/lens/direct_agent.py src-tauri/src-python/lens/schemas.py src-tauri/src-python/lens/commands/session.py src-tauri/src-python/lens/bridge_parts/sessions.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_02.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_05.py`
- `PYTHONPATH=src-tauri/src-python python3 -m unittest src-tauri/src-python/lens/tests/test_project_data_schema.py`
- `npm run build`
- `npm run check:ui-architecture`
- `npm run test -- src/ui/extensions/projects-dashboard/projectFleet.test.ts src/ui/extensions/project-wiki/projectWikiModel.test.ts`
- `npm run test -- src/ui/extensions/projects-dashboard/register.test.ts`

Visual gate remains open: local Playwright/Chromium is blocked because Chrome
is missing at `/opt/google/chrome/chrome`; a prior attempt suggested
`npx playwright install chrome`.

Remaining Phase 6 work: screenshots for overlay/dashboard swap, promoted split,
and concierge wikilink navigation once a browser is available.
