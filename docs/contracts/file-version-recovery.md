# File version recovery

**Status:** ENFORCED

**Owner:** Operator / Contributor

**Date:** 2026-07-14

## Purpose

Files presents the current workspace file as the ordinary, authoritative view.
When Pactree-FS has captured earlier states for that exact file, Lens exposes a
small recovery surface comparable to undo/redo. This is a safety layer for
agent-authored changes, not a Git replacement and not a second filesystem.

## Authority

- Pactree-FS/Pactree PACTBIN2 records own checkpoints, file bytes, candidates,
  and restore application.
- Egregore owns the session, agent, and filesystem-extension scope.
- Lens owns only bounded projection state, preview state, confirmation, and the
  human-facing Files affordances.
- Git remains visually authoritative for project history. A restore appears to
  Git as an ordinary working-tree modification; Lens creates no Git ref or
  commit.

## Identity

Every query and mutation is scoped by the exact tuple:

```text
(session_id, runtime-derived agent_id, canonical_path)
```

The backend derives `agent_id` from the session runtime. The renderer may not
provide or override it. A cache key additionally includes the immutable
checkpoint record id.

## Interaction

1. The default file tab renders only the current workspace bytes.
   While a current text tab is displayed in Read, Files checks the selected
   path's disk metadata and refreshes the preview when its stamp changes,
   without reopening the tab. The reread must reach the same canonical file
   and the same pane/session/file visit. A missing or retargeted path does not
   replace the last good preview; refresh resumes on a valid result. Checks
   pause during Edit (even before typing), save, historical preview, and
   file review; they never rebase a draft or grant a write.
2. `File versions…` is the last file context-menu item and appears only when
   at least one earlier version exists for the active agent/file scope.
3. Selecting a version previews it in the same tab without touching disk.
4. Historical preview exposes only `Back to current`, `Compare`, and
   `Restore this version`.
5. Restore requires an explicit confirmation and applies through an authorized
   Pactree-FS candidate.
6. Successful restore returns to current view, preserves every earlier
   checkpoint, and creates a new current checkpoint.
7. Editing is opt-in. The user enters edit mode, keeps a local draft, requests
   save, and confirms the named file. On a computer one press on Save (or
   Ctrl+S) is that confirmation: it stands beside the file's name in the bar,
   and the edit goes on after it. (In a Markdown file on a computer the edit
   begins with the first change and ends with the save, C42.) There a press on
   a check box in the reading view is a confirmed edit of its one character
   too: its own grant, compare-and-set save and `file.edit` fact, through the
   same writers and into the same versions. Presses are written one after the
   other. If the file changed, the same item is found by proof or the press is
   refused in one sentence; unsaved text of the file takes the tick instead of
   the disk. An explicit Vim write command supplies it
   too. Lens still asks where a press cannot carry the answer: the file is
   known to have changed on disk, a writer or grant has to be chosen, a signed
   PDF would be written over, or unsaved text is about to be left. The phone
   asks every time. The writer is fixed when edit mode
   begins, against the backend's answer for the bound session (C30 "File
   editor application"). A session with a live native `file_manager` seals
   one exact-content `edit`, which is a version this recovery surface can show.
   Otherwise the save goes through the session-independent workspace door,
   for a file the host admitted (exactly what Files showed in this visit,
   not restricted by internal project-home rules or a read-only covering
   project link; any ordinary file the user opens outside linked folders is
   editable subject to OS permissions, while agent access rules stay
   unchanged), published by one rename after
   every Begin condition is checked again against current state.
   That save needs no session and is not a PACT edit, version or restore point,
   so it adds nothing to `File versions…`. When the backend cannot say whether
   a `file_manager` is live, no writer is chosen until the user presses
   `Edit on disk`. Showing a version suspends an edit; it never discards the
   draft.
8. No Pactree branch, checkpoint, or merge terminology is shown in the default
   Files surface.

## Invariants

I1. A file restore changes only the selected canonical path. Every unrelated
path remains byte-identical, including changes made after the source checkpoint.

I2. Listing, reading, comparing, preparing, and cancelling never mutate the
workspace, context tree, Git refs, or checkpoint head.

I3. Apply fails closed when the candidate target is stale. No partial write or
head movement is permitted.

I4. Restore preserves history and seals a new checkpoint; it never overwrites
or deletes the selected historical version.

I5. Latest, historical, and diff reads are bounded. Lens caches only bounded
projections keyed by session, derived agent scope, canonical path, and immutable
checkpoint id. PACT remains truth.

I6. Pagination is additive. Reopening current view may reconcile the latest
window, but may not fabricate versions or replace runtime truth with UI cache.

I7. Sessions without an active Pactree-FS extension fail soft: current file
reading still works, the version affordance is absent, and Lens does not infer
pre-activation history.

I8. Filesystem candidates are path-scoped by the substrate. Lens may not emulate
a one-file restore by applying a whole-checkpoint restore and rewriting files.

I9. Restore does not rewind conversational context, move a Pactree context
branch, or change another agent's filesystem scope.

I10. Version UI uses registered semantic design tokens only. Bundled themes,
including Obsidian Prism, control its appearance without component hardcoding.

I11. Existing files, new files, deletions, and symlinks round-trip according to
Pactree-FS semantics. Unsupported path types fail before candidate creation.

I12. All version and restore commands live under the `sessions.*` domain and
carry `session_id`. Raw `workspace.read_workspace_file` remains a current-file
presentation door, not a temporal authority, not an edit baseline and not a
write grant; its optional `visit_id` only records, for the host's edit
admission, that the Files pane read that selected path in this visit. A
  metadata-only read (`max_bytes=0`) records no visit. Its optional opaque
  `file_stamp` is for noticing external changes, not an edit grant,
  content hash, or version id. Background preview reads are pinned to the
  expected canonical path and carry no visit id. The
workspace edit pair `workspace.begin_file_edit` / `workspace.save_file_edit`
is outside this contract's version authority: it never reads or writes
checkpoints, candidates or history, and never carries `session_id`.

## Wire surface

```text
sessions.list_file_versions
sessions.read_file_version
sessions.prepare_file_restore
sessions.apply_file_restore
```

The prepare response is an immutable, expiring candidate. Apply requires that
candidate id plus explicit user authorization; it never accepts renderer-supplied
workspace or agent identity.

## Required gates

- Substrate: one-path restore preserves a concurrently changed sibling, handles
  add/delete/symlink states, preserves readable history, and rejects stale apply.
- Egregore: session/agent scope isolation and extension-disabled fail-soft paths.
- Lens backend: schema/registry/wire naming, bounded reads, derived identity,
  candidate authorization, and no raw-path temporal bypass.
- Lens UI: last-item gating, same-tab preview, compare, explicit restore,
  cache isolation, empty/error/loading states, keyboard access, and token audit.
- Real Electron ocular under Obsidian Prism proving preview is read-only,
  restore changes only the selected file, Git HEAD is unchanged, and no console
  or renderer error occurs.
