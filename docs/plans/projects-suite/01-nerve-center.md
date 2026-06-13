---
status: ready
importance: critical
category: backend
repo: egregore-lens
depends_on: []
---

# Phase 1 — Nerve Center Substrate

The per-project `.internal` workspace becomes the fleet's shared brain:
structured folders, a frontmatter-aware plans indexer, doc IPC for the UI, and
bus events so everything downstream (activity stream, wiki, comments) has a
spine to hang off.

## Context

`_ensure_project_internal_workspace`
(`src-tauri/src-python/lens/bridge_parts/sessions_parts/part_01.py:890`)
already creates `LENS_DATA_HOME/projects/<id>/` with `artifacts/ notes/ inbox/`
and registers it as a trusted `role:"internal"` folder resource. We extend, not
replace — existing subdirs stay for compatibility.

## Goals

- Folder contract: `plans/ reports/ docs/ scripts/ logs/` added per project;
  `sessions/<session_id>/.internal/{plans,reports,scripts,logs}` created lazily
  when a session is attached to a project.
- Frontmatter conventions parsed from every markdown doc: `status`
  (draft|active|done), `importance` (critical|high|normal|low), `category`,
  `repo`, `owner`. All optional; absent = defaults (status active, importance
  normal).
- Indexer regenerates `plans/index.md` on any write under `plans/`:
  Recent / by-Category / by-Repo sections, one line per plan with status +
  title (first H1) + updated time. Also emits a machine-readable
  `plans/.index.json` (the UI consumes JSON, agents read the markdown).
- `[[wikilink]]` extraction across plans/docs/reports into
  `.links.json` (edges: from-doc, to-slug). Graph data accretes from day one;
  no graph UI in this phase.
- IPC: `project_docs_list(project_id, kind)`, `project_doc_read(project_id,
  kind, slug)`, `project_doc_write(project_id, kind, slug, content)`,
  `project_doc_index(project_id)`.
- Bus facts emitted on writes: `artifact.created`, `plan.updated`,
  `doc.updated` (recorded lane) carrying project_id, kind, slug, author
  (session/profile when known).

## Non-goals

- No UI in this phase. No comment storage (phase 5 adds `plans/.comments/`).
- No auto-execution of plans. No graph rendering.

## Design notes

- Indexing trigger: hook the bridge's file-write paths (file_manager tool
  completions whose path is under a project workspace) plus the new
  `project_doc_write` IPC. A filesystem watcher is NOT required for v1 —
  re-index opportunistically on write and on `project_doc_index` calls.
- Slug = filename without extension, kebab-case enforced on write.
- Session `.internal` registered as `project_resources` row with
  `role:"session_internal"`, `metadata.session_id`.
- Scaffold surfacing: when a session has a project, append one line to its
  scaffold context: helper scripts live at `<workspace>/scripts`; plans index
  at `<workspace>/plans/index.md`. Keep it to two sentences.

## Tasks

- [x] Extend `_PROJECT_INTERNAL_SUBDIRS` with `plans`, `reports`, `docs`,
      `scripts`, `logs` (keep `artifacts`, `notes`, `inbox`); migration-safe
      for existing projects (mkdir on next ensure)
- [x] Create per-session `.internal` in `_set_session_project` and on
      session-create-with-project; register `session_internal` resource
- [x] Frontmatter parser (tolerant: missing/partial frontmatter never throws)
      + unit tests
- [x] Indexer: regenerate `plans/index.md` + `plans/.index.json` (Recent /
      Category / Repo sections) + unit tests with fixture plans
- [x] Wikilink extractor → `.links.json` + unit tests
- [x] IPC commands `project_docs_list` / `project_doc_read` /
      `project_doc_write` / `project_doc_index` registered in the bridge,
      typed in `tauriDomains.ts` + `LensRuntimeContract`
- [x] Wire indexer trigger into file_manager write path for project workspaces
- [x] Emit bus facts on doc writes (`plan.updated`, `doc.updated`,
      `artifact.created` for inbox/artifacts)
- [x] Scaffold context line for project-attached sessions (scripts + index
      pointers)
- [ ] Python test suite green; `npm run typecheck` green (TS contract types)

## Acceptance

Creating a project yields the full folder contract. Writing
`plans/coding-mode.md` with frontmatter through IPC regenerates both indexes,
extracts its wikilinks, and a bus subscriber observes `plan.updated`. A session
attached to the project gets its `.internal` and sees the scaffold pointer.

## Handoff

Implemented the first backend slice: project homes now include the full
subdir contract; project-attached sessions get
`sessions/<session_id>/.internal/{plans,reports,scripts,logs}` registered as
`role:"session_internal"`; project document IPC is typed through Python and
TypeScript runtime contracts; `project_doc_write` rebuilds `plans/index.md`,
`plans/.index.json`, and project `.links.json` for plans/docs/reports.

File-manager `write`/`edit` operations now trigger the same project-doc
indexer when the changed markdown path lives under the Lens project home
(`plans/`, `docs/`, or `reports/`); `inbox/` and `artifacts/` markdown writes
emit `artifact.created` without forcing doc indexes. Session-internal
resources are intentionally filtered out of generic project workspace roots
so private per-session `.internal` folders do not become shared execution cwd
material.

Open item remains: run the final phase gates once the repo has the expected
gate scripts. Current checkout has no `npm run typecheck`; `npm run build` is
the available TS/build gate and passes.
