# User action facts

Status: ENFORCED

Lens exposes user intent as a bounded, versioned fact stream. The stream is a
projection for consumers such as an LLM context adapter; it is not a second
execution runtime and does not itself inject anything into model context.

## Contract

`lens.user_action.v1` carries a stable `action_id`, `area`, `action`, `phase`,
timestamp, optional session/surface identity, a typed target, and bounded
JSON-safe details. Phases are `intent`, `started`, `succeeded`, `failed`, and
`cancelled`.

`subscribeUserActions` is the framework-neutral consumer door over a private,
module-owned event bus. Global DOM events are not accepted as action facts.
`useUserActionSubscription` is its React hook. Runtime or LLM adapters may
subscribe and decide whether a fact contributes to Egregore context; UI code
must never inject directly into a prompt.

Only explicit human-action boundaries call `emitUserAction` or
`runTrackedUserAction`. Generic async error handling, refreshes, hydration, and
background work do not synthesize human intent.

## Invariants

1. One execution attempt keeps one `action_id` from intent through exactly one
   terminal phase. A retry is a new attempt with a new id.
2. Confirmed durable mutations emit `started` and exactly one terminal phase.
3. Cancelled confirmations emit `cancelled` and perform no mutation.
4. Details are capped at 2 KiB and use a closed metadata-key allowlist. File
   contents, prompts, drafts, arbitrary labels, exception messages, and secrets
   never ride the fact. The complete fact is capped at 8 KiB.
5. Session and target identity are explicit when available; current UI
   selection is never inferred as execution authority.
6. Consumers subscribe through the canonical door. Forged global DOM events
   are ignored; the private bus is not a second runtime API.
7. Action facts describe human interaction. Runtime events, PACT, scaffolds,
   and durable stores remain authoritative for what actually happened.

## File editor application

### Choosing the writer

The writer is chosen once, when edit mode begins, and is never switched by a
refusal, a timeout or a rebind. A session id, a cached `file_manager` map or
a successful `{}` scaffold read proves neither binding nor writability, so
the choice is made at Edit against the session bound at that moment:

- **No session bound.** The workspace route.
- **A session bound.** Lens asks the backend whether that session has a live
  `file_manager` now (`scaffolds.list_scaffold_states`, which lists only a
  live agent's mounted scaffolds). If it does, the session route. If the answer is
  that it does not, the workspace route. If there is no answer (unavailable
  or unknown), no writer is chosen: Files says so and offers `Edit on disk`,
  which the user must press. If the pane rebinds while Edit is deciding, Edit
  stops and asks to be pressed again.

**Session route.** Confirming Save routes one compare-and-set `edit_exact`
through that scaffold. The frontend `action_id` becomes the stable PACT
filesystem operation id; successful replay cannot execute the write twice.
If the pane no longer binds the session the edit began in, Save is refused
and the draft is kept.

**Workspace route.** The session-independent workspace door:
`workspace.begin_file_edit(path, visit_id)` and
`workspace.save_file_edit(grant_id, path, content, action_id, confirmed, visit_id)`
for UTF-8 text files (up to 2 MiB), plus the binary workspace door
`workspace.begin_binary_file_edit(path, visit_id)`,
`workspace.stage_binary_edit_chunk(grant_id, upload_id, offset, data_base64, total_bytes, visit_id)`,
`workspace.save_binary_file_edit(grant_id, path, action_id, confirmed, visit_id, content_base64 | upload_id, expected_sha256)`,
and `workspace.save_binary_file_copy(source_path, copy_path?, action_id, confirmed, visit_id, content_base64 | upload_id, expected_sha256)`
for binary documents such as PDFs (up to 50 MiB). A workspace save is not a PACT edit,
version, restore point or Sync to context.

### Where the host admits a file

Files has no path authority of its own: its path bar opens any absolute
path, and `workspace.read_workspace_file` follows links and decodes with
`errors="replace"`, so its preview is neither a write grant nor an edit
baseline. File chips request `max_bytes=0` to display file metadata across
project boundaries. A zero-byte request never opens the file or records an
edit visit. On hover or focus the host permits a content preview only for a
regular file inside a C44 folder linked to the reference’s captured project.
Both the written and resolved paths must lie within the linked folder and
contain no dot-prefixed segment. Their filenames are checked case-insensitively.
Names ending in `.key`, `.pem` or `.p12`, containing `token`, `secret` or
`credential`, or starting with `.env`, `id_rsa` or `id_ed25519` require an
explicit preview. This filename check also applies to source files such as
`designTokenRegistry.ts`. A file such as `tokens/palette.ts` stays eligible.
A missing project or link policy yields metadata only. Expand requests the bounded preview for this visit, including
outside and hidden files. Open takes the file to Files. Text and thumbnail
reads must reach the same canonical target as the probe. The
`workspace.read_image_thumbnail` command bounds raster input and returns only
the first frame, scaled to fit 256 × 256 pixels. The host admits a
file for a workspace edit only when both hold:

1. **Exactly what Files showed in this visit.** Every Files read sends the
   pane's visit id (one per pane mount and bound session), and the host
   records the path as the user spelled it together with the target the
   reader showed for it. Neither side collapses `..` as text; the filesystem
   decides what `a/link/../b` names. `begin_file_edit` must name a spelling
   read in that visit, and its canonical target must be the one Files showed;
   otherwise Begin refuses and asks to open the file again. Files keeps the
   selected path apart from the resolved preview path and begins on the
   selected one, so a link opened in Files is still declined. A tab Files
   shows from a scaffold or context cache was never read by the host. Before
   a disk Begin, Files takes the exact visit-tagged preview of the selected
   path, and cached bytes never count as a host read. Edit is exposed only
   when the grant names the file the pane displayed. If the path now names
   another file, Files shows that file and requires a new explicit Edit.
2. **Not restricted by Lens's internal project-home rules or a read-only
   covering workspace link.**
   - *Project-document admission* (host-owned, separate from C44
     discovery): inside `<data home>/projects/<id>/`, only an existing page
     in the home Lens created for a project, directly under `plans/`, `docs/`
     or `reports/`, is admitted. It counts as a page by the document view's
     own rule (`is_project_doc_page`: Markdown, not hidden, not the generated
     `index.md`). The project exists and is not retired, and the home and kind
     folders are real directories that resolve to themselves (no symlink
     escape). The project has a matching trusted internal folder record for
     exactly that home. The active project does not matter, and nothing is
     linked, ensured or registered. Inside a project home, workspace links can
     only restrict: any read-only link covering the page refuses it. Host
     indexes (`index.md`, `.index.json`), dotfiles, `.git`, comments data,
     config, scripts, logs and every other internal file are refused. This is
     permission for Files Save of those pages only, not general internal-folder
     write or Git authority.
   - *Workspace links* (C44): inside a `repo` or `folder` linked to a project,
     the most specific covering links decide, and every one of them must be
     writable. When several projects link the same folder and any of those
     links is read-only, editing is denied, whatever the row order: Files
     names no project.
   - *Any other file opened by the user*: outside `<data home>/projects/` and
     outside any read-only linked folder (for example in `~/Downloads`), the
     human user's Files editor may edit and save the file subject to the OS
     filesystem permissions and the Begin/Save safety checks below. Lens never
     links a folder by itself, and agent access rules (scaffolds, MCP, C44
     automatic peeks) remain unchanged. Permission-denied (`EACCES`/`EPERM`/
     `EROFS` or read-only file/folder) surfaces a clear user-facing error and
     leaves the file unchanged with the draft intact.

The link and project policy is read fail-closed, at Begin and at
publication. A successful read with no covering links admits the user's file
outside `<data home>/projects/` (and lets the project-page case stand inside
it). A failed read (for example a locked database) never counts as "no
restriction": Begin declines and Save refuses (`policy_unavailable`), saying
it could not read the project settings and to try again. Nothing is
published.

### The rule

Every condition Begin (with the host's admission before it) checks is
re-evaluated against current state at publication, under the same lock as
the rename, or the save is refused. Nothing checked once at Begin is trusted
later. The conditions:

1. the grant exists and belongs to this visit;
2. this host;
3. the admission: an exact Files read of the selected spelling in this visit
   that showed this same target, and either the project-document admission
   (existing, not retired project; verified home; matching trusted internal
   record; a page by the document view's rule; no read-only link over it) or
   (outside `<data home>/projects/`) no read-only most-specific covering
   workspace link;
4. the named path is the selected path, is not a link, and resolves to the
   granted target;
5. a regular file with one link and the granted identity (device, inode);
6. the whole file is at most 2 MiB and holds the granted bytes;
7. the file is writable;
8. its owner and group can be kept, its extended attributes can be read and
   kept (a failure to read them fails closed), and its folder is writable;
9. after staging: its mode, owner, group and change time are what they were
   when the bytes were staged, so a later permission or ACL change is never
   overwritten with old metadata; and the staged file's mode, owner, group
   and extended attributes (ACL included) equal the target's exactly. Staging
   removes any attribute it inherited (for example a folder's default ACL)
   and refuses if it cannot make them equal.

The Python lock serialises Lens's own saves; it does not exclude other
programs (see the rename below).

### Begin

`begin_file_edit` opens an existing regular file with one link only. It
declines, with a reason, a link, a non-regular file, a file with other hard
links, a file over 2 MiB, a read-only file, one whose owner, group or
extended attributes the door cannot read or keep, one whose folder is not
writable, and bytes it could not keep exactly: binary, not UTF-8, or mixed
line endings. The grant binds this host, the selected path and its canonical
target, the file identity (device, inode), the SHA-256 of the full bytes, the
BOM, the line-ending kind, the visit and whether the host admitted it.

### Save

`save_file_edit` is the only workspace writer:

1. It checks the request against the grant and the text the door promised to
   keep (no NUL, no second BOM, the file's own line-ending kind, valid UTF-8)
   and a result of at most 2 MiB including the BOM.
2. It evaluates the conditions above against the current file, reading it
   whole (never a bounded prefix; a larger file is stale).
3. It stages the complete new bytes in a private file with a short name
   (`.lens-save-` plus a random suffix) in the same folder, so on the same
   filesystem and valid for any valid target name. It reconciles the staged
   file's extended attributes to exactly the target's, sets its owner, group
   and mode, verifies all of them, keeps the access time, and syncs it. From
   this moment until the rename or its removal the staging file is owned:
   every exit, including an I/O error in any later check, removes it and
   returns `failed`.
4. It evaluates every condition again (the rule), including condition 9.
5. It closes the synced staging file, then publishes with one rename over
   the target, then syncs the folder. A close error is known before the
   rename. The save stops there: the stage is discarded, nothing is renamed,
   the original keeps its identity and bytes, and the result is `failed` with
   `written: false`; the draft is kept. Cleanup runs on every exit, even when
   closing a stage during an earlier refusal fails.

On Windows the editor checks file identity, contents, reparse points, hard
links, the read-only attribute and write access. It creates the sibling with
the source access list protected against additional inherited grants, flushes
the bytes, carries over ordinary file attributes and calls `ReplaceFileW`
without ignoring permission merge errors. A sharing violation leaves the
draft available for retry. Save a Copy uses a rename that refuses collisions.
Windows has no equivalent directory sync here. Success confirms the file
flush and publication, with no further guarantee against a power loss.
The owner, group, mode and extended attribute checks above apply on Linux.

Outcomes: `refused` or `failed` happen before the rename, so the file on disk
is unchanged and the message says so. `uncertain` means the rename happened
but the folder sync after it failed. The new bytes are in place, but
durability is unknown; the same request replays `uncertain`. `saved` means
published and synced.

A later request whose bytes are already in place (a retry after a lost reply,
with a new `action_id`) never renames again. It reports `saved` only if a new
sync of the file and its folder succeeds; otherwise `uncertain`. Matching
bytes prove presence, not durability.

The rename is not compare-and-set. If another program writes the file
between the final check (step 4) and the rename (step 5), that write is replaced.
The Lens process lock does not exclude other editors.

Each `action_id` keeps the receipt of the request that published (or found
its exact bytes already on disk), fenced to its owner (`visit_id`) and
operation kind (`text_save`, `binary_save`, or `binary_copy`). The same
request again (same owner, operation kind, grant or source identity, path,
and payload identity) returns that receipt, marked `replayed`. Any other
request with the same `action_id` — including a different owner, path, or
payload — is refused (`action_reused`) without mutating disk or consuming an
unrelated staged upload.

### New files and new names

`workspace.create_workspace_file(folder, name)` and
`workspace.rename_workspace_file(path, name)` serve the names typed in the
Files list. They write no content and never replace a file. `name` is one file
name: no separator, control character, `.` or `..`, at most 255 bytes. On
Windows its reserved characters and device names (`CON`, `NUL.txt`) are refused
too.

- Create opens the new name exclusively in an existing folder and leaves an
  empty file. An existing file, folder or link of that name is `exists`.
- Rename takes one regular file (never a link or a folder) and stays in its
  folder. It publishes the new name with a hard link and removes the old one,
  under the lock of a save. A disk without hard links gets a last look and a
  rename. `notes.md` to `Notes.md` works where the disk ignores case; where both
  names stand in the folder the answer is `exists`, even for one linked file.
- A read-only linked folder refuses both, by the rule of an edit. Everything
  under Lens's projects home, also through a link that leads out of it, refuses both: a page's history and links are kept
  by its name. An unreadable link policy refuses.

`workspace.read_file_records(path)` answers what a rename would leave with the
old name: the number of comment threads and review notes, and whether Lens
holds earlier versions. It only reads; asking about a file starts no record.

The result is `created`, `renamed`, `exists`, `refused` or `failed`, with the
path as it is now and the reason. Outside the first two, nothing changed.
Gateway mobile does not admit these commands.

### Binary workspace edit and copy
Binary documents (such as PDFs) use the same host admission (`admit_file_edit`
with the Files pane visit token), grant binding, lock, staging, metadata
preservation, and atomic rename rules as the text workspace writer, with a
50 MiB ceiling and bounded chunked transport (1 MiB raw per IPC chunk):

1. `workspace.begin_binary_file_edit` runs the full C30 admission and target
   checks (existing singly-linked regular file, writable, metadata readable
   and keepable, size `<= 50 MiB`), streams the file's SHA-256 and exact byte
   size, and mints a binary grant (`binary: true`, `max_bytes: 50 MiB`). A
   binary grant is refused on `save_file_edit`, and a text grant is refused on
   `save_binary_file_edit`.
2. `workspace.stage_binary_edit_chunk` streams sequential chunks into a
   private `0600` temporary upload buffer bound to the grant and visit owner,
   enforcing the 50 MiB cap.
3. `workspace.save_binary_file_edit` checks the owner-fenced idempotency
   ledger **before** popping or consuming `upload_id`: an identical replay of
   a committed staged save returns the recorded receipt (`replayed: true`)
   even after the upload buffer has been consumed, while a conflicting reuse
   of `action_id` (different owner, grant, path, upload, or checksum) is
   refused (`action_reused`) without consuming any upload or touching disk.
   For a new save, it verifies the grant and visit owner before consuming the
   payload, checks the optional SHA-256, re-evaluates every Begin condition,
   stages and syncs the complete file with the original mode/owner/group/xattrs,
   publishes with one `os.replace`, and syncs the directory.
4. `workspace.save_binary_file_copy` creates a brand-new sibling copy in the
   same folder without modifying the original (e.g., for signed PDFs). It
   consults and records the same owner-fenced idempotency ledger keyed by
   `action_id` before choosing a sibling filename or writing disk, so an
   identical replay returns the exact recorded path (`replayed: true`) and
   never creates a second sibling file. New copies are staged privately
   (`0600`), given mode `(source_mode & 0o666) & ~umask` via `os.fchmod`
   before publication so permissions are never wider than the source (a `0600`
   source always produces a `0600` copy with no group/other window), and
   published exclusively without overwriting existing files.

In the unified PDF surface (`PdfFileViewer`), editing tools are immediately
available on a single surface and acquire the C30 binary edit grant lazily on
first mutation, suggestion acceptance, or version restore. Cryptographic
signature consent and encryption-preservation guards bind strictly to the
admitted disk baseline (never downgraded by staged restore or `pdf_patch`
candidates, and `Save a copy` stays available). Full-PDF replacement
candidates (version restore or `pdf_patch`) are pre-validated before replacing
live viewer state and refuse when unsaved local edits exist. Post-save version
history recording (`comments.review_record_save`) is verified against the
committed `savedSha256` receipt and decoupled so a history error warns without
misreporting a committed C30 save as failed.

### Whole text across the transport
The Files preview and the edit baseline share the 2 MiB ceiling, and both
cross the Electron bridge whole up to it, never shortened to the bridge's
500,000-character display cap. The result types declare it
(`lens_transport`): a workspace file read is sent whole or, when it cannot
be, shortened with `truncated: true` and no `content_hash` (Files then shows
its read-only truncated hint and disables Edit); a Begin result, and a
project document (`ProjectDoc`, which Coding Mode edits and saves back), is
sent whole or replaced by an error, so nothing opens for editing. Only
results that declare the policy are marked; another payload's `truncated`
keeps its own meaning. The renderer accepts a Begin baseline only when its
UTF-8 bytes (with the BOM) match the size and the SHA-256 the door measured;
if the digest cannot be computed, Edit is refused. Defence in depth: the
renderer refuses to send, and the door refuses (`incomplete`) to save, a text
that carries more Electron transport truncation notes than the opened file
did. The session writer and Coding Mode (plan and file tabs, whose baselines
no door verifies) refuse any buffer whose baseline carries a note. Behind
them, `projects.project_doc_write` refuses a text carrying more notes than
the document on disk, and a UI `file_manager` write refuses a text carrying
any note. That check reads the text only, never a path, and runs only once
the session's filesystem seam has admitted the action for execution, so a
committed replay returns its receipt unchecked.

### Lifecycle and fencing

Entering edit mode emits `file.edit` intent. In a Markdown file on a computer
the first change enters it (C42). A box ticked in the reading view is one
`file.edit` of its own with `details.source: "reading-check"`. Typing remains local. Cancelling
emits `cancelled`. Both routes emit `started` followed by exactly one of
`succeeded` or `failed`, with `details.mode` naming the route (`session` or
`workspace`). The workspace route carries no session identity. A refusal or a
disk-content conflict blocks the mutation, keeps the draft and emits `failed`.
An `uncertain` save ends the edit with a warning. It emits `succeeded` with
`details.status: "durability-unknown"`, and nothing retries it.

UI work binds to one live selection and one edit attempt:

- Edit binds only the file of the live selection. While another selection is
  loading, Edit is unavailable, and the previous file is never bound.
- Reads publish their file, preview cache, selected-path record and inline
  error only into the selection (visit) that asked for them. A read that
  returns after the user moved on changes nothing.
- A save's owner is its visit, pane visit id and session. In both the
  session and the workspace route, its follow-up reads, cache writes and
  toasts happen only while that owner is current. A follow-up read uses the
  owner's visit id, never a later one. The save itself still completes as its
  own action: its result and fact.
- Every selection transition moves the visit: opening or selecting a file, a
  new blank tab, closing the shown tab, a session rebind and unmounting.
- A close that awaits the file manager touches nothing after the await if the
  pane rebound or unmounted meanwhile: not the tabs, cache, selection or
  visit. In the same pane it replaces the selection only if no other
  selection happened during the await. If the user explicitly reopened the
  same path during the await, the newer open owns its tab, cache and
  selection, and the old close leaves them. Merely selecting another file
  does not protect it, so an ordinary close goes on.
- Context sync and remove failures toast only while the same pane is mounted
  and bound to the same session.
- A draft, its grant and its writer belong to the pane visit (pane mount and
  bound session) they were made in. Under another pane visit, for example the
  same path reopened after a session rebind, the binding is retired. Its
  unsaved text stays recoverable pane-locally, whatever the pane shows now
  (no file, another path, a truncated or unreadable preview). It appears with
  its original file name and Copy and Discard, but no editor and no Save. It
  is never dispatched, and the explorer refuses a retired binding before any
  port call.
- A retired draft sits beside new work and does not block it. A new Edit
  (of any file, the same path included) moves the retired text to the
  pane's kept list, never losing it, and ends its attempt `cancelled`. The
  text stays until the user discards it.
- An earlier owner's actionable choices (an `Edit on disk` offer, an open
  error) are retired on owner change; the new owner's Edit selects its own
  writer. Its recoverable text is kept; its choices are not.
- The same owner (for example a version view and back to Current) keeps
  editing as before.
- Every begin, discard, completed save and unmount moves the edit
  generation, and every new selection moves the visit. A late open,
  refusal, error, success or writer-choice result from an older generation or
  visit is dropped. A write already dispatched still finishes, but only as its
  own action: its facts complete, and nothing of it reaches the UI.
- From Save file until the save settles, the edit is locked: the editor is
  read-only (Markdown written in place stays writable, and what is typed then
  belongs to the next edit, or to this one if the save fails), and typing, Discard, a new Edit and a version-view toggle cannot
  change or cancel it.
- While a historical version is shown, the edit is suspended, not
  discarded. A refused or failed save keeps its draft and its message for
  Current.

A session draft that needs a workspace save keeps its draft. It moves only on
the user's explicit `Save on disk instead`, which reopens the named file
through `workspace.begin_file_edit`. The file's exact text (its BOM compared
apart) must still equal the draft's baseline. The choice starts a new attempt
and asks for a new confirmation. While that choice is opening, no save can be
confirmed (`Save file` and `Save on disk instead` are disabled, and a
confirmation dispatches nothing). One writer choice or one save is in flight
at a time.
