# Action Board store

Optional actionItems capabilities: searchBoardItems (board.items_search) returns
ranked item IDs and passages within the requested scope; generateBoardReport
(board.report_generate) takes an explicit project or item request and returns
the saved report path and plain-language warnings. Only install these adapters
when supported. No capability means local search only and no generation control.

Status: Implemented in source (backend storage, verbs and runtime types) and
in the renderer's Action Board store (track cache and writers).
Owner: Action Board (Lens product state). Projects owns the `projects` rows a
track belongs to.
Registry: [00-index.md](./00-index.md) (row C37)

The Action Board keeps its product records in the Lens store, the SQLite file
`cache/ui-cache.sqlite3` opened by `lens.stores.scaffold_cache._connect_ui_cache_db`.
The same file holds `projects` and `action_items`, so a write that spans them
is one transaction.

## Ticket and general item commands

The [release commands](../lens-cmd.md) share the running Lens store. A
`T-<n>` alias identifies a row in either group. The stored
`metadata.workShape` determines which group accepts it. General items carry
`general`. Unmarked rows remain tickets. Updates preserve the discriminator
and refuse changes to it. Lists filter by shape and a mismatched target
returns a pointer to the appropriate command. Resolve stored endpoints before
deleting, grouping or changing associations, including when the caller
supplies only a document or link ID. Parent and child must share a shape
and project. General items may both be unassigned to a project.

* `lens-cmd projects ticket` owns ticket operations, including done-check and
  review. Explicit `list --status done` includes completed tickets without
  requiring `--all`. Ticket creation through CLI, MCP or the Projects
  service requires a nonblank title, a supported `metadata.ticketType`
  and an existing named project. Resolve names and IDs to the canonical
  project. Reject ambiguous or unknown names without creating a project.
  A subtask inherits the parent project and cannot have children. The
  `project` setter can repair legacy records. `link-work` adds an
  `implemented_in` branch or worktree link with the observed project and
  update timestamp as preconditions.
* `lens-cmd task-board` projects the bundled Action Board MCP schemas. The
  private socket operation `task_board.invoke` maps an allowlisted verb to
  the same `action_board__*` tool registry and permission checks. It forces
  `workShape: "general"` for item operations. Existing MCP item tools
  default to tickets and accept that selector for general work. Attention
  requests and resolutions have their own schemas. Lens uses the caller
  verified by the running Nexus. Check the caller with `nexus --json whoami`.

## Board item projection

For v4, the renderer reads board.items_list with projection "lens". Board
rows own lifecycle state. Legacy-only items and fields are projected by the
service, never merged or written a second time in the UI. This supersedes the
older projects.action_item CRUD examples below. Existing project track,
comment and update-history commands remain separate.

board.item_create takes the item and manual links together. Parent references
become hierarchy links in the same transaction. Subtasks determine grouping;
Story is not a ticket type. board.item_update is for edits, not Close.
board.item_delete returns the deleted id. Link removal requests suppression
only for automatic links. Removed and pruned links must not reappear.

Manual planning uses board.item_move_planning with a project and timestamp
fence; only Backlog and To do participate. board.todo_reorder takes ordered
ticket ids. board.item_start may park only the exact confirmed conflict id.
board.item_close checks the caller server-side: the operator can close from any
status; an agent refusal disables repeat Done submissions in the panel. Missing
capabilities never authorize a status patch. board.nudge_pause_get/set are
per agent, not per ticket. Inbox queuing is shown only on confirmed enqueue.

## Shared ticket deletion

Before switching to shared discussions the trusted host calls
`enable_shared_discussions` inside the Board cutover transaction. This durable
choice covers every writer even if no desktop is running. Both ticket tables
refuse reuse of a deleted ID. Only Undo can release the reservation.
Legacy deletion is unchanged before cutover.

Read the marker with `actionItems.sharedDiscussionsEnabled()` through
`board.shared_discussions_enabled`. The first committed switch publishes
`board.changed` for settings with `sharedDiscussions: true`. Reread on
refresh, resync and runtime changes. No client command sets this flag.

Use `actionItems.deleteWithUndo(id, options)` only with the shared host.
It requests `requireUndo` on `board.item_delete`. The host must retain the
original ticket or refuse. The returned `{id, deletion}` identifies one
deletion. Pass it to `actionItems.undoDelete` (`board.item_undo_delete`).
Undo returns `{restored: true, skippedLinks: string[]}`. A missing or changed
link does not prevent restoration. Each affected ticket appears once in
`skippedLinks` by its saved reference, falling back to its ID or the link ID
when no ticket is known. A link to another deleted ticket stays hidden
until both tickets have returned. The last ticket restored carries the pending
link in its own deletion record. Pending links do not count as skipped.
A retry returns the same result without replaying the snapshot over newer
edits. A later deletion returns `DELETED_AGAIN`. A conflicting ticket, parent
or track returns `CHANGED`, and an unknown deletion returns `NOT_FOUND`.
A missing parent includes `parentRef` when available. Undo never creates
a replacement ticket or renumbers the old one.

On the screen, the ticket detail asks `sharedDiscussionsEnabled()` at each Delete:

- True: it always asks "Delete T-n?", says how many comments are hidden, and
  then shows a notice with Undo for ten seconds, longer under the pointer or
  the focus. Undo shows the ticket again, and names links that did not return.
- False, or no such method: today's flow and words, without Undo.
- An error: `requireUndo` decides. Where the host refuses it, nothing was
  deleted and today's flow follows.

A switch announced by the refresh event (`sharedDiscussions: true`) takes down
an open question of the old flow.

## Storage class: non-rebuildable product data

The file name says "cache", but the Action Board tables (and `projects`,
`action_items`, `project_runtime_links`) are user data. Nothing can rebuild
them from another source. They must never be dropped, rebuilt, reset or moved,
and the file must never be treated as disposable. The session-cache cleanup
paths that delete rows from this file (`_delete_cached_scaffolds_sql`,
`session_admin._delete_session_ui`) touch only their own session tables.

## Migration rules

The store migrates on every connection
(`lens.stores.action_board_schema.ensure_action_board_schema`, using the
shared step engine `lens.stores.additive_schema`).

- Additive only: new tables and indexes, nullable added columns. Existing rows
  keep their ids and exact stored bytes. The one data step numbers rows that
  have no display alias yet (below); it writes only that new column.
- Transactional: the whole step set runs in one `BEGIN IMMEDIATE` transaction
  and re-checks under that lock. A failure at any step rolls back every step
  and leaves the previous schema readable. The next open retries.
- Idempotent: when every object exists the check only reads `sqlite_master`
  and writes nothing.
- The connector does not enable foreign keys. Membership is validated in code
  inside each write transaction, never by FK declarations.
- The one exception to "additive only" in this store is the ratified one-time
  C39 v1 → v2 reconstruction of `comment_entries` and
  `comment_entry_recipients` ([comment-threads.md](./comment-threads.md)); no
  other table is ever rebuilt.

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
refused and nothing is written. Delete never deletes tasks. Delete is refused
while any decision ([C43](./action-board-decisions.md)), in any state, names
the track (below); archiving is always available.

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
  and nothing is written. Archived tracks may still be assigned, to a task
  and to a new decision (C43) alike.
- `projects.action_item_create` (refused for an existing id, with no write and no event; see "Create never replaces") validates the given track
  against the given project.
- `projects.action_track_delete` makes the track's tasks track-less in the
  same transaction and reports how many (`cleared_task_count`). The tasks
  stay in their project. Rows of other tracks keep their exact bytes.
- A track that any decision names (C43, any state) is not deleted: the
  delete transaction checks this first, before any task is detached,
  anything is written or any event is sent, and refuses with "action track
  TR-<n> cannot be deleted: <k> decision refers / decisions refer to it;
  archive the track instead". Nothing detaches the decision and no history
  is invented for it; archiving the track stays available.

## Columns

The user's own board columns, project data keyed by **(project scope, column
id)**. `action_columns {project_scope, id, name, kind, colour, position,
created_at, updated_at}` (primary key `(project_scope, id)`, kind CHECK) and
`action_column_scopes {project_scope, fallback_id, updated_at}`. The scope is
a project id, or `""` for tickets with no project (their own set). Rules live
in `action_column_rules.py`; the verbs in `action_columns.py`.

- **Kind, not name.** `kind` is one of `not_started`, `active`, `waiting`,
  `review`, `done`, `dropped`. Lens meaning (open or done, progress, totals,
  digests) reads the kind, never the name. Done is not dropped. `waiting`
  alone never means waiting on Operator: Needs-you keeps its explicit human-wait
  signal, and the C43 open-decision count is not a blocked-ticket count.
- **Built-ins.** A scope with no stored rows reads the seven built-ins in
  board order, with fallback `todo`. The kinds are pinned by tests:
  `backlog`, `todo` not_started; `in_progress` active; `in_review` review;
  `blocked` waiting; `done` done; `cancelled` dropped. The first column
  write of a scope stores them and its fallback in the same transaction;
  there is no backfill.
- **Fallback.** Each scope has one fallback column id (default `todo`), always
  of kind `not_started`. It is a stored id, never "the first not-started
  column". It cannot be deleted or re-kinded until another column is the
  fallback. A new ticket created without a status takes it.
- **Stored status is never rewritten silently.**
  - `item_json.status` and the SQL `status` mirror hold the stored value.
  - Reading never coerces it, trims it or clips it. Only new values are
    bounded (by being a column id).
  - Identity is exact bytes: only a known column id or an explicit legacy
    alias, byte for byte, reads as a column (no trimming, no case folding).
  - A value that is not a column of the ticket's scope is served as its
    column: a legacy alias (`doing`, `review`, `staged`, `executing`) as the
    column it names, anything else as the scope's fallback. The stored value
    is exposed, byte for byte, as `statusRaw` (`null` when it is the served
    one).
  - An unrelated edit keeps the stored value. So does an echo of the SERVED
    value (the board sends whole items back).
  - The stored value of an unknown or legacy status, sent explicitly, is a
    request, refused like any unknown id.
- **Ticket writes** (create, update; the assistant and agents use the same
  verbs) accept only a column id of the ticket's scope, checked before any
  normalisation, inside the write transaction.
  - An unknown id, an alias or another scope's id is refused with "unknown
    column '…' for this board; choose one of: …", listing only that scope's
    ids.
  - `item_json`, the SQL `status` and `completed_at` mirrors change
    together.
  - Update merges the stored item with every key it holds, also ones this
    version does not know.
  - An omitted status is allowed (the stored one stays). An explicit
    `status: null` is an invalid column, and it refuses the WHOLE write:
    nothing else in that write (a title, say) is committed and no `updated`
    is emitted.
- **Create never replaces.** `action_item_create` with an existing id is
  refused inside the transaction, with no write and no event. A change to an
  existing ticket goes through update and its story, status and completion
  checks.
- **Completion follows the kind.**
  - Entering a `done` column stamps `completedAt`; a given time wins.
  - Moving between two `done` columns keeps it (never restamped).
  - Leaving `done` clears it. `dropped` is not done.
- **Project moves** resolve the ACTUAL stored id in the destination:
  - it is kept when it is a column there (exactly, or as a legacy alias);
  - else the column the ticket showed is used, when the destination has it;
  - else the destination's fallback.
  - When the column, its kind or the stored value changes (identical ids may
    carry different kinds in two scopes), the update event reports
    `statusChanged {from, to, fromKind, toKind, fromRaw?}` and the
    completion rule applies, leaving done included. `fromRaw` names a stored
    value that differed from the one shown.
- **One snapshot.** The item list reads tickets and the columns that serve
  them in one read transaction: a column write in between never mixes
  states.
- **Bounds.** Name: trimmed, 1 to 64 code points, no control characters.
  Colour: `""` or a project colour token (`red`, `orange`, `amber`,
  `green`, `blue`, `indigo`, `purple`, `pink`: `--lens-project-*`). At most 40 columns per
  scope. Ids are `col_<12 hex>`, generated and never reused.

Column administration is its own door: these verbs, used by the board UI.
Ticket verbs may set a ticket's column; they never administer columns, and
nothing enumerates other projects' columns for them.

| Wire | Arguments | Result |
|---|---|---|
| `projects.action_columns_list` | `{project_scope?}` | `{project_scope, columns, fallback_id}` |
| `projects.action_column_create` | `{project_scope?, name, kind, colour?}` (appended) | same |
| `projects.action_column_update` | `{project_scope?, id, name?, kind?, colour?}` | same |
| `projects.action_columns_reorder` | `{project_scope?, column_ids}`: every column exactly once | same |
| `projects.action_column_delete` | `{project_scope?, id, destination_id}` | same |
| `projects.action_column_set_fallback` | `{project_scope?, id}` (a not_started column) | same |

- An unknown project scope is refused ("project not found").
- **Re-kinding** a column applies the completion rule to its tickets in the
  same transaction.
- **Delete** moves the column's tickets (also those whose legacy alias reads
  as it) atomically to `destination_id`: another column of the same scope,
  required even when the column is empty. The completion rule applies.
  Positions are compacted, and a new column always goes after the last one.
- **Bulk writes own their fields.** Re-kind, delete and track clearing write
  only `status`, `completedAt`, `updatedAt` (or `trackId`) and their SQL
  mirrors. Every other stored byte of each item is kept.
- Any refusal writes nothing and emits nothing.
- After commit, every write emits `action_items_changed` with `{kind:
  "column", change: "created" | "updated" | "reordered" | "deleted" |
  "fallback", projectScope, columnId?, columnIds?, destinationId?,
  movedTaskCount?, rewrittenTaskCount?}` (C38: every listener re-reads).

**Renderer.**
- **One core cache, keyed by visit and scope** (`src/stores/actionColumns`),
  exposed through the host (`useActionColumns`, `useActionColumnScopes`,
  `actionItemKind`, `knownActionItemKind`, `actionColumnsState`, ...), so
  the Action Board and the Projects dashboard read the same columns.
  - A visit is one runtime installation (`lensRuntimeVisit()`, a new one on
    every `installLensRuntime`, the same runtime installed again included:
    A to B to A is three visits; board split (a), Reviewer 2026-11-24).
  - Only the current visit's entries show. A retired visit's late answer,
    read or write, publishes nothing and starts nothing (no deferred re-read,
    no further write); a write from a retired visit is not sent.
  - A column's menu, rename field, delete confirmation and add form belong
    to the visit they were opened on: after a switch they are closed, never
    carried to the next runtime even with the same project and column ids,
    and only a fresh one acts there.
  - Each scope is `loaded`, `pending` (the built-ins stand in provisionally)
    or `unavailable` (the read failed: nothing stands in as authoritative).
  - A ticket whose column is unknown (not read, or unreadable) is shown
    "Unplaced", never as a built-in. A project board whose columns are
    unavailable says so and offers no administration.
  - Operations are numbered when sent: an answer (success or failure) never replaces a later
    operation's answer, and a read issued while a write was in flight is
    not shown (it may predate that commit): its failure is ignored, and if it
    carried data the scope is read again once the writes settle, so an
    external change is not lost even when the write is refused. A refused
    write changes nothing and invents no authority.
  - A failed refresh keeps the same runtime's last answer for display but
    takes its authority (state `unavailable`: no administration). A runtime
    without a columns door shows nothing of a former runtime.
  - Every consumer reads the scopes it shows: boards, lists, the filters, the
    rail counts and the assistant (all the project scopes). Retained scopes
    are re-read on each Action Board change through the store's one listener.
  - Administration publishes the backend's answer; a refusal is shown on the
    board.
- **A project board** (a project tab, or "No project" for scope `""`) shows
  its own columns in order and administers them on the board:
  - the column menu renames in place, sets the kind and the colour, moves
    the column left or right, makes a not-started column the start column,
    and deletes it, asking where its tickets go;
  - the board's ONLY done-kind column asks first before it is deleted or
    given another kind ("The only Done column: without it, Mark done is
    unavailable.", then Delete anyway or Change kind, or Cancel); nothing
    else is re-kinded or chosen in its place;
  - Add column sits beside the scrolling columns (never past their visible
    edge) at every width and takes a name and a kind;
  - an empty column is drawn as a strip and opens as the drop target while
    a card is dragged over it; a drop there lands whether the pointer is
    held or released at once (columns accept dragenter as well as
    dragover, and a dragleave whose pointer is still inside the column is
    a move within it);
  - a strip being renamed, or showing its delete or change-kind panel,
    opens in place the same way (the page's spare width), so its field
    and panels fit it, never over the next column;
  - once a dropped card is in its column, that column's page is scrolled
    into view if the column is out of it (a filled column can fall to the
    next page at a narrow width).
- **The global board** keeps the built-in columns. A ticket shows in its own
  id when that is a built-in column of the same kind, else in the built-in
  column of its kind. A drop there moves the ticket to that id when its
  board has it with that kind, else to its board's first column of the
  kind; with neither, nothing moves and the board says why.
- **Status everywhere follows the ticket's own board.** The status chip and
  the detail's Status field offer the ticket's board's columns. Done and
  Reopen go to its first done column and its start column. Rings and dots
  draw the column's kind. Counts read kinds: open or done, progress, the
  rail, the widget, the Projects dashboard and the concierge digest.
- **Owner and generation on every awaited reply.**
  - A board write goes to the action-items door of the runtime current when
    it starts (its owner).
  - The reply is applied only while that owner is still current, and only
    when no later write of the same item, to the same owner, was applied
    first. This covers create, update, delete and the item list read.
  - A reply from a replaced runtime is never cached. Under a new owner the
    list is read again.
  - Column operations are ordered per runtime and scope (above).
- **A capture is owned by its runtime.**
  - An assistant capture writes only to the owner current when it started,
    and stops before any further write once Lens switches.
  - A capture that stops part way names its committed prefix. Resubmitting
    the same text sends only the unresolved remainder, so an accepted ticket
    is never created twice. Nothing is cached or opened for a retired
    runtime.
- **The assistant** is given each project's id and name (no board columns: the enrichment is omitted). Its
  tickets go through the store's create door one by one:
  - an absent status is sent absent, so the store applies the project's own
    start column;
  - an explicit status is sent exactly as written (no alias is guessed), and
    one that a read board lacks is reported before sending;
  - a refusal leaves no ticket, keeps the capture open and shows the store's
    message.

## Count in metrics and Ideas (redesign iteration 2)

Rulings of 2 Dec 2026 (Operator): Later is out of every count and lives in Ideas;
the user's own columns carry a "Count in metrics" switch.

- **The column flag.** `action_columns.counts_in_metrics INTEGER` (additive,
  nullable). `NULL` (every row stored before the flag) and `1` are counted;
  `0` is not. Served as `ActionColumn.counts_in_metrics: bool` (default
  `true`; a built-in scope reads `true`). `action_column_create` and
  `action_column_update` take an optional `counts_in_metrics: bool`; other
  edits keep it; an update that changes it reports `countsInMetrics` in its
  `{kind: "column", change: "updated"}` event. Turning it off never moves or
  hides a ticket: the column and its tickets stay on the board, marked "not
  counted".
- **Ideas.** `ActionItem.idea: bool` (in `item_json`, default `false`). An
  idea is a record like any ticket (it keeps its id, alias, updates and
  discussion), off every board view (List, Board, Calendar) and out of every
  count until it is promoted. Rules, checked in the write transaction:
  - an idea has no story: creating one with a parent is refused; moving a
    subtask into Ideas detaches it in the same write (an echoed parent, as
    the board sends whole items, is not a request; naming another parent is
    refused);
  - a story with subtasks cannot move into Ideas (detach or move them first);
  - an idea cannot be a parent (adding a subtask under it is refused).
  Promote is one update: `{idea: false, kind, status}` (a column of the
  idea's board). Discard is the ordinary delete.
- **The one counting rule.** `countsInMetrics(item)` in
  `src/stores/actionColumns/actionColumns.ts`: false when the ticket is in
  Ideas or its column has the flag off; a column not read yet, or an id the
  board lacks, counts (nothing is invented). `countedActionItems(items, all)`
  applies it after the subtask rule (stories and standalone tickets only), so
  every aggregate that already counted through it obeys it alike: the board
  header, the quick pills ("All" by `countedActionItems`; Needs you, In
  review, Blocked and Stale skip uncounted tickets and a pill filter never
  shows one), the scope rail's counts, the Overview panel's rows and the
  dashboard widget. The Control Center Overview and the 24-hour report read
  the same helper.

## Stories and subtasks

A board card is a user story; the slices it is delivered in are its
subtasks. The one discriminator is `parent_id` (in `item_json` and the SQL
`parent_id` mirror), one level deep. Checked in code inside every write
transaction (create, update, delete; the board, the assistant and agents use
the same verbs):

- **The parent.** It is an existing ticket of the same project (both with no
  project is the same scope). It is never the ticket itself and never itself
  a subtask. A ticket that has subtasks never becomes one, so there is no
  cycle and no grandchild.
- **An unchanged `parent_id` is an echo.** It is never re-validated, and an
  unrelated edit never rewrites a stored edge (a legacy edge that breaks the
  rules stays as stored until a write changes it). The echo is compared as
  sent, byte for byte, before anything interprets it: a whole-item edit
  echoing a stored parent id with surrounding spaces keeps that edge exactly
  and emits no `parentChanged`.
- **Moves.** A story with subtasks cannot move to another project; its
  subtasks are moved or detached first. A subtask moved to another project
  is detached, unless the same write names a valid parent there. The update
  event reports `parentChanged {parentId, previousParentId, detached?}`.
- **Delete.** A story with subtasks cannot be deleted until they are
  detached or moved. There is no implicit cascade. T-refs, ids, decisions and
  comment threads are untouched.
- **No empty-story state.** A childless top-level ticket is simply
  standalone, with Add subtask available. Progress is derived for display:
  done out of not-dropped subtasks. It reads "all dropped" when every
  subtask is dropped, and shows nothing without subtasks. It never completes
  the story or grants execution.
- **Counting.** Project List group and Kanban column counts include each matching
  ticket once, including subtasks. Project rollups and the concierge digest count
  stories and standalone tickets in their open and in-progress totals. The
  project board's Needs you count includes a nonterminal subtask assigned to
  the person, or one with an open discussion explicitly awaiting their reply.
  The concierge digest counts a subtask with the explicit human-wait signal
  (`metadata.waiting_on = "user"`) in its waiting total.

**Renderer.**
- **Project List, Kanban, and Overview.** Each matching ticket has its own
  row or card, including a subtask whose parent is filtered out. Grouping
  reads the ticket's own status, assignee, or priority. A subtask's parent
  reference opens that parent in the right rail. Terminal status groups start
  folded. The Overview shows a story's subtask progress and open discussion
  count beside the title.
- **Global board.** Its list and Kanban continue to group subtasks under
  their story and show progress as done out of non-dropped subtasks.
  Filtering for a subtask reveals it under the parent. A ticket with no
  parent on the board appears independently.
- **Add subtask** is on any top-level card. It creates the subtask in the
  story's project, in the column the store starts new tickets in (no status
  is sent). It is sent at once through the create door of the visit the
  person acted on, never queued for whichever runtime is current later; it
  shows once the store accepted it, and a refusal leaves no row and is shown
  on the board (board split (a), Reviewer 2026-11-24).
- **Manual planning (O10).** Only Backlog ↔ To do moves are permitted;
  each column must still be not-started. Parents follow subtasks. Close and
  Reopen remain explicit lifecycle operations, not drag destinations.
  Ticket detail status menus, including the pop-out, share the row menu’s
  Close… and Reopen commands. Only eligible planning moves appear alongside
  those commands. Closing the window never changes ticket status.
  Even without a Ready column, Close uses board.item_close with expectedProjectId
  and expectedUpdatedAt. A refusal never falls back to a status patch.
  Start and Resume require an assigned agent, turnover criteria and, for UI
  work, an approved mock-up version. Start and Pause use board.item_start
  and board.item_pause with server-derived identity. Only an explicit
  confirmation may resubmit with the exact conflicting parkCurrentItemId.
  Board and List filters are saved separately per scope via extension
  storage, phone-scoped on mobile. Ideas never contribute to ticket counts.
  List sorting applies within groups. Decision-tagged items only appear
  with an explicit decision type filter; C43 decisions stay separate.
  Both card layouts read reviewer identity and HOLD summaries from the
  active review projection, never an inferred count or per-card query.
- **Moving a ticket to another column** is a status
  write through the update door of the visit the person acted on: the ticket
  moves once the store accepted it; a refusal (a column the board no longer
  has) leaves it where it was and is shown on the board. The assistant's
  capture (its batch and its retry remainder) belongs to its visit end to
  end: a plan answering after a switch creates nothing, and a remainder is
  retried only on the same visit AND the same board scope (the same project,
  on the global board too). A capture starts at its submit as a NEW
  text-only request: it never carries another visit's assistant session,
  messages or projects. The plan prompt carries no board columns (the column
  enrichment is omitted). The planner checks its visit after every await,
  including inside its helpers (the session creation, a refused send and its
  fallback): a fence, not planner isolation.
- **One intent, one dispatch** (board feature successor, Reviewer 2026-11-24).
  - **The intent.** Every board write a person makes carries an *intent*:
    `{visit, project scope, target (ticket or column id), columns}`
    (`captureBoardIntent`, core, via the host).
  - **Opened controls.** An OPENED control takes its intent ONCE, when it
    opens, and holds it through every rerender; it is never rebuilt from
    later props. This covers a status menu (card, Overview card, detail), a
    drag (taken when it starts), the detail's edit form (and its Delete and
    the Delete-with-threads confirmation), Add subtask, and the column menus
    and forms.
  - **The dispatch.** A write is sent only through `dispatchBoardGesture`.
    It refuses unless all of these still hold:
    - the intent's visit is current;
    - the scope is still the one shown;
    - the scope's columns are still authoritative when the write needs them;
    - the target, resolved NOW against the opening intent (`currentScope`),
      is still in the same project and on the board.

    Only then does it take the writer. A stale control closes or refuses
    ("This task moved to another project since this was opened"). Fresh
    controls on the destination work.
  - **No writer at the click.** No control takes a writer when it is clicked
    or submitted.
  - **Refusals.** A refusal is said where the gesture was made, and only
    while its intent is current: a reply or refusal of A is never shown on
    B. An assistant capture starts at its submit (it carries no displayed
    ticket).
  - **Replies.** The store applies every write's reply only on the visit the
    write was SENT on (given, or current at the send).
- **"Done" is a kind, for readers and writers.**
  - **Writers.** Mark done, the dashboard's checkbox, the coding panel's
    ticket completion and the plan-comment sync all go to the ticket's
    board's column of the `done` kind, read from its loaded columns, never
    the literal id `done`. With no such column (or its columns not read),
    the gesture is refused and says so (the dashboard in its own line),
    before any side effect.
  - **Semantic gestures resolve at dispatch.** A list or outline row's Mark
    done and Reopen resolve where they go (the done-kind column, the
    fallback column) from the board's columns as they are at the click,
    never from the render. A gesture whose meaning changed since the row
    was drawn (its column became done-kind, or stopped being so) is refused
    with its reason. A drag or a status menu names its column explicitly:
    that is the person's own choice and is sent as chosen.
  - **The coding panel.** Its ticket completion goes to the done-kind
    column, resolved before any side effect. Right before the board write it
    checks again that the ticket is still in that project and that the column
    is still of the done kind; otherwise the board is not written. The panel's
    own view can be stale, so the write ASSERTS that project too
    (`expected_project_id`, below): a ticket another window already moved is
    refused by the store, and the panel says it moved. Its task_list mirror
    (add, complete, best-effort removal) is the base behaviour and is NOT
    part of this contract: parsing the real scaffold result and
    visit-fencing the panel's status are a separate story. It never retries
    an add. Each ticket's board is its own scope ("" for a ticket with no
    project).
  - **The plan-comment sync.** It creates and reopens in the board's fallback
    column, closes into its done-kind column, skips a ticket already
    done-kind, and writes nothing when the columns are not read. It writes
    nothing to a ticket that is on another project, nothing once its
    project or visit is gone, and every update ASSERTS its project: the
    store checks `expected_project_id` inside its write transaction (below),
    so a ticket moved after the sync's read is refused there, and that reads
    as "moved", not a failure. What it writes (or whether it writes at all:
    reopen, refresh, close, skip; the fallback and done-kind columns) is
    decided from the LATEST ticket and the columns' kinds after its FINAL
    await, never carried over from an earlier read.
  - **Readers.** Rings and dots draw the KIND: a built-in id keeps its own
    stage only while its column keeps the built-in's kind. Waiting and
    dropped are read by kind too, never by the literal ids `blocked` or
    `cancelled`. A missing or unrecognised local status is kept as it is
    (never an invented `todo`) until the scope's columns resolve it.
  - **The dashboard's optimistic tick.** It is keyed by the visit it was made
    on, and cleared when its write settles after Lens moved on.
- **The update door's expected project.** `projects.action_item_update` takes
  an optional `expected_project_id`, for project-scoped automations.
  - Given: the update is refused with `action_item_project_mismatch` unless
    the stored item's project is exactly that id ("" for no project). The
    check is made inside the write transaction, before any mutation or
    event, and the refusal names neither project.
  - Omitted: the door is unchanged. The board's own writes (the dashboard's
    two-argument call included) do not send it.
- **A delete takes its place in the write order.** A delete's reply counts
  only on the exact visit it was sent on, and only if no later write of the
  ticket was applied meanwhile. Then, and only then, it supersedes every
  write sent BEFORE it (a late move reply never puts the ticket back) and
  the row leaves the cache. A stale reply (an A1 reply on A2, or one that
  arrives after a same-id recreation) changes nothing. A genuine same-id
  recreation and its edits apply (wiki tickets use deterministic ids).
- **Counting** goes through `countedActionItems` (core, via the host): the
  rail, the Overview widget and stats, and the dashboard's open and working
  counts. The dashboard's Needs-you takes a subtask only for
  `waiting_on: "user"`. The project status digest's sample rows carry each
  ticket's column `kind` beside its `status` id (a custom column's id says
  nothing on its own).

## Kinds and Group into a story (redesign iteration 2)

Ruling 2 (Operator, 2 Dec 2026): epic, story and ticket are one record with a
kind. There is no story table.

- **Kind.** `ActionItem.kind` is `epic`, `story` or `ticket` (in `item_json`;
  a row from before the field, or any other value, reads `ticket`). An
  explicit unknown kind on create or update is refused. Every kind has the
  same core (column, owner, discussion, links, subtasks by `parent_id`, one
  level, as above).
- **What holds subtasks.** For grouping and progress a record is a story when
  its kind is `story` or `epic`, or when it has subtasks on the board (an
  older parent ticket). Progress for Group by Stories (C-105): subtasks in a
  review or done column, out of those not dropped.
- **Group into a story** (C-107): `projects.action_items_group_into_story
  {project_id, title, item_ids, status?}` → `{story, items}`, bound as
  `actionItems.groupIntoStory` (optional on the runtime: a runtime without it
  refuses in the board with nothing sent). One write transaction creates a
  record of kind `story` (title 1 to 300 characters, the given column of the
  project's board or its start column) and sets each picked ticket's
  `parent_id` to it. Each ticket keeps its id, alias, column, updates and
  discussion. Refused as a whole, writing and sending nothing, when no ticket
  or a repeated one is given, or a ticket is missing, of another project, in
  Ideas, a story or epic, or has subtasks of its own. It is fenced against
  the snapshot the person picked from: `expected_updated_at {id: updatedAt}`
  refuses a ticket changed since (a repeat submit included), and a ticket
  already in a story is refused unless `expected_parent_ids {id: parent}`
  names that story as explicit intent. A repeat therefore never makes a
  second story or moves tickets out of the first. Each re-parented ticket's
  `updatedAt` follows the store's monotonic rule, `max(now, previous + 1)`.
  The board sends one create at a time (a repeat while one is in flight
  sends nothing). On commit it emits one
  `action_items_changed {id: <story>, created: true, grouped: [ids]}`. The
  renderer store applies the answer only on the visit it was sent on
  (`groupActionBoardItemsIntoStory`).

## Comment threads on tasks

Discussions about a task are core [comment threads](./comment-threads.md)
with a `task` subject, not Action Board tables. Deleting a task that has
comment threads is refused with the thread count unless
`projects.action_item_delete` is called with `delete_threads: true`, which
deletes those threads with the task in one transaction.

## Updates on tasks

A ticket's progress log lives in `action_item_updates` (apart from Discussion),
additively created by `ensure_action_board_schema` with indexes
`idx_action_item_updates_item_created (item_id, created_at DESC)` and partial
unique index `idx_action_item_updates_bus_message_id (bus_message_id) WHERE
bus_message_id IS NOT NULL`.

- **Columns**: `id`, `item_id`, `kind`, `body`, `findings_json`, `author`,
  `source`, `auto`, `created_at` (REAL seconds, served as epoch ms),
  `bus_message_id`.
- **Kinds**: manual allowlist `started | sent_to_review | held | passed |
  shipped | blocked | note`; automatic allowlist `status_change |
  assignee_change`.
- **Bounds**: `body` is a trimmed single line of 1..500 chars with no control
  characters. `findings` is accepted only when `kind == "held"`, at most 10
  trimmed single-line entries of 1..200 chars each. `source` is
  `ui | cli | bus | auto`. At most 500 updates per ticket
  (`MAX_UPDATES_PER_ITEM = 500`; manual/bus inserts fail closed at the cap,
  while automatic status/assignee transitions still commit without appending
  past the cap). The two notes the build queue writes for a run
  (`uncounted_notes.py`) neither count nor are refused by a full ticket: a build
  waits for the first of them. `projects.action_item_updates_list` is explicitly bounded by
  `LIMIT` to at most 200 newest rows (`MAX_LIST_UPDATES = 200`).
- **Atomic auto-entries**: inside `projects.action_item_update`'s `BEGIN
  IMMEDIATE` transaction, whenever the served `status` changes or
  `assignee.id` changes, the store inserts an automatic update (`auto=1`,
  `source="auto"`, `kind="status_change"` or `"assignee_change"`). No-op
  updates (unchanged status/assignee) write no auto-entry; rolled-back updates
  commit nothing. Deleting a ticket deletes its `action_item_updates` rows in
  the same transaction.
- **Batch projection (zero N+1)**: `projects.action_items_list` and
  `projects.action_item_update` project `latestUpdate` (`{id, kind, body,
  author, auto, createdAt} | null`) and `updateCount` (`number`) onto each
  `ActionItem` in one read snapshot. Neither field is stored in `item_json`.
- **Wire commands**:
  - `projects.action_item_updates_list {item_id}` -> `{updates}` newest first
    (`ORDER BY created_at DESC, rowid DESC`).
  - `projects.action_item_update_add {item_id, body, kind?, findings?, author?,
    source?, bus_message_id?}` -> `ActionItemUpdate`, emitting
    `action_items_changed`.
- **Local agent CLI**: `src-tauri/src-python/lens/domains/projects/lens_update.py`
  (`python3 -I lens_update.py [--home DIR] [--who NAME] update T-n "text"
  [--kind ...] [--finding ...]...` and `list T-n`).
- **Nexus bus receiver (`ticket-update` envelope)**:
  ```json
  {"type":"ticket-update","source":"action-board","v":1,"ticket":"","kind":"sent_to_review","body":"...","findings":["..."]}
  ```
  - **Dedicated quiet channel (`ticket-updates`)**: ticket updates MUST be
    posted to the dedicated Nexus channel/thread `ticket-updates`
    (`sys.message.thread.ticket-updates`), NEVER via operator DMs. Lens's Nexus
    plugin subscribes to `sys.message.thread.ticket-updates` automatically via
    `_BUS_TOPICS` when the fleet reader starts (replaying the gateway ring via
    `afterSeq: 0`), and fetches the newest bounded page (50 entries) on
    lightweight push notifications. Inbound `ticket-update` envelopes arriving
    via DMs or any other channel/thread are rejected/ignored at both the Nexus
    plugin and `file_ticket_update` (`channel == "ticket-updates"` required).
  - **Quiet suppression (no unread marks, notifications, or inbox items)**:
    live `ticket-updates` bus events are consumed internally and never emitted
    on `nexus:fleet` (`FLEET_EVENT`); `nexus.rail_unread` always reports
    `state: "read"` for `ticket-updates` without fetching history;
    `NexusStore.applyBusEvent` ignores `ticket-updates`; and `laneInbox`
    suppresses `ticket-updates` deliveries from entering any agent's lane inbox.
  - **Proved-identity attribution**: `author` is stamped STRICTLY from the
    sending agent's proved bus identity (`from`/`sender` from bus metadata),
    NEVER from any `author`/`who` field inside the JSON body.
  - **Project-link authorization**: the target ticket MUST belong to a project
    (`project_id` non-empty) AND the proved sender MUST have a current
    `project_runtime_links` row for that `project_id` matching `kind`,
    `source`, `target_id` (proved sender), and `(provider_id, integration_id)`
    (or legacy NULL pair), mirroring `file_thread_reply`. Unprojected tickets,
    unlinked senders, cross-project senders, and provider/integration
    mismatches fail closed with no row inserted.
  - **Idempotency**: deduplicated by `bus_message_id` (unique partial index) so
    re-deliveries or history re-syncs never create duplicates.
  - **Fail closed**: malformed JSON, wrong `type`/`source`/`v`, invalid or auto
    `kind`, `findings` on non-`held`, unknown or unprojected `ticket`,
    unauthorized sender, wrong channel/DM, per-ticket cap reached, or missing
    proved identity are ignored and logged without crashing the bus listener.
  - Requires no Nexus daemon changes.

## Display aliases

Every record keeps its immutable opaque primary `id`. Tasks and tracks also
get a readable display alias, `T-<n>` and `TR-<n>` (`ref` on the wire), for a
person or agent to type; decisions get `D-<n>` from their own `decision`
counter (C43; no backfill, the column is NOT NULL from the start). Aliases
are unique within this Lens data root only.

- `n` comes from a dedicated counter row (`ref_counters`, one per kind),
  allocated inside the write transaction that inserts the record. It is never
  derived from `COUNT`/`MAX`, never changed and never recycled after a delete.
- Stored in the nullable `ref_number` columns (unique indexes) of
  `action_items` and `action_tracks`, never in `item_json`. A `ref` sent by a
  caller is ignored. A create never reaches an existing row (it is refused), so a number never changes.
- Rows that exist without a number (stored before the column, or by older
  code) are numbered by the migration in `(created_at, id)` order, so two
  copies of the same store number identically. This writes only
  `ref_number`; `item_json` and every other column keep their bytes.
- `projects.ref_lookup {ref}` resolves an exact alias (case-sensitive, no
  trimming, at most 64 characters) to `{ref, kind: "task" | "track", task? ,
  track?}`, and a `D-<n>` alias to `{ref, kind: "decision", decision}`
  (C43). A malformed alias is refused as invalid ("invalid reference:
  expected T-<n>, TR-<n>, TH-<n>, TH-<n>#<m> or D-<n>"); an unknown or
  deleted one is "reference not found".

## Runtime contract

`LensActionItemsRuntime` (`src/runtime/LensRuntimeContract.ts`) exposes the
track verbs as `listTracks(project_id?)`, `createTrack(project_id, {name,
summary?})`, `updateTrack(id, {name?, summary?, state?})`,
`reorderTracks(project_id, track_ids)` and `deleteTrack(id)`, bound in
`tauriDomains.ts`. Omitted optional fields are not sent. List results always
carry a `tracks` array. `PersistedActionItem` and the board's `ActionItem`
carry an optional `trackId`; `normalizeActionItem` maps a missing, empty or
non-string value to `null` and leaves every other field as before.
`PersistedActionItem.ref`, `ActionTrack.ref` and the board's `ActionItem.ref`
carry the display alias (`normalizeActionItem` maps a missing one to `null`),
and `projects.lookupRef(ref)` binds `projects.ref_lookup`.

## Renderer store

The Action Board store (`actionBoardStore.ts`, [C38](./action-board-cache-events.md))
caches every project's tracks from one `listTracks()` read under
`tracks:cache:v1`, beside the items, and re-reads them on every
`action_items_changed` while subscribed. `createActionBoardTrack`,
`updateActionBoardTrack`, `reorderActionBoardTracks` and
`deleteActionBoardTrack` (and `useActionBoardTracks()`, bound to the
runtime's `actionItems`) resolve with exactly what the backend returned and
put it in the cache, or reject with the backend's error and leave the cache
as it was. Deleting a track also drops it from the cached items at once.

The runtime is read only by the React hook `useActionBoardTracks` (as
Projects does), never by the store's plain functions or at module load. Each
writer receives the hook's captured `actionItems` for its one operation; a
read captures the source bound by the current subscribers. With no runtime
the hook reports `unavailable` and its writers reject; a read with no source
bound marks the tracks `stale` ("Tracks are not available in this window.");
absence is never reported as current tracks or a successful write. The
cache and status belong to the bound source's generation (bumped when the
source changes, to another runtime or to none): a read or write that started
under a replaced source publishes nothing, success or failure, into the
replacement's cache or status; a dropped read asks the current source to read
again. A late write still resolves with the backend's outcome, is never
turned into a failure, and is never retried. Updates of one track (and, in the item store,
writes of one item) enter the cache in the order they were sent: a late
answer to an older update never puts an older row back, and is still
returned to its caller as it was. On the
board, every answer from a track write is bound to the project shown when
it started and is dropped once another project is shown, so a late answer
never changes the route, the notice or the error.

## Board surface

With a project selected, the Action Board shows that project's tracks as
tabs (`ActionBoardTracks.tsx`): Overview, each active track in stored order
(an archived track only while it is the open tab), No track, All tasks. The
tab is the restorable route param `track` (`overview`, a track id, `none`,
`all`); the default is All tasks, the board as before tracks, and an unknown
or deleted track falls back to it. A track tab shows its name, `TR-<n>`
alias, progress (done over its tasks; cancelled tasks count in neither), its
summary (edited as the user's own draft: a refresh never writes over it) and
its tasks in the List, Board and Calendar views. Overview lists active
tracks with summary and progress, the No track count and the archived tracks
(folded). Add track, rename, archive, restore, move up or down (sent as one
full reorder: active tracks in the new order, then archived ones), and
delete behind a confirmation that names the task count; the notice after a
delete uses the backend's `cleared_task_count`. Every refusal is shown with
the backend's message. The summary editor, rename and Add track are
fenced by visit: every opening gets a new id that is never reset, so Cancel
and reopen never reuse one. An answer acts only on the visit that submitted
it and only if it was that visit's newest submit: it closes the editor if no
edit came after it, else the summary keeps the user's text over the saved
value. An earlier visit's or an older submit's answer, accepted or refused,
neither closes, clears, re-bases nor reports into the editor. A board with no project selected reads no tracks, except in the Projects view (below).

Task detail opens in reading mode on the global board, project tab and
Overview panel. It shows the copyable task ref, title, editable status chip,
plain-text description and [discussion](./comment-threads-ui.md). Commenting
and changing status are independent of Edit. Edit opens Details, Planning,
Links and More tabs. Save applies field changes, Cancel discards them, and
More contains Delete with its existing thread confirmation. In a project
list or board, the row or card supplies the task title and its copyable ref. The expanded detail
and edit form grow to their content. Edit starts at the top of the form,
hides the discussion while retaining unsent comments, and keeps Save and
Cancel at the visible bottom edge of the form.

In Planning, a Track field offers only the tracks of the draft's project
(active ones, and the current one if archived), allows No track, and is
disabled with no project; choosing another project clears the track, as the
backend does; a refused save shows the backend's message. The `T-<n>` alias
is copyable in standalone detail headers, list rows and board cards. An inline
expansion shares its row’s ref. Copying it keeps the row’s current open state. Deleting a task that has comment threads asks
first (see [C38](./action-board-cache-events.md)).

Loose tasks: the filter `noproject` ("No project" in the rail) lists every
task without a project id, including one that carries only a project name.
Such a task used to appear in neither the inbox (which excludes any project
name) nor a project board; stored data is not rewritten.

Project match: with a project id in the route, the id decides. A task of that
project is listed and counted whatever display name it still carries (a
task keeps its old `project` label after the project is renamed); a task
without a project id is not (No project keeps it). Only a route without an
id matches by the stored name, as before.

## Board instances (the global surface and project tabs)

The board can be mounted more than once: the global surface (main region)
and a project page's Action Board tab ([C35](./project-runtime-link-port.md)
"Project view"). Both are the same components (`ActionBoard`,
`ActionBoardControls`, `ActionBoardDetailPanel` in `ActionBoardSurface.tsx`);
an instance differs only in where its UI state lives.

- **Global surface.** Unchanged and byte-compatible: its route is the pane's
  restorable params, its selection is the `selected` key
  (`globalActionBoardSelection`), its detail is the
  `action-board-detail` companion in the right region, and it still closes
  the right slot on open unless a detail was requested.
- **Project tab.** The project owns an in-memory route and ticket selection in
  `projectTabBoardScope`. Revisiting the tab restores its view, search, track
  and grouping. List and Kanban share the current quick filter and tag, type,
  priority and assignee filters. A second click clears the active quick filter.
  Each ticket appears under its own status, assignee or priority. A subtask's
  parent crumb opens the parent in the rail. The global board and the Overview
  maintain their own selections.
- **Creation.** New opens the registered `action-board-new` right-rail surface
  with the project and selected track. Create writes the form through the
  Action Board store and opens the saved ticket in the rail. New and the
  detail owner picker both store a linked agent as a user with its displayed
  name as the ticket owner ID. New also offers existing project owners,
  retaining their stored user, profile or squad type. Cancel discards
  the form. A status group's or Kanban column's quick add writes directly to
  that column through the same store. The centre keeps showing the board
  during creation and ticket navigation.
- **Overview panel.** A card in the project page's Overview Action Board
  panel opens its ticket in the right rail (C35 "Ticket activation"), using the panel's own in-memory
  selection per project (`projectPanelSelection`): nothing is stored, and
  it never reads or writes the tab's scope or the `selected` key, nor do
  they move it. The Overview widget uses a compact list. Open board selects the
  project's Action Board tab with its ticket, where the user can switch
  views.
- **Data** is shared: every instance reads the one item and track cache
  under the store's one window listener (C38).

## Projects view

**Retired from the board (redesign iteration 2, C-094).** The board's views
are List, Board and Calendar (and Ideas, the uncounted place); Projects
Center is the separate destination for every project. An old `view=projects`
route opens the List. The outline and projects-source modules below are kept
(with their tests) for reuse; the view component and its seat are gone. The
project board's one toolbar (C-095) holds search, the quick pills (All with
its count, Need you, In review, Blocked, Stale) and one Filter menu, the Ideas
door, List / Board / Calendar, the List's grouping (Status, Stories, Owner,
Priority) and New ticket.

What follows describes the view as it was. The fourth view (`view=projects`,
a restorable route value like `list`, `kanban` and `calendar`) was one outline over every project
(`ActionBoardProjectsView.tsx`; grouping in `actionBoardProjectsOutline.ts`).

- Projects, in the app's project order, come through the bundled-extension
  host door: `useProjectsListReader()` in `src/ui/extensions/host.ts`
  (defined in `src/stores/extensions/extensionRuntime.ts`), which returns
  the runtime `projects.list` of the runtime the view rendered under (the
  nearest `LensRuntimeProvider`'s), or `null` with no runtime. Calling it
  never re-resolves the global runtime: a sibling provider's runtime, or one
  installed later, never answers the view. The legacy `listProjects` door,
  which resolves the installed runtime on every call, is unchanged for its
  existing callers. Projects are re-read on the bridged `projects_changed`
  event (`LENS_PROJECTS_REFRESH_EVENT`, [C35](./project-runtime-link-port.md)),
  one read at a time with one trailing read for a burst, so an older answer
  never replaces a newer one; a failed read keeps the last projects and says
  so. Reads belong to the reader captured when they started: when it is
  replaced, the old generation's late answer and queued trailing read are
  dropped, its projects are no longer shown, and the new reader reads at
  once. With no reader nothing is read and the view says "Projects are not
  available in this window."
  The Action Board imports no Projects code and Projects imports no Action
  Board code (guard: `actionBoardProjectsSeam.test.ts`). A task whose project
  id is not in the list keeps a group, named from the task, after them.
- In each project: its active tracks in track order (`TR-<n>`, name, the
  summary on one line with the full text in the tooltip primitive, done over
  total and a progress meter), its archived tracks only after "Show archived
  tracks" for that project, then No track (only when it has tasks). A task
  whose track is not in the cache yet is under No track. Last: No project,
  every task without a project id, a name-only task included.
- Rows are the list view's rows, so a row opens the same detail panel and
  its status control, alias and order are the list's. Counts (open, done,
  total) and progress leave cancelled tasks out, and cancelled tasks are not
  listed, as in the list view. The board filter and search apply as in the
  list view; picking a filter in the rail keeps the Projects view (from the
  other views it still opens the list).
- Every group is a disclosure button (`aria-expanded`, `aria-controls`) inside
  its heading (h2 project, h3 track); counts are text, never colour alone.
  Collapse state, the archived-track choice per project and the empty-groups
  choice are view state in the Action Board's extension storage
  (`projects-view:v1`), never task data. Empty groups (a project with no task
  to show, which is a one-line note; a track with none) show by default,
  except while a filter or search is active; "Hide empty projects" sets the
  user's choice either way.
- "Open project" navigates to the project's track tabs with exactly the
  route its rail entry uses (current name, stable id); the board then shows
  every task the outline showed under that project, by id (Project match,
  above).
- Tracks of every project come from the store's one `listTracks()` read (no
  project id) with its fences and read status. Choosing Projects clears the
  route's project; a project left in a restored route does not scope it.

## Ticket associations (documents and related tickets)

Tickets may link to local files/URLs and to other tickets in two additive
tables in `ui-cache.sqlite3` (`project_resource_relations` is untouched;
pre-production DDL only, no backfills):

- `action_item_documents {id, item_id, kind, target, label, created_at,
  created_by}`:
  - `kind` is `'file'` or `'url'`.
  - File targets must be absolute paths (no control characters); URL targets
    must use `http://` or `https://` with a host (`javascript:`, `file://`,
    `data:`, etc. are refused).
  - Unique on `(item_id, target)`.
  - Read projections include `file_name`, short parent `location`, `exists`
    (live regular-file check on disk for files; `true` for URLs), and
    `is_image` (extension allowlist `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`,
    `.avif`, `.apng`, `.svg`).
- `action_item_links {id, source_item_id, target_item_id, kind, created_at,
  created_by}`:
  - Stored ONCE per ticket pair. Canonical `kind` is one of `relates_to`,
    `blocks`, `duplicates`, `causes`.
  - Self-links (`source_item_id == target_item_id`) and duplicate links between
    the same pair of tickets in either direction are refused (code check inside
    `BEGIN IMMEDIATE` plus expression unique index on the unordered pair).
  - Symmetric `relates_to` is canonicalized with `source_item_id <
    target_item_id`. Adding or updating with an inverse kind (`blocked_by`,
    `duplicated_by`, `caused_by`) flips direction and stores the single
    canonical row.
  - Querying for any `item_id` returns both outgoing and incoming links with
    the exact inverse wording (`blocks` <-> `blocked_by`, `duplicates` <->
    `duplicated_by`, `causes` <-> `caused_by`, `relates_to` <-> `relates_to`)
    plus the other ticket's `id`, `ref`, `title`, served `status`,
    `status_kind`, `assignee`, and `project_id`.
- **Derived `blocked` (never a status):** an item is `blocked: true` iff it has
  at least one `blocked_by` relation to a ticket whose column kind is not
  terminal (`not in ('done', 'dropped')`). It clears automatically when the
  blocker reaches a `done`/`dropped` column or when the link is removed or
  re-kinded. `action_items_list` batch-computes `blocked`, `blockedByCount`,
  `blockedByRefs`, `documentCount`, and `linkCount` in the same snapshot with
  zero N+1 queries; these are output-only and never written to `item_json`.
- **Delete cleanup:** deleting an action item removes its
  `action_item_documents` and `action_item_links` rows in the same transaction.
- **Safe image thumbnail reading:** the renderer NEVER loads raw `file://` URLs
  or passes arbitrary filesystem paths. `projects.action_item_document_read_image`
  accepts only `document_id`, looks up the linked row in
  `action_item_documents`, verifies its ticket exists, enforces the image
  extension allowlist, refuses dotfiles and non-regular files, enforces a
  10 MiB ceiling, and returns a `data:<mime>;base64,...` payload.
- **Agent CLI:** `src-tauri/src-python/lens/domains/projects/lens_links.py`
  (`python3 -I lens_links.py [--home PATH] [--who NAME] <list|add-doc|remove-doc|add-link|update-link|remove-link> ...`).

| Wire | Arguments | Result |
|---|---|---|
| `projects.action_item_associations_list` | `{item_id}` | `ActionItemAssociationsResult` |
| `projects.action_item_document_add` | `{item_id, kind, target, label?, created_by?}` | `ActionItemDocument` |
| `projects.action_item_document_remove` | `{id}` | `boolean` |
| `projects.action_item_document_read_image` | `{document_id}` | `ActionItemDocumentImageResult` |
| `projects.action_item_link_add` | `{source_item_id, target_item_id, kind, created_by?}` | `ActionItemLink` |
| `projects.action_item_link_update` | `{id, kind, item_id?}` | `ActionItemLink` |
| `projects.action_item_link_remove` | `{id}` | `boolean` |

## Change events

Track writes emit `action_items_changed` after commit with
`{kind: "track", change: "created" | "updated" | "reordered" | "deleted",
projectId, trackId?, trackIds?, clearedTaskCount?}`. Action item writes keep
their existing `{id, created | updated | deleted}` payloads; a create with a
track adds `trackId`, and an update that changes the track adds
`{trackChanged: true, trackId, previousTrackId}`. Association writes emit
`{kind: "association", change: "document_added" | "document_removed" |
"link_added" | "link_updated" | "link_removed", itemId, ...}`. Decision writes (C43) emit
`{kind: "decision", change: "created" | "answered" | "reopened" |
"withdrawn", decisionId, projectId, revision}` on the same channel after
commit. Failed writes, refused track deletes and decision conflicts emit
nothing.

### Project Overview and Projects Center review actions

The existing `projects.action_item_update` command accepts two optional fields.
A caller can supply `expected_updated_at` from the displayed ticket to refuse
a stale write. Each successful ticket update advances its `updatedAt`, even
when two edits arrive in one millisecond. A caller can include `update_note`
to record a manual Updates entry with the same transaction as the status,
assignment or schedule change. A version conflict or invalid note rolls back
the entire change. The existing project precondition still applies.

Project Overview and Projects Center give the person five seconds to undo a pending ticket action
before dispatch. At dispatch it rechecks that the captured Done or active destination
is still the board’s current destination of that kind; a changed destination
refuses the write and asks for a fresh click. This preserves open discussions when a completion is
cancelled. A returned ticket moves to an active column with the reason in
Updates. Its known originator receives the assignment, or the ticket returns
unassigned. Go records install permission with its Updates note. The ticket
keeps its assignment, status and open discussions. Later saves the requested
local time in `scheduledStart` and defers the request to that instant. A
window with a known duration moves its `scheduledEnd` by the same interval.

The shared Needs you rule reads the ticket’s flat metadata.
`installWindowDecision` is `approved` or `deferred`. The saved
`installWindowRequest` (the Now line), `installWindowStart` and
`installWindowEnd` identify the window the person reviewed.
`installWindowDeferredUntil` holds the chosen instant in epoch milliseconds
for Later. A different request or window asks again, as does a deferral
when due. A separately addressed discussion remains eligible.

Projects Center archives and restores through `projects.update_project`.
Project list and detail reads include `status_revision`, initially zero.
Each status write advances this revision. An optional
`expected_status_revision` must match in the update statement. The returned
project contains the revision of that write. Archive Undo supplies that
receipt and restores the displayed prior status. Other project edits keep
the revision so, for example, renaming a project preserves the receipt.

###  writing checks

Ticket title changes and status updates use the shared
`lens.project_document_rules` checks before saving. A title keeps IDs and
paths in the description. An urgent update explains the urgency.
Updates longer than eight lines or 120 words need a document link.
Existing limits on single-line updates still apply. The CLI prints
advisory wording and mention suggestions. A review round may return
`documentChecks` with prompts for missing work, verification and
documentation links. These prompts do not determine the review verdict.

## Project statistics snapshot

`projects.project_statistics` takes a project ID, 7 or 14 local calendar days
including today, and an IANA time zone. It returns epoch milliseconds for
the window and contributing events, plus eligible ticket and undated closure
counts. The UI marks a truncated response as partial.

Use top-level metric-enabled tickets excluding ideas and dropped work.
Opening and completion use recorded timestamps. Cycle time requires a
recorded start and completion in chronological order. Group closures by
current assignment. Count every explicit review verdict in the interval.
Count a linked build run once by ID using its latest link in the interval.
The pass denominator includes only passed and failed results. Interrupted
and unknown outcomes remain separate. No links means no measured run count.

### Done-check requests

A local service opens one expiring request for an in-progress ticket and its
current assignee with `projects.ticket_nudge`. The request has an ID, audience,
reason, the actions yes and no, and a 15-minute deadline. The service records
delivery receipts, expiry and PM escalations through the same operation.
The server allows at most six requests per agent per hour, at least 20 seconds
apart. Agent pauses, blocked items, archival and stale versions prevent asks.
A local datagram after Board commit only invalidates a cached ticket ID.
Consumers must reread the ticket. Ticket JSON exposes the latest 100 structured
events in `doneCheck` and the most recent successful attributed commit time.
Ordinary notes cannot supply these facts.

Before review, `lens-cmd projects ticket create`, `update` and `status` accept
`--reviewer`. A planned reviewer uses an active `reviewed_by` link without
`roundRef`. Clearing it with `none` restores the project role policy's
`reviewer`. Ticket and change views show the plan without granting verdict
authority or notifying the reviewer. Entering review asks that reviewer once.
An explicit reviewer on entry overrides the plan for that round only. Existing
rounds keep their reviewer when the policy changes. A builder conflict or
unavailable planned reviewer is reported on the ticket and to the project PM.

`lens-cmd projects ticket done-check REF yes|no [--request ID] [--note TEXT]`
and the Action Board MCP tool `done_check` share `projects.ticket_done_check`.
The assignee alone may answer the outstanding unexpired request. First answer
wins inside the Board write transaction. No leaves work active. Yes starts an
independent review round. A reviewer can be specified with `--reviewer` or
provided by the request. An unscoped ticket requires a reviewer.

`lens-cmd projects ticket review REF pass|reject|merge --round ROUND` and the MCP
tool `review` share `projects.ticket_review`. Only the assigned reviewer or
project PM may decide, and the builder cannot self-review. Reject records HOLD
and resumes work. PASS leaves the ticket in review. Merge requires PASS and
`--merge-commit` with a full SHA matching an automatically attributed merge
during that round. The normal Close policy still applies. Tickets outside this
workflow retain their existing close path.

CLI writes use the local socket and the caller verified by the running
Nexus. Service writes require a shared LENS_DONE_CHECK_KEY of
at least 32 characters. MCP uses the bound caller and existing project fence.
No command takes a free-text author. Accepted attempts create an update and an
append-only Board event in the same transaction as any review or status change.
