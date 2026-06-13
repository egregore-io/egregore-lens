---
status: ready
importance: high
category: extensions
repo: egregore-lens
depends_on: [01-nerve-center]
---

# Phase 4 — Wiki Panel (Plans / Docs / Reports)

A permanent right-region surface inside a project: three tabs, each a
self-contained wiki over the nerve center — index page + natively rendered
documents + wikilink navigation. No server, ever: the webview renders markdown
through the existing machinery; local assets via the Tauri asset protocol.

**Shape reference**: prototype `#detail` right panel and `#doc`.

## Goals

- One surface (right region, opened via `CONTRIBUTION_SURFACE_ROUTES` →
  `openSurface`), internal state machine per tab: `index | doc(slug)`;
  switching tabs preserves each wiki's state.
- **Plans tab IS the index**: renders `plans/.index.json` (phase 1) with
  Recent / Category / Repo groupings as sub-tabs; header shows
  `= plans/index.md`. Rows: title, status chip, comment count placeholder
  (filled in phase 5), updated time.
- **Docs tab**: importance-sorted (`critical → low`), importance badges.
- **Reports tab**: newest-first; inbox arrivals flagged "new"; a promote
  action (inbox → reports/artifacts) calling a small IPC.
- **Doc view**: frontmatter rendered as chips (status/importance/owner/repo),
  markdown body via the existing markdown renderer (same one chat transcripts
  use), task checkboxes displayed (read-only here), footer with linked
  wikilinks + updated-by line. "expand ↗" opens the same doc as a main-region
  tab.
- **Wikilinks navigate**: `[[slug]]` resolves via `.links.json` /
  slug lookup across all three kinds; click → that wiki tab + doc. Unresolved
  links render inert with a subtle "not written yet" title.
- Ingest impeccable critiques: `.impeccable/critique/*.md` in an attached repo
  surface under Reports (read-only adapter; do not move files).

## Non-goals

- Comments UI (phase 5 — but leave a mount point in the doc view). Editing
  docs in-place (coding mode / phase 7 territory; wiki is read + navigate).

## Design notes

- Reuse the chat markdown pipeline; do NOT add a second markdown renderer.
  Wikilink syntax is a small remark/regex pre-pass that emits anchor elements
  with a click handler.
- The wiki is ONE SurfaceKind="extension" (or page) instance with internal
  tabs — not three panes — so it cannot fight the tiling system.
- Keep per-wiki scroll positions when flipping tabs.

## Tasks

- [x] Wiki surface registration + right-region route; opens by default when
      entering a project (respect user close; remember per project)
- [x] Tab shell with per-tab index/doc state + preserved scroll
- [x] Plans index view from `.index.json` (Recent/Category/Repo sub-tabs)
- [x] Docs index (importance sort) + Reports index (new-flag, promote IPC +
      button)
- [x] Doc view: frontmatter chips, markdown render, footer links,
      expand-to-main-tab
- [x] Wikilink pre-pass + cross-tab resolver + unresolved style
- [x] Impeccable critique adapter under Reports
- [x] Comment-count plumbing stub on plan rows (reads phase-5 store when
      present, renders nothing otherwise)
- [ ] Gates green + screenshots: each tab's index, a rendered plan, a
      wikilink jump crossing tabs

## Acceptance

Entering a project shows the wiki; the Plans tab matches `plans/index.md`
content; clicking a `[[wikilink]]` inside a plan lands on the linked report;
expand promotes the doc to a main tab; no HTTP server is involved anywhere.

## Handoff

Initial Wiki Panel slice landed under the existing `lens.projects` extension.
`project-wiki` is registered as a right-region surface and renders a
project-scoped Plans / Docs / Reports shell from Phase 1 project-doc IPC:
`indexProjectDocs`, `listProjectDocs`, and `readProjectDoc`. The surface keeps
per-tab index/doc state and scroll positions, renders plan sub-tabs
(`recent`, `category`, `repo`), docs by importance, reports newest-first, and
document views with frontmatter chips, shared chat markdown rendering, footer
wikilinks, unresolved-link styling, and an expand action that opens the same
doc params in the main region.

Project detail dashboards now auto-open the `project-wiki` right-region
surface once per project unless the user has explicitly closed it. The close
memory lives in `projects-dashboard` extension storage under
`project-wiki:closed:v1`. Tiled extension surfaces now carry
`extensionSurfaceId` separately from layout `surfaceId`, so `project-wiki` can
exist in the right region and as an expanded main-region surface without
overwriting the other instance; reopening the same extension surface in a
region refreshes params such as `projectId`.

The wikilink implementation is in `projectWikiModel.ts`: it mirrors backend
slugification, rewrites `[[target|label]]` to private `lens-wiki:` markdown
links, and resolves clicks across all three wiki tabs.

Reports now also load `inbox` docs, render them above reports with a `new`
chip, and expose a Promote action. The new `project_doc_promote` IPC moves
`inbox/<slug>.md` to `reports/<slug>.md` (or `artifacts` for callers that pass
that target), resolves slug collisions, reindexes project docs, emits a
`report.promoted` / `artifact.promoted` bus fact, and returns the promoted
`ProjectDoc`.

Reports also include read-only Impeccable critique markdown found under
attached repo resources at `.impeccable/critique/*.md`. These files are
projected as virtual report docs with reserved
`impeccable-critique-...` slugs, `status=critique`, source metadata
(`total_score`, `p0_count`, `p1_count`, `timestamp`, original target), and
the original filesystem path. The adapter never moves or copies critique
files into the Lens-owned project reports directory.

Plans now retain the generated `ProjectDocIndexResult` from `project_doc_index`
and render the Plans Recent / Category / Repo subtabs from that index payload
(`plans`, `by_category`, `by_repo`) instead of treating the list response as
the only truth. If index generation fails, the surface falls back to local
grouping so the wiki remains usable.

Plan rows now include the Phase 5 comment-count stub without introducing a
comments runtime substitute. The wiki reads optional extension storage from
namespace `project-comments`, key `plan-comment-counts:v1:<projectId>`.
Accepted payloads are either flat slug-count records or `{ plans: { slug:
count } }`; counts are normalized through the wiki slugifier and only positive
counts render. Missing storage keeps the existing empty mount point invisible.

Evidence: `projectWikiModel.test.ts` covers doc sorting, grouping, wikilink
rewrites, generated-index group conversion, slug/title lookup, and optional
plan comment-count normalization/resolution.
`layoutReducer.test.ts` and `surfaceRegistry.test.tsx` cover extension-surface
dedupe/param refresh and the surface-to-pane preservation of layout identity
plus extension surface identity.
`test_project_data_schema.py` covers inbox → reports promotion,
collision-safe slugging, file movement, link reindexing, and read-only
Impeccable critique projection from attached repo resources.
Latest focused checks passed:
`PYTHONPATH=src-tauri/src-python python3 -m py_compile src-tauri/src-python/lens/schemas.py src-tauri/src-python/lens/bridge_parts/sessions_parts/part_05.py src-tauri/src-python/lens/commands/session.py src-tauri/src-python/lens/bridge.py`,
`PYTHONPATH=src-tauri/src-python python3 -m unittest src-tauri/src-python/lens/tests/test_project_data_schema.py`,
`npm run test -- src/ui/extensions/project-wiki/projectWikiModel.test.ts src/ui/extensions/projects-dashboard/register.test.ts src/ui/extensions/action-board/actionBoardStore.test.ts src/ui/workbench/protocol/__tests__/layoutReducer.test.ts src/ui/workbench/surfaces/__tests__/surfaceRegistry.test.tsx`,
and `npm run build`. `npm run check:ui-architecture` passed architecture and
runtime-boundary checks but still failed the style audit on the unrelated
existing `src/ui/workbench/AuxLaneSmokeHarness.tsx` Tailwind ratchet.
Browser smoke on `http://127.0.0.1:5174/` verified the Project Wiki rail entry
opens a tiled right-region extension surface and renders the wiki empty state
instead of the prior "No surface registered for kind extension" fallback.

Still open before Phase 4 completion: capture required screenshots.
