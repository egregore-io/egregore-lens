# Action Board store

Status: Implemented in source (backend storage, verbs and runtime types); no UI yet.
Owner: Action Board (Lens product state). Projects owns the `projects` rows a
track belongs to.
Registry: [00-index.md](./00-index.md) (row C37)

The Action Board keeps its product records in the Lens store, the SQLite file
`cache/ui-cache.sqlite3` opened by `lens.stores.scaffold_cache._connect_ui_cache_db`.
The same file holds `projects` and `action_items`, so a write that spans them
is one transaction.

## Storage class: non-rebuildable product data

The file name says "cache", but the Action Board tables (and `projects`,
`action_items`, `project_runtime_links`) are user data. Nothing can rebuild
them from another source. They must never be dropped, rebuilt, reset or moved,
and the file must never be treated as disposable. The session-cache cleanup
paths that delete rows from this file (`_delete_cached_scaffolds_sql`,
`session_admin._delete_session_ui`) touch only their own session tables.

## Migration rules

The store migrates on every connection
(`lens.stores.action_board_schema.ensure_action_board_schema`).

- Additive only: new tables and indexes, nullable added columns. Existing rows
  keep their ids and exact stored bytes. No backfill, no rewrite.
- Transactional: the whole step set runs in one `BEGIN IMMEDIATE` transaction
  and re-checks under that lock. A failure at any step rolls back every step
  and leaves the previous schema readable. The next open retries.
- Idempotent: when every object exists the check only reads `sqlite_master`
  and writes nothing.
- The connector does not enable foreign keys. Membership is validated in code
  inside each write transaction, never by FK declarations.

## Tracks

`action_tracks {id, project_id, name, summary, position, state, created_at,
updated_at}`. Timestamps are stored as REAL seconds and served as integer
milliseconds.

- A track belongs to exactly one existing project, checked inside the write.
- `name`: trimmed, 1 to 120 code points, no control characters. Names need not
  be unique. `summary`: up to 2000 code points, stored verbatim, newline and
  tab are the only control characters allowed.
- `state` is `active` or `archived` (a table CHECK as well as a code check).
- `position` orders tracks within a project. Create appends. At most 200
  tracks per project.

| Wire | Arguments | Result |
|---|---|---|
| `projects.action_tracks_list` | `{project_id?}` (omitted: every track) | `{tracks}` ordered by project, position |
| `projects.action_track_create` | `{project_id, name, summary?}` | `ActionTrack` |
| `projects.action_track_update` | `{id, name?, summary?, state?}` (omitted fields unchanged) | `ActionTrack` |
| `projects.action_tracks_reorder` | `{project_id, track_ids}`: every track of the project exactly once | `{tracks}` |
| `projects.action_track_delete` | `{id}` | `{id, project_id, cleared_task_count}` |

Reorder is atomic: any other list (missing, extra, duplicate or foreign id) is
refused and nothing is written. Delete never deletes tasks.

## The task's track

An action item may carry `trackId` (wire) mirrored in the nullable
`action_items.track_id` column (indexed). The list read uses `item_json`; both
are written together in one statement. `null` (or an empty string from a
caller) means no track. Items stored before the column existed keep their
exact bytes and read back with `trackId: null`. The existing project
convention is unchanged: `egregoreProjectId` is `""` on the wire and SQL
`NULL` in `project_id`.

The invariant is enforced in the same `BEGIN IMMEDIATE` write as the item:

- A track set on an item belongs to the item's project. An item with no
  project cannot have a track. A loose task (no project, no track) is valid.
- Moving an item to another project (including to no project) clears its
  track unless the same write names a track of the new project. A `trackId`
  equal to the stored one is an echo, not a request: the board sends whole
  items as patches, so an echoed old track never pins a moved item to the old
  project.
- An unknown or deleted track id, or a track of another project, is refused
  and nothing is written. Archived tracks may still be assigned.
- `projects.action_item_create` (an upsert by id) validates the given track
  against the given project.
- `projects.action_track_delete` makes the track's tasks track-less in the
  same transaction and reports how many (`cleared_task_count`). The tasks
  stay in their project. Rows of other tracks keep their exact bytes.

## Comment threads on a task

Local comment threads stored in Lens. Nothing here sends a message.

- `action_item_threads {id, task_id, number, title?, state: open|closed,
  created_at, closed_at?}`. `number` is the thread's ordinal in its task.
  `closed_at` is set exactly when the state is `closed` (a table CHECK).
- `action_item_thread_entries {id, thread_id, number, kind:
  note|ask|reply|system, author_type: user|agent, author_id, author_label,
  source: local_user|relay, relay_provider_id?, relay_message_id?, body,
  created_at}`. `number` is the entry's ordinal in its thread.
- `action_item_thread_receipts {id, entry_id, number, state:
  not_sent|accepted_by_bus|failed|unknown, target_json, provider_id?,
  message_id?, detail, recorded_at}`.

Entries are append-only: body and authorship never change. No verb edits or
deletes an entry, and a storage trigger refuses `UPDATE` on entries and
receipts.

Authorship provenance is stored with every entry. `local_user` entries are
always `author_type = user` and carry no relay ids. `relay` entries must carry
`relay_provider_id` and `relay_message_id` (unique together, for dedupe). The
table enforces both with CHECKs. Agent `reply` entries are this relay shape
only: no local verb can write one.

Delivery is never a rewrite of an entry. Each piece of delivery evidence is a
separate append-only receipt keyed to the entry, and the entry's `delivery`
is its latest receipt. `accepted_by_bus` requires the bus's `provider_id` and
`message_id`; `not_sent` cannot carry a message id; there is no `delivered`
state. Only local `note`/`ask` entries take receipts. A provider message id
belongs to one entry; recording an identical receipt again returns the stored
one. The recorder (`record_thread_entry_receipt`) is for the future relay
path and is deliberately not a wire verb.

| Wire | Arguments | Result |
|---|---|---|
| `projects.action_item_threads_list` | `{task_id, entry_limit? (1-100, 20), thread_limit? (1-50, 20), threads_before?}` | `{task_id, threads: [{thread, entries, entries_before}], threads_before}`: threads newest first, each with its newest entries oldest first |
| `projects.action_item_thread_entries_list` | `{thread_id, before?, limit? (1-200, 50)}` | `{thread_id, entries, before}`: the newest `limit` entries numbered below `before` |
| `projects.action_item_thread_open` | `{task_id, title?}` | `ActionItemThread` |
| `projects.action_item_thread_append` | `{thread_id, kind: note|ask|system, body, author?: {id, label}}` | `ActionItemThreadEntry` |
| `projects.action_item_thread_close` | `{thread_id}` | `ActionItemThread` |
| `projects.action_item_thread_reopen` | `{thread_id}` | `ActionItemThread` |

- Append refuses `reply`, unknown kinds and any extra field (an author
  `type`, a `source`, relay ids): the arguments forbid extras. The author
  defaults to `{id: "user", label: "User"}`.
- `note` and `ask` need an open thread; `system` may be appended to a closed
  one. Close and reopen are idempotent (no write, no event when unchanged).
- Bounds: body 1 to 8000 code points, not blank, plain text, newline and tab
  the only control characters allowed; title up to 200 code points, single
  line; author id up to 128 and label up to 120, single line.
- A thread's task never changes. Moving a task between projects or tracks
  never touches its threads, entries or receipts.

Deleting a task that has threads is refused (`ActionItemHasThreadsError`,
code `action_item_has_threads`, with the thread count) and nothing is deleted,
unless `projects.action_item_delete` is called with `delete_threads: true`.
Then the task's threads, entries and receipts are deleted with it in one
transaction. A task without threads deletes as before.

## Runtime contract

`LensActionItemsRuntime` (`src/runtime/LensRuntimeContract.ts`) exposes the
track verbs as `listTracks(project_id?)`, `createTrack(project_id, {name,
summary?})`, `updateTrack(id, {name?, summary?, state?})`,
`reorderTracks(project_id, track_ids)` and `deleteTrack(id)`, bound in
`tauriDomains.ts`. Omitted optional fields are not sent. List results always
carry a `tracks` array. `PersistedActionItem` and the board's `ActionItem`
carry an optional `trackId`; `normalizeActionItem` maps a missing, empty or
non-string value to `null` and leaves every other field as before.

The thread verbs are `listThreads(task_id, {entry_limit?, thread_limit?,
threads_before?})`, `listThreadEntries(thread_id, {before?, limit?})`,
`openThread(task_id, title?)`, `appendThreadEntry(thread_id, {kind, body,
author?})` (`kind` typed as `note | ask | system`), `closeThread(thread_id)`
and `reopenThread(thread_id)`. List results always carry arrays and a numeric
cursor or `null`. `delete(id, {delete_threads?})` sends the flag only when
given. Read types (`ActionItemThread`, `ActionItemThreadEntry`,
`ActionItemThreadEntryReceipt`, `ActionItemThreadsChangedPayload`) live in
`tauriDomains.ts` and `src/runtime/types/projects.ts`. No frontend listener
for `action_item_threads_changed` exists yet.

## Change events

Track writes emit `action_items_changed` after commit with
`{kind: "track", change: "created" | "updated" | "reordered" | "deleted",
projectId, trackId?, trackIds?, clearedTaskCount?}`. Action item writes keep
their existing `{id, created | updated | deleted}` payloads; a create with a
track adds `trackId`, and an update that changes the track adds
`{trackChanged: true, trackId, previousTrackId}`. Thread writes emit `action_item_threads_changed` after commit with `{taskId,
threadId, change: "opened" | "appended" | "closed" | "reopened" | "receipt",
entryId?}`. Deleting a task with its threads emits `action_items_changed`
`{id, deleted, threadsDeleted}` and `action_item_threads_changed` `{taskId,
threadId: null, change: "task_deleted", threadCount}`. Failed writes emit
nothing.
