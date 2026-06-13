---
status: ready
importance: high
category: workbench
repo: egregore-lens
depends_on: [02-action-board-tickets, 05-draft-comments]
---

# Phase 7 — Coding Mode (VS Code-ish)

A per-session view takeover where the user actually edits files: CodeMirror 6
editor with tabs, file tree, locked terminal, status bar, and a Changes panel
whose line comments ride the phase-5 pipe. Projects mode, modified — the fleet,
plan, and floating chats stay within reach.

**Shape reference**: prototype `#coding`.

## Context

CM6 is already in-app: `@codemirror/lang-{javascript,markdown,python}` and
`src/ui/features/editor/CodeMirrorViewer.tsx`, currently pinned read-only
(`EditorState.readOnly.of(true)`, `EditorView.editable.of(false)` at :171-172).
The slot-lock/view-restore contract was hardened in the June 2026 audit and is
the substrate for the takeover. Explorer and shell are existing surfaces.

## Goals

- **Registered view takeover** (like settings), entered per-session via the
  project header's ⌨ button or a composer affordance: file tree (explorer
  surface) left, editor tabs main, shell terminal locked bottom, status bar.
  Exiting restores the prior workspace via the existing snapshot machinery.
  Fleet rail shows a ⌨ badge on sessions in coding mode (per-session, no
  global mode — settled in plan review).
- **Editable CM6**: read-only flags become props; save path through
  file_manager IPC; dirty-tab indicators; `Cmd/Ctrl+S`; conflict guard (file
  changed on disk since open → prompt, never silent overwrite).
- **Repo scope**: root = a repo from `project_resources` (picker defaults to
  the session's last repo); `trust_level` respected — `read-only` resources
  open the editor in viewer mode.
- **Tabs**: tiling-system tabs in main; agent-opened files appear as tabs
  tagged with the agent profile (live indicator) — observe the session's
  file_manager activity to drive this.
- **Changes panel** (right column with Tasks): files modified this session
  with +/− counts (git diff via shell IPC against the session's start ref);
  clicking opens a diff view (CM6 merge/diff or unified custom render);
  **line comments on diffs reuse the phase-5 comment store + notify pipe**
  (`kind:"code"`, anchor = file+line+quote) routed to the session's agent.
- **Tasks panel**: tickets assigned to this session/agent (phase 2 query) +
  the active plan's unchecked steps; checking off syncs both directions with
  the agent's `task_list` scaffold (egregore builtin —
  `core/context_scaffolds/builtins/task_list.py`).
- **Status bar**: branch, changed-file count, language, Ln/Col, last gate
  result (typecheck pass/fail from the terminal's recent runs — best-effort
  parse, omit when unknown).
- Floating chat layer (phase 6) remains available throughout.

## Non-goals

- LSP/diagnostics, multi-cursor collab, git staging UI beyond the Changes
  list, embedded browser preview. Editor settings UI (use sensible defaults).

## Design notes

- This is surface composition, not new infrastructure: tree=explorer,
  terminal=shell, tabs=tiling, editor=CM6 viewer made editable. The genuinely
  new pieces are the save path, Changes/diff, and comment-on-diff.
- Lock explorer+shell only; other regions stay user-controllable (settled in
  plan review round 2).
- Don't fight CodeMirrorViewer's existing theming — extend its extension
  array conditionally.

## Tasks

- [ ] `coding` view registration (viewActivation) + enter/exit with snapshot
      restore + per-session state; ⌨ badge in fleet rail
      (badge + enter/exit landed; viewActivation takeover with snapshot
      restore is NOT wired yet — see Handoff)
- [x] CM6 editable mode: prop-driven flags, save IPC, dirty tabs, Cmd+S,
      disk-conflict guard + tests
- [x] Repo picker from `project_resources` (trust-aware read-only mode)
- [ ] File tree wiring (explorer surface, locked) with modified-file markers
      (tree renders with markers; the slot-lock contract is NOT applied yet)
- [x] Agent-opened files as live-tagged tabs from session file activity
- [x] Changes panel: per-session git diff list (+/− counts) + diff view
- [x] Line comments on diffs via phase-5 store/notify (`kind:"code"`)
- [x] Tasks panel: assigned tickets + plan steps; two-way sync with the
      `task_list` scaffold
- [x] Status bar (branch / changes / language / Ln,Col / last gate)
- [ ] Gates green + screenshots: editing+saving a file, agent tab streaming,
      diff with a routed line comment, exit restoring the workspace

## Acceptance

Enter coding mode on a session: edit and save a real file; see the agent's
open file as a live tab; leave a line comment on a diff and watch the agent
acknowledge it in-session; check a task off and see the agent's task_list
reflect it; exit cleanly back to the prior workspace.

## Handoff

Started the Coding Mode shell slice.

- Registered `project-coding` as a `lens.projects` extension surface in the
  main region.
- Added `ProjectCodingSurface`: a dense VS Code-ish shell with file pane,
  editor tab area, Changes/Tasks pane, locked-terminal placeholder, status bar,
  and Exit action.
- Added a project hero "Coding mode" affordance. It binds to the active
  project session when possible, otherwise the newest project-linked session,
  and disables when the project has no sessions.
- Added a small per-session UI marker in `codingModeState`; rail rows render a
  compact keyboard badge for sessions currently marked in Coding Mode.
- The marker is intentionally UI-local. It does not claim runtime execution
  authority; the session id/project id still come from Lens session/project
  state.

The first task remains unchecked: this is not yet full `viewActivation`
takeover with workspace snapshot/restore, locked explorer/shell panes, or
editable CM6. Next slice should either extend viewActivation to support
extension-surface pane requests or add a native contribution wrapper for the
Projects Coding surface, then wire editor/tree/terminal surfaces into the
registered takeover contract.

Validation:

- `npm run test -- src/ui/extensions/projects-dashboard/register.test.ts src/ui/extensions/projects-dashboard/projectFleet.test.ts`
- `npm run check:ui-architecture`
- `npm run build`

Visual gate is still blocked by the missing Chrome/Chromium binary in this
environment.

Completed the Coding Mode status bar fields.

- `CodeMirrorViewer` now emits cursor position updates, and Coding Mode shows
  live `Ln`/`Col` for the active editor.
- Status bar language labels are derived from the active editor path.
- Branch and changed-file count continue to come from the selected repo's git
  change query.
- Coding Mode binds to the pinned session's shell scaffold state and parses the
  most recent test/build/check/lint command as a best-effort gate result.

Validation:

- `npm run test -- src/ui/extensions/projects-dashboard/projectCodingModel.test.ts src/ui/extensions/projects-dashboard/register.test.ts`
- `npm run check:ui-architecture`
- `npm run build`

Visual gate is still blocked by the missing Chrome/Chromium binary in this
environment.

Added the Coding Mode Tasks panel.

- The right-side Tasks panel now loads Action Board items linked to the active
  session/project, extracts checklist items from the active plan markdown, and
  binds to the pinned session's live `task_list` scaffold state.
- Checking an Action Board item marks it done through the Action Board store
  and mirrors a completed entry into `task_list`.
- Checking a plan step toggles the markdown checklist item, persists the plan
  doc, and mirrors newly completed steps into `task_list`.
- Existing live `task_list` scaffold tasks render in the same panel and can be
  toggled between pending/completed through `task_list.update_status`.
- Current limitation: the scaffold only exposes generated task ids after
  creation, so Lens does not yet maintain a durable cross-id mapping between
  Action Board/plan tasks and scaffold tasks. The panel still reads and writes
  both substrates through their authoritative APIs.

Validation:

- `npm run test -- src/ui/extensions/projects-dashboard/projectCodingModel.test.ts src/ui/extensions/projects-dashboard/register.test.ts`
- `npm run check:ui-architecture`
- `npm run build`

Visual gate is still blocked by the missing Chrome/Chromium binary in this
environment.

Added diff line comments via the Phase 5 comment pipe.

- Generalized the persisted comment thread store to accept `kind:"code"`
  alongside plan comments. Code comments live under the project internal
  workspace's code-comment store, not as a separate runtime substrate.
- Added optional `session_id` routing to comment add/reply/resolve schemas and
  TypeScript wrappers. Code comments notify the targeted live session directly
  when present, or queue a pending notification using the existing comment
  notification path.
- Coding Mode now renders unified diffs as addressable lines. Each content
  line has a comment affordance that opens a compact composer; submitted
  comments store anchors as file+line+side+quote JSON and reload as open line
  comment summaries for that file.
- Added parser/model coverage for stable code-comment slugs, diff line
  numbers, and anchor payloads; added backend coverage for code-comment
  persistence and pending session notification.

Validation:

- `PYTHONPATH=src-tauri/src-python python3 -m unittest src-tauri/src-python/lens/tests/test_project_data_schema.py`
- `npm run test -- src/ui/extensions/projects-dashboard/projectCodingModel.test.ts src/ui/extensions/projects-dashboard/register.test.ts`
- `npm run check:ui-architecture`
- `npm run build`

Visual gate is still blocked by the missing Chrome/Chromium binary in this
environment.

Added the Changes panel diff slice.

- Added a typed `project_git_changes` backend command that inspects the
  selected repo with bounded git subprocess calls, returning normalized status
  rows, branch, +/- counts, and one selected unified diff preview.
- Threaded the command through the Lens runtime contract, Tauri Python runtime,
  extension runtime, and extension host boundary.
- Coding Mode now shows a refreshable changed-file list in the right pane.
  Selecting a changed file opens its diff preview without stealing editor tab
  focus. Untracked text files get a synthesized preview and best-effort line
  count; binary files are labeled.
- The status bar now reflects the git branch and repo change count when the
  selected resource is a git repo.
- Line comments on diffs remain the next unchecked Changes-panel task.

Validation:

- `PYTHONPATH=src-tauri/src-python python3 -m unittest src-tauri/src-python/lens/tests/test_project_data_schema.py`
- `npm run test -- src/ui/extensions/projects-dashboard/projectCodingModel.test.ts src/ui/extensions/projects-dashboard/register.test.ts`
- `npm run check:ui-architecture`
- `npm run build`

Visual gate is still blocked by the missing Chrome/Chromium binary in this
environment.

Added live agent-opened file tabs.

- Coding Mode now mirrors the pinned session's `file_manager` open-file
  projection (`explorer.openFiles`) into editor tabs, so files opened by the
  agent appear without requiring a user tree click.
- Agent-opened tabs do not steal focus from the active editor. They carry a
  compact live badge derived from the active session profile/agent metadata,
  with the session title as fallback.
- If a live tab's scaffold content changes and the user has not edited that
  tab, Coding Mode refreshes its saved content. Dirty user edits are preserved.
- Explicit user tree opens still use `file_manager.read` and can promote an
  existing live tab into the active editable file tab.

Validation:

- `npm run test -- src/ui/extensions/projects-dashboard/projectCodingModel.test.ts src/ui/extensions/projects-dashboard/register.test.ts`
- `npm run check:ui-architecture`
- `npm run build`

Visual gate is still blocked by the missing Chrome/Chromium binary in this
environment.

Added the file-tree wiring slice.

- Coding Mode now consumes the pinned session's `file_manager` scaffold state
  through the extension host and renders the shared `FileTreePane` inside the
  locked left pane.
- The tree is scoped to the selected project repo when that repo path is
  present in the scaffold tree, and it preserves the scaffold tree otherwise
  instead of inventing file entries.
- Clicking a file opens it through `file_manager.read`, creates a Coding Mode
  file tab, and edits the real file in CM6. File tabs save through
  `file_manager.write`, then re-read through the workspace runtime. A text
  conflict guard blocks overwrite when disk content changed since the tab was
  opened.
- Existing `vcs_status` markers from the scaffold tree render in the file
  rows, and the status bar now counts modified files visible in the Coding Mode
  tree.
- Extension boundary stayed intact by exporting the needed tree/scaffold and
  workspace-read adapters through `src/ui/extensions/host.ts`.

Validation:

- `npm run test -- src/ui/extensions/projects-dashboard/projectCodingModel.test.ts src/ui/extensions/projects-dashboard/register.test.ts`
- `npm run check:ui-architecture`
- `npm run build`

Visual gate is still blocked by the missing Chrome/Chromium binary in this
environment.

Added the first editable CM6 path.

- `CodeMirrorViewer` now accepts `editable`, `onChange`, and `onSave` props.
  Existing explorer previews remain read-only by default.
- `ProjectCodingSurface` now loads Project Wiki plan docs as editable tabs,
  shows dirty state, saves via `file_manager.write` using the doc path, and
  falls back to `project_doc_write` if the active session cannot mount/write
  through file_manager.
- Save uses a read-before-write conflict guard: if the file changed on disk
  since the tab loaded, the UI blocks overwrite and asks for reload.
- `Cmd/Ctrl+S` routes to the same save path.
- The editor stays lazily loaded through the extension host so the CM6 bundle
  remains split.

Validation:

- `npm run test -- src/ui/extensions/projects-dashboard/projectCodingModel.test.ts src/ui/extensions/projects-dashboard/register.test.ts src/ui/extensions/projects-dashboard/projectFleet.test.ts`
- `npm run check:ui-architecture`
- `npm run build`

Next Phase 7 slice: repo picker from `project_resources`, trust-aware read-only
mode, and replacing the plan-only starter tabs with repo file tabs/tree wiring.

Added the repo picker scope slice.

- `ProjectCodingSurface` now loads project detail alongside Project Wiki plans,
  filters repo/workspace resources from `project_resources`, excludes
  `session_internal` resources, and defaults to the selected session's last
  repo when present, then the primary repo, then the first repo-like resource.
- The file pane shows the selected repo label, local path/URI, and trust state.
  Changing the picker records the choice per session in extension-local
  storage.
- `read-only`, `readonly`, and `untrusted` repo resources switch Coding Mode
  into viewer mode: CM6 is non-editable and Save is disabled.
- The current editor tabs still open Project Wiki plan docs as the starter
  editable surface. Repo file tree/tabs remain the next unchecked task.

Validation:

- `npm run test -- src/ui/extensions/projects-dashboard/projectCodingModel.test.ts src/ui/extensions/projects-dashboard/register.test.ts`
- `npm run check:ui-architecture`
- `npm run build`

Visual gate is still blocked by the missing Chrome/Chromium binary in this
environment.
