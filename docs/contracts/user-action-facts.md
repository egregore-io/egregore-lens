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
`workspace.save_file_edit(grant_id, path, content, action_id, confirmed, visit_id)`.
A workspace save is not a PACT edit, version, restore point or Sync to
context.

### Where the host admits a file

Files has no path authority of its own: its path bar opens any absolute
path, and `workspace.read_workspace_file` follows links and decodes with
`errors="replace"`, so its preview is neither a write grant nor an edit
baseline. The host admits a file for a workspace edit only when both hold:

1. **Opened in Files in this visit.** Every Files read sends the pane's
   visit id (one per pane mount and bound session), and the host records the
   path as the user selected it. `begin_file_edit` must name a path read in
   that visit. Files keeps the selected path apart from the resolved preview
   path and begins on the selected one, so a link opened in Files is still
   declined.
2. **Inside a folder linked to a project.** The target must lie inside a
   C44 workspace resource (a `repo` or `folder` linked to a project), and the
   most specific covering link must not be read-only.

This is the narrowest rule that reuses an existing authority; it is pending
Bob's ruling. It means a file outside every linked folder (for example in
`~/Downloads`) cannot be edited until its folder is linked to a project.

### Begin

`begin_file_edit` opens an existing regular file with one link only. It
declines, with a reason, a link, a non-regular file, a file with other hard
links, a file over 2 MiB, a read-only file, one whose owner, group or
extended attributes the door cannot keep, one whose folder is not writable,
and bytes it could not keep exactly: binary, not UTF-8, or mixed line endings. The
grant binds this host, the selected path and its canonical target, the file
identity (device, inode), the SHA-256 of the full bytes, the BOM, the
line-ending kind and the visit.

### Save

`save_file_edit` is the only workspace writer:

1. It checks the request against the grant: the same visit, host, selected
   path and canonical target, text the door promised to keep (no NUL, no
   second BOM, the file's own line-ending kind, valid UTF-8), and a result of
   at most 2 MiB including the BOM.
2. It reads the whole current file (never a bounded prefix; a larger file is
   stale) and checks its identity, link count and bytes against the grant.
3. It stages the complete new bytes in a private file in the same folder
   (the same filesystem), copies the mode, owner and group, and extended
   attributes, keeps the access time, and syncs it.
4. It re-checks the named path, identity, link count and bytes.
5. It publishes with one rename over the target, then syncs the folder.

Outcomes: `refused` or `failed` happen before the rename, so the file on disk
is unchanged and the message says so. `uncertain` means the rename
happened but the folder sync failed. The new bytes are in place, but
durability is unknown; Files ends the edit with that warning and nothing
retries it. `saved` means published and synced.

The rename is not compare-and-set. If another program writes the file
between the final check and the rename, that write is replaced. The window is
the time between step 4 and step 5. The Lens process lock does not exclude other
editors.

Each `action_id` keeps the receipt of the request that published (or found
its exact bytes already on disk). The same request again (same grant, path
and text) returns that receipt, marked `replayed`. Any other request with the
same `action_id` is refused (`action_reused`). A retry after a lost reply uses
a new `action_id` and writes nothing when its bytes are already on disk.

### Lifecycle and fencing

Entering edit mode emits `file.edit` intent. Typing remains local. Cancelling
emits `cancelled`. Both routes emit `started` followed by exactly one of
`succeeded` or `failed`, with `details.mode` naming the route (`session` or
`workspace`). The workspace route carries no session identity. A refusal or a
disk-content conflict blocks the mutation, keeps the draft and emits `failed`.

From Save file until the save settles, the edit is locked: the editor is
read-only, and Discard, a new Edit, and a version-view toggle cannot cancel it.
Every begin, discard and completed save moves the edit generation, and every
new selection of a file moves the visit. A late open, refusal, success or
writer-choice result from an older generation or visit is dropped and never
publishes into another edit.

A session draft that needs a workspace save keeps its draft. It moves only on
the user's explicit `Save on disk instead`, which reopens the named file
through `workspace.begin_file_edit`. The file's exact text (its BOM compared
apart) must still equal the draft's baseline. The choice starts a new attempt
and asks for a new confirmation.
