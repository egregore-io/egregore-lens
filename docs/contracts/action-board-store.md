# Action Board store

Status: Implemented in source (backend storage and verbs); no UI yet.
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

## Change events

Track writes emit `action_items_changed` after commit with
`{kind: "track", change: "created" | "updated" | "reordered" | "deleted",
projectId, trackId?, trackIds?, clearedTaskCount?}`. Action item writes keep
their existing `{id, created | updated | deleted}` payloads. Failed writes emit
nothing.
