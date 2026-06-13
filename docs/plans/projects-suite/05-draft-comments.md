---
status: ready
importance: high
category: collaboration
repo: egregore-lens
depends_on: [01-nerve-center, 04-wiki-panel]
---

# Phase 5 — Draft-Mode Inline Comments

crit's review loop, executed egregore-fashion: select text in a draft plan,
comment, and the owning agent receives it as a `<notification>` envelope in
episodic real time. No server, no polling — the nerve center stores threads,
`session.notify` delivers them.

**Shape reference**: prototype `#doc`. **Schema reference**:
`~/Projects/Research/crit/session.go:106` (Comment / Reply / drift model).

## Goals

- **Comment schema** (port from crit, trimmed): `id, quote, quote_offset,
  anchor, body, author{type:user|agent, id}, created_at, updated_at, round,
  resolved, resolved_round, drifted, drifted_on_round, replies[]` (replies:
  `id, author, body, round, created_at`).
- **Storage**: `plans/.comments/<slug>.json` in the nerve center, read/write
  via IPC (`plan_comments_get/add/reply/resolve`). Same mechanism reserved for
  docs/reports later — keyed by kind+slug.
- **Draft gating**: commenting enabled only when frontmatter `status: draft`.
  Promoting draft → active requires zero open comments (UI blocks with a
  count; agent-side the indexer refuses and notifies why).
- **Authoring UI** (wiki doc view): text selection → floating "Comment"
  affordance → composer; highlighted quote spans with numbered pins; threads
  inline under the anchored block with Reply / Resolve; round badge in doc
  meta ("round 2 · 2 open"); resolved threads dimmed.
- **Routing**: comment create/reply →
  `session.notify(message, source="plan_comments", level="info")` on the
  owner's live session (owner = frontmatter `owner` profile → its session on
  this project). Delivery is episodic-real-time at the next safe boundary.
  No live session → persist a pending notification the session store flushes
  on next session start. Agents reply through a small bridge tool
  (`plan_comment_reply`), which notifies the user side via the existing
  notification render.
- **Rounds**: a round increments when the owner agent finishes a revision
  turn that touched the doc (bridge stamps it). New comments carry the current
  round; `resolved_round` records closure.
- **Re-anchoring**: on doc change, re-locate each open comment by exact quote
  match (then normalized-whitespace match) near `quote_offset`; misses get
  `drifted: true`, `drifted_on_round`, and render in a "drifted" tray at the
  doc footer instead of inline.
- Plan rows (wiki index) and ticket detail show open-comment counts; a
  comment can spawn a ticket (`origin: {type:"comment", id}`).

## Non-goals

- DOM-anchored live pins on the running app (future `browser` surface /
  impeccable-live territory). Comment threads on code diffs (phase 7 reuses
  this pipe; don't pre-build).

## Tasks

- [x] Comment schema TS + python mirror; storage IPC (get/add/reply/resolve)
      + unit tests incl. malformed-file tolerance
- [x] Re-anchor pass on doc write + drift marking + tests (quote moved,
      quote edited, quote deleted)
- [x] Round stamping on owner revision turns (bridge) + tests
- [x] Wiki doc view: selection → composer; pins + highlights; inline threads;
      Reply/Resolve; drifted tray; round/open-count meta chips
- [x] Draft gating: enable layer only on `status: draft`; promote blocked
      while open comments exist (UI + indexer + notify reason)
- [x] Routing: notify owner session on create/reply; pending queue when no
      live session; agent reply tool registered + envelope rendered for user
- [x] Comment counts on plan index rows; "Reply to N comments" auto-ticket
      (origin: comment) appears in My Actions when comments await the user
- [ ] Gates green + screenshots: thread lifecycle (create → agent reply →
      resolve), drifted tray, blocked promote

## Acceptance

Full loop demonstrable: user comments on a draft plan → owning agent's session
receives the envelope within its next boundary → agent replies via tool → user
sees the reply threaded → resolve closes it → promote succeeds only after all
threads close. Rewriting the quoted paragraph drifts the comment instead of
mis-anchoring it.

## Handoff

Comment storage substrate landed. Python schemas now mirror the trimmed crit
shape (`ProjectPlanComment*`), and the sessions/project-doc shard exposes
`plan_comments_get`, `plan_comments_add`, `plan_comments_reply`, and
`plan_comments_resolve`. Comments are stored at
`<project nerve center>/<kind>/.comments/<slug>.json` with schema
`lens.project_doc_comments.v1`, current round, and open-count projection.
Malformed files are tolerated on read as an empty thread set and overwritten on
the next mutation.

TypeScript runtime types and methods were added as
`getProjectPlanComments`, `addProjectPlanComment`, `replyProjectPlanComment`,
and `resolveProjectPlanComment`; `LensRuntimeContract.projects` exposes them as
`getComments/addComment/replyComment/resolveComment`, and the extension host
facade re-exports them for Project Wiki UI work. This slice emits recorded bus
facts for create/reply/resolve/reopen and `projects_changed`. Later follow-ups
in this phase added re-anchoring, draft gating, Project Wiki UI, owner
notifications, pending queues, and the agent-side `plan_comment_reply` tool.

Validation passed:
`PYTHONPATH=src-tauri/src-python python3 -m py_compile src-tauri/src-python/lens/schemas.py src-tauri/src-python/lens/bridge.py src-tauri/src-python/lens/commands/session.py src-tauri/src-python/lens/bridge_parts/sessions.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_05.py`,
`PYTHONPATH=src-tauri/src-python python3 -m unittest src-tauri/src-python/lens/tests/test_project_data_schema.py`,
`npm run build`, and `npm run check:ui-architecture`.

Screenshot gate remains blocked by the local browser environment. A fresh
attempt on June 12, 2026 started Vite successfully with polling at
`http://127.0.0.1:1471/`, but Playwright could not launch because Chromium was
missing at `/opt/google/chrome/chrome` and requested `npx playwright install
chrome`. The dev server was stopped after the failed browser launch. Keep the
final Gates/screenshots task unchecked until a browser-capable environment is
available.

Re-anchor follow-up landed: `project_doc_write` now re-anchors open comments for
the written `kind/slug` by exact quote match near the previous offset, then by
normalized-whitespace match across the full document. Found comments update
`quote_offset` and clear drift; missing quotes are marked `drifted` with
`drifted_on_round`. Tests cover exact moved quotes, normalized-whitespace
matches, edited quotes, and deleted quotes. Latest checks passed:
`PYTHONPATH=src-tauri/src-python python3 -m py_compile src-tauri/src-python/lens/schemas.py src-tauri/src-python/lens/bridge.py src-tauri/src-python/lens/commands/session.py src-tauri/src-python/lens/bridge_parts/sessions.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_05.py`
and
`PYTHONPATH=src-tauri/src-python python3 -m unittest src-tauri/src-python/lens/tests/test_project_data_schema.py`.

Comment-count/action follow-up landed: plan document summaries now project
`metadata.open_comments` from the stored comment payload, and Project Wiki row
badges prefer that indexed value over local storage. When a viewed plan has open
comments, the Project Wiki surface creates or updates a deterministic Action
Board item (`origin: {type: "comment"}`) titled `Reply to N plan comments`;
when the count reaches zero, the same ticket is marked done. Latest checks
passed:
`PYTHONPATH=src-tauri/src-python python3 -m py_compile src-tauri/src-python/lens/schemas.py src-tauri/src-python/lens/bridge.py src-tauri/src-python/lens/commands/session.py src-tauri/src-python/lens/bridge_parts/sessions.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_02.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_05.py`,
`PYTHONPATH=src-tauri/src-python python3 -m unittest src-tauri/src-python/lens/tests/test_project_data_schema.py`,
`npm run test -- src/ui/extensions/project-wiki/projectWikiModel.test.ts`,
`npm run build`, and `npm run check:ui-architecture`.

Wiki doc-view follow-up landed: Project Wiki plan docs now load real
`plan_comments_get` data, show round/open/resolved/drifted meta chips, capture
selected markdown text into a comment composer, and create/reply/resolve threads
through the comment IPC methods. Open comment quotes are projected as side-rail
pins with best-effort CSS Highlight API highlights in the rendered markdown;
drifted unresolved comments move into a drift tray. The surface also mirrors
open counts into the existing Project Wiki count storage for rows touched in
the current session. Latest checks passed:
`npm run test -- src/ui/extensions/project-wiki/projectWikiModel.test.ts`,
`npm run build`, and `npm run check:ui-architecture`.

Draft-gating follow-up landed: Project Wiki keeps the comment rail visible for
existing plan threads, but selection, new comments, and replies are enabled
only while `status: draft`; resolve remains available so a user can clear a
blocked plan. `project_doc_write` now rejects draft-to-active status changes
when open comments remain, before overwriting the file, and the file-manager
indexer refuses to publish an already-written non-draft plan with open comments
while emitting a `plan.promote_blocked` recorded bus fact carrying the reason
and open count. Latest checks passed:
`PYTHONPATH=src-tauri/src-python python3 -m py_compile src-tauri/src-python/lens/schemas.py src-tauri/src-python/lens/bridge.py src-tauri/src-python/lens/commands/session.py src-tauri/src-python/lens/bridge_parts/sessions.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_05.py`,
`PYTHONPATH=src-tauri/src-python python3 -m unittest src-tauri/src-python/lens/tests/test_project_data_schema.py`,
`npm run test -- src/ui/extensions/project-wiki/projectWikiModel.test.ts`,
`npm run build`, and `npm run check:ui-architecture`.

Routing substrate landed: comment create/reply now resolves the plan
frontmatter `owner` against live project sessions by `profile_id` or
`session_id` and calls `session.notify(message, source="plan_comments",
level="info", priority="later")`. When no owner session is live, Lens persists
a pending queue at `plans/.comments/.pending-notifications.json`; assigning a
matching runtime session to the project flushes queued notifications. Tests
cover immediate live delivery and pending delivery after project linkage.
Lens-built Egregore agents now also register an async `plan_comment_reply` tool
that writes through the same `plan_comments_reply` bridge path, and notification
envelopes tell the owner to use that tool. Latest checks passed:
`PYTHONPATH=src-tauri/src-python python3 -m py_compile src-tauri/src-python/lens/direct_agent.py src-tauri/src-python/lens/schemas.py src-tauri/src-python/lens/bridge.py src-tauri/src-python/lens/commands/session.py src-tauri/src-python/lens/bridge_parts/sessions.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_02.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_05.py`
and
`PYTHONPATH=src-tauri/src-python python3 -m unittest src-tauri/src-python/lens/tests/test_project_data_schema.py`,
`npm run build`, and `npm run check:ui-architecture`.

Round-stamping follow-up landed: `project_doc_write` and scaffold/file-manager
writes under project `plans/` now advance the comments payload `round` only when
the plan frontmatter `owner` matches the writer `author` or `profile_id`
(`profile:`, `agent:`, and `user:` prefixes normalize away). Non-owner writes
still re-anchor comments without advancing the review round. Tests cover owner
doc writes, non-owner doc writes, and file-manager writes that both re-index the
plan graph and stamp the review round. Latest checks passed:
`PYTHONPATH=src-tauri/src-python python3 -m py_compile src-tauri/src-python/lens/schemas.py src-tauri/src-python/lens/bridge.py src-tauri/src-python/lens/commands/session.py src-tauri/src-python/lens/bridge_parts/sessions.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_05.py`
and
`PYTHONPATH=src-tauri/src-python python3 -m unittest src-tauri/src-python/lens/tests/test_project_data_schema.py`.
