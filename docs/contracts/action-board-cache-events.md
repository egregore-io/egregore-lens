# Action Board cache and change events

Ticket pages keep Story, Subtasks and the existing comment channel in Brief.
Tickets without a project show the missing-PM notice before and after review.
Link to project opens the existing Details editor; it does not assign a PM.
Phone Board and List holds preview the ticket with actions in the same
ephemeral sheet. Neither tapping nor holding a row adds a history entry.
Review reads rounds and links. Activity projects board events and legacy updates,
never comment text or a composer. These reads follow board refresh and focus.
Visible Activity also polls board.activity_list with bounded cursor pages;
late responses cannot cross tickets. An optional unlisted `ticket-builds`
surface may supply Builds via the extension host. Only one enabled provider
may occupy the slot. It receives the ticket reference, never a filesystem path.
Local bq receipts are read-only observations, not review or completion authority.
Outside the Builds tab, the same slot may receive `compact: true` to render
the latest build label (or nothing when absent). The ticket page owns the
button that opens Builds. Only one projection is mounted at a time; no
returned command string is executed.

The Builds slot accepts only canonical ticket references with 1–16 digits.
Losing the slot while selected returns to Brief; reinstalling never reopens
it automatically. Work links show their target type, document state and
automatic provenance from top-level link fields (metadata fallback). Only
explicitly removable outgoing automatic links offer one-tap suppression via
`board.link_remove` with the ticket ID, link ID and `suppressAuto: true`.
Refresh from the board on acknowledgement; never simulate a tombstone or
use legacy ticket-pair deletion.

Activity reads `board.activity_list` in 30-row pages keyed by ticket ID and
opaque cursor. Board refresh or focus restarts at the newest page; failed
continuations preserve rows and retry the same cursor. Merge already
condensed, redacted work rows by event ID with legacy and board history.
Commands include `cmd.exec`; the display projection keeps only named summary
fields and caps command summaries at 240 characters. It never derives a
summary from hook inputs, receipts or stdout. The board history command
returns at most the first 500 events independently of Activity pagination.

Status: Implemented in source; TypeScript tests; running-app verification
pending.
Owner: Action Board (`src/ui/extensions/action-board`). The backend
`projects.action_item*` commands and their change event belong to the
projects domain.
Registry: [00-index.md](./00-index.md) (row C38)

This contract fixes how the renderer keeps action items current: where the
truth is, the one cache, how a backend change reaches it, how refreshes are
ordered and fenced, what the store's writer promises, how the detail editor
keeps the user's typing, and which callers still go around the store.

## Truth and the one cache

- The truth is the backend `action_items` table, read with
  `projects.action_items_list` and written with `projects.action_item_create`,
  `_update` and `_delete` (`lens/domains/projects/action_items.py`).
- The renderer has exactly one cache: the Action Board store's
  `lens:extension:action-board:items:cache:v2` localStorage key
  (`actionBoardStore.ts`). It is a rebuildable projection. Every view in the
  Action Board reads it through the store; views outside the Action Board read
  it through the `actionItems` integration source (below). No view keeps its
  own copy of the list or its own refresh logic.
- Reads are structurally shared: the same cache text returns the same array,
  and an item whose content did not change keeps its object identity.
- The same store also caches every project's tracks
  ([C37](./action-board-store.md)) under `tracks:cache:v1`: one read of all
  tracks, structurally shared, with the same fences, single-flight refresh
  and read status as the items. Views filter per project at render.

## Change event

- After every committed create, update or delete the backend calls
  `emit_change(app_handle, "action_items_changed", {id, created | updated |
  deleted: true})`. It is sent only as an AG-UI `CUSTOM` event on the global
  `agui` channel. There is no `action_items_changed` transport channel, so
  `runtime.events.subscribe("action_items_changed")` never fires.
- `decodeRuntimeEvent` decodes it as `action_items.changed`.
  `useGlobalAguiBridge` re-dispatches it as the window event
  `LENS_ACTION_ITEMS_REFRESH_EVENT` (`"lens:action-items-refresh"`,
  `src/lib/protocol.ts`) with the change payload as `detail`, through the same
  map that carries `sessions_changed` (`lens:sessions-refresh`) and
  `projects_changed` (`LENS_PROJECTS_REFRESH_EVENT`).
- The store does not interpret the payload. Every event requests one
  coalesced re-read of the whole list.

## Listener lifetime

- `subscribeActionBoardItems(listener)` subscribes to the cache. While at
  least one subscription exists, the store holds exactly one window listener
  for `LENS_ACTION_ITEMS_REFRESH_EVENT`. The count is per store, not per
  consumer: mounts, StrictMode double effects and remounts never add a second
  listener. The returned unsubscribe is idempotent. The last unsubscribe
  removes the listener. Nothing polls.
- `subscribeActionBoardTracks(source, listener)` shares that one listener.
  Each event re-reads the items while items are subscribed and the tracks
  while tracks are subscribed; the payload is still not read.
- Board columns (C37 "Columns") share it as well. Each event re-reads the
  columns of every scope a mounted surface shows (`useActionColumns`,
  through `refreshActionColumns`). The columns module never adds a window
  listener of its own, and the payload is still not read.
- `subscribeDashboardDecisions(owner, listener)` (the Projects dashboard's
  `decisions` source, [C35](./project-runtime-link-port.md) "Decisions
  source") shares it too. Each event also asks every subscribed decision
  owner for one coalesced re-read of its first page; the payload is still
  not read, so a task edit re-reads open decisions as well (one bounded
  page per owner per event).

- A project page's Action Board tab is another board instance (C37 "Board
  instances"). It subscribes the items and tracks exactly as the surface
  does, so with both mounted the store still holds one window listener and
  one coalesced refresh per event; its per-instance UI state is in memory and
  writes no cache key.

- The project page's Overview Action Board panel reads the same item cache
  under the same listener, and a task it expands is the same detail panel
  (its own reads only, as anywhere it opens). Its List or Board view is a
  view-state key (`overview-panel:view:v1`, C37 "Board instances"), not a
  cache key: only the panel's switch writes it and its subscribers are
  notified in memory, so the panel adds no window listener.

## Dashboard decision owners

- One state per host-made owner OBJECT (identity is the generation),
  created at `loading` by its first subscription and deleted by its last
  unsubscribe. It lives in memory only: no localStorage key, no cursor, no
  page beyond the first, no resume across windows or reloads.
- Reads are single-flight per owner with one trailing read (a burst costs
  at most two reads, applied in start order) and start only from
  subscribe, `refresh(owner)` and the one listener; nothing polls. After the
  last unsubscribe nothing is read for that owner, and `refresh` of an owner
  that is not subscribed does nothing.
- An answer is applied only while the owner is still registered with the
  same state object. A released owner's late answer, success or failure, is
  dropped and notifies nobody, so a replaced runtime or scope can never
  publish into its successor.
- Success: `current` with the page as returned and `openTotal =
  counts.open` of the same response. Failure (the backend's words, transport
  prefixes removed by `backendRefusalText`): `stale` with the last rows,
  total and read time when a read had succeeded, otherwise `failed` with no
  rows and no total. The next success is `current` again.

## Refresh

- `refreshActionBoardItems()` is single-flight. One backend read is in flight
  at a time. Requests made while it runs, from events or explicit callers,
  fold into one trailing read that starts after it. A burst therefore costs at
  most two reads, and reads resolve in the order they started.
- The host-only ticket review witness identifies rows actually read and
  cached on the installed runtime visit. It advances only on successful reads,
  is unavailable for stale reads or retired visits, and never follows local
  cache notifications as if they were backend evidence.
- The returned promise resolves with the store's current items once the reads
  it waited on are done, never with a result that was not applied.
- A failed read falls back to the legacy pre-SQLite items, else the current
  cache (unchanged behaviour), under the same fences, and the store's read
  status becomes `stale` with the failure (see the integration source). A
  later successful read makes it `current` again.
- Writing the cache never throws out of the store. A storage failure such as
  `QuotaExceededError` is logged; for a refresh it leaves the cache as it was
  and marks the read status `stale`. The refresh still resolves, and the next
  refresh after storage recovers is applied.

## Stale-read fences

A read result is written to the cache only if its runtime visit is still
current (including A → B → A reinstalls) and no newer state exists:

1. No local write was made since the read started (board edits through the
   store hook, the store writer). Otherwise the result is dropped and the
   store re-reads.
2. No local write is still persisting. Otherwise the result is dropped and
   the store re-reads once every pending persist has settled.
3. The cache text is unchanged since the read started (another window may
   have rewritten it). Otherwise the result is dropped and the store re-reads.

A late read can therefore never put back a value that a newer read or a
local edit already replaced. Data is not filter- or project-scoped: a read
held across a project or filter change applies to the whole list and each
view filters at render. Consumers that hold their own effect state drop a
refresh started for a source, project or session they no longer show.

## Writers

- Board edits through `usePersistentActionItems().setItems` update the view at
  once, write the cache in a microtask and persist the delta with the
  host's create/update/delete. The write counts as a local write for the
  fences from the moment `setItems` is called. Its pending persist ends
  exactly once on every exit (cache write or backend write throwing, the
  backend write settling either way, or scheduling failing), so a failure
  can never leave later refreshes dropped. A failed cache write does not
  skip the backend write.
- `deleteActionBoardItem(id, {delete_threads?})` deletes through the host
  `deleteActionItem` and drops the row from the one cache only after the
  backend deleted it; a refusal leaves the cache untouched and rejects with
  the backend's error. Electron passes errors as text only (no code, no
  count), so `commentThreadsBlockingDelete(error, taskId)` recognises exactly
  one anchored sentence, "action item <taskId> has <n> comment thread(s);
  pass delete_threads to delete them with it", for that task id only, and
  uses the count for wording alone. Any other text (another task, another
  phrasing) is shown as a generic refusal, "Not deleted: <backend words>".
  Parsing never grants anything. The detail captures the task at the click;
  an answer is applied only while that task is still the selection; a
  recognised refusal opens a separate destructive confirmation for the
  captured task, which closes when the selection changes; only its confirm
  sends `delete_threads: true`, for the captured task. Nothing retries on its
  own.
- `updateActionBoardItem(id, patch)` has the host `updateActionItem`
  contract: it resolves with exactly the item the backend returned and
  rejects with the backend's error unchanged. On success that item replaces
  its row in the one cache and the store's subscribers are notified. On
  failure the cache is untouched. If the backend write succeeds but the
  cache write fails, it still resolves with the backend's item; the cache
  failure is logged, not reported as a failed write. The project dashboard's board move and the
  dashboard widget's "Mark done" use it.

## Detail editor: edit ownership

The detail editor (`ActionBoardDetailSurface`, `actionBoardDraft.ts`) keeps,
for every field, a base: the value it last saved or adopted from the store,
and which save request revision set it (none: the store). Ownership is
explicit and never inferred from equal values.

- A field the user edited since its base was last set belongs to the user.
  No refresh writes over it, including the echo of the editor's own save,
  whose item differs from what was sent because the backend restamps
  `updatedAt` and `completedAt`.
- A field the user has not changed follows the store, so another writer's
  change to it shows at once.
- Save writes the draft (title trimmed, or "Untitled action") and makes it the
  new base. Text typed after Save is a new edit and is kept and saved next.
  It writes through the store writer (`saveActionBoardItem`, the whole item
  as the patch, as before): the backend's item replaces the row in the one
  cache. If the backend refuses, its own words are shown ("Not saved: " and
  the backend message, only the transport prefix removed), the cache is
  untouched, and every field the save had taken back belongs to the user
  again (still "Unsaved"), so no refresh replaces the user's values. A cache
  write that fails after the backend accepted a save or a delete is logged
  and never reported as a failed save or delete.
- Saves may overlap and settle in any order. Each save request carries a
  revision and sends the whole draft; from then on it owns every field's
  base until it settles or a newer save takes the field. While a save that
  owns a field is out, the store's value for that field is not read. When a
  save settles, only the fields that revision still owns are touched.
  Accepted: those bases take the values in the save's own result (the item
  the backend returned), never the item cache, which can be stale when a
  cache write failed after the backend accepted; a field the user edited
  since keeps the user's text over that base, and a later save sends those
  accepted values for untouched fields. Later cache changes reach the editor
  through the store as usual. Every accepted result is kept with its save
  until no save is out, even when newer saves or the user hold its fields.
  Refused: each field goes back past earlier saves that were refused too, to
  the nearest earlier accepted result (the backend's values, normalised and
  assigned fields such as `completedAt` included, not what was sent), a
  pending save's sent value (its own answer settles it), or the store's; a
  field the user had edited in any of those refused saves is the user's
  again ("Unsaved").
  A superseded refusal therefore never takes back typing made after a newer
  save, never changes a base a newer accepted save set, and never clears
  "Unsaved".
- A save settles only the originating task's draft and revision. Only the
  originating visit (one stay on one selected task) can show its error or
  close its editor. A delete response is also fenced by its originating
  visit. Only the newest save request in a visit may show its refusal.
- When another writer changes a field the user owns, the user's text stays,
  the base takes the other value, and the editor shows "Changed elsewhere"
  with that value and a "Use other version" button. Save writes the user's
  text over it; "Use other version" takes the other value; typing the same
  value as the other writer clears it.
- "Unsaved" means a field the user owns differs from its base.
- Opening a task starts in read-only mode. Edit exposes the per-field draft.
  A successful Save returns to read-only mode if the user has made no further
  edit. Cancel discards the local edits and returns to read-only mode.
  Changing status from the read-only chip writes only the status patch.
- Leaving a task or unmounting its detail retains unsaved edits and in-flight
  saves in memory for that board instance and task. Reopening the task shows
  the stored title and description. The Unsaved indicator identifies a draft
  that Edit resumes. A retained draft reconciles with the latest stored values
  using the same per-field rules. An item deleted elsewhere empties the panel.

## Integration source and remaining direct callers

- `ProjectActionItemsSource` (`src/ports/extensions/ProjectIntegrationPort.ts`)
  is `{getSnapshot, subscribe, refresh, readStatus?}` over the same store. It
  is read-only. The project dashboard and the coding panel's Tasks read
  through it.
- `readStatus()` is optional and declared on the port as
  `{state: "current"} | {state: "stale", error} | undefined`. Absent or
  `undefined` means unknown and is never read as `current`. `stale` means the last
  backend read failed, or its result could not be cached, so the snapshot
  holds the last items loaded. `subscribe` listeners are called when it
  changes. `refresh` still resolves with those items rather than rejecting,
  so existing consumers are unaffected. The Action Board source implements
  it.
- The lazy manifest door (`makeLazyProjectActionItems` in
  `src/plugin/registerManifestPlugins.tsx`) always exposes `readStatus()` and
  forwards the CURRENT activation's provider status. Before activation,
  while an activation is loading, failed or retired, or when the provider has
  no `readStatus`, it returns `undefined`: no leftover from a retired
  provider and no fabricated `current`. Each read is one contained
  transaction over provider-controlled objects: look up the bound source,
  read `readStatus` once, call it, read `state` and `error` once each into
  a plain status, then check from host state alone that the exact
  activation and binding captured at the start are still current. A throw
  anywhere (including getters on the binding, the source, `readStatus` or
  the returned fields), an unknown shape, or a retirement or rebinding
  during the read yields `undefined`. Activation changes notify `subscribe`
  listeners, so consumers re-read it.
- The coding panel shows the last loaded tickets together with
  "Could not refresh tickets (error). Showing the last loaded tickets." while
  the status is `stale`. It isolates every call into the source (subscribe,
  getSnapshot, refresh, readStatus, cleanup): a throwing source is reported
  in the Tasks pane as "Action Board tickets are unavailable" and never
  reaches the rest of the panel.
- Project Overview and Projects Center send ticket review gestures through the bundled official
  contribution's host-only `ticketReview.save` (C35). This goes through
  `updateActionBoardItem` with the displayed visit, project, version and
  optional Updates note, so an accepted reply updates this same cache.
- Two writers in `lens.projects` still call the host runtime functions: the
  wiki's plan-comment sync (`listActionItems`, `createActionItem`,
  `updateActionItem` with its expected project, in `planCommentStore.ts`)
  and the coding panel's ticket completion (`updateActionItem` in
  `ProjectCodingPanelsSurface.tsx`).
  The source has no writer, and Projects may not import the Action Board
  store (projects plugin revision spec, 2026-07-11, section 6.4). Their writes
  reach every view through `action_items_changed`.
- `src/ui/extensions/action-board/actionItemCallers.test.ts` enumerates these
  callers (shrink only) and fails on any other direct caller in `src/` or
  `plugins/`. Routing them needs a writer on the source first.

## Known limits

- Board saves persist the whole item as the update patch. A change another
  writer makes to a different field of the same item can be overwritten by a
  board save that lands after it, before the store has re-read.
- A persist pending in another window is not visible to this window's fences.
- Verified by TypeScript tests through a fake Electron backend and the real
  decoder, bridge, store and views; not yet in the running app or over Tauri.

## Tests

- `src/runtime/agui/actionItemsChangedDelivery.test.tsx`: real path; create,
  update, delete; all three change events bridge; burst coalescing; late-read
  and local-edit fences; reads held across a project or filter change; one
  listener under StrictMode, none after teardown; the store writer's return
  and error semantics.
- `src/runtime/agui/actionBoardDetailDraft.test.tsx` and
  `src/ui/extensions/action-board/actionBoardDraft.test.ts`: edit ownership.
- `src/runtime/agui/actionBoardStoreFailures.test.tsx`: cache-write failures
  in a board edit, the store writer and a refresh.
- `src/runtime/agui/codingPanelTickets.test.tsx`: stale read shown with the
  last tickets; throwing getSnapshot, subscribe, refresh and cleanup.
- `src/plugin/__tests__/registerManifestPlugins.test.tsx` ("project
  integration action items read status"): the lazy door's forwarding with a
  real manifest activation.
- `src/runtime/agui/actionBoardTracks.test.tsx`: the track cache on the real
  path; writers' wire arguments, results and refusals; delete's cleared
  count; late-read fence; stale status; one shared listener.
- `src/runtime/agui/actionBoardTracksSource.test.ts`: source-generation
  fence for a replaced source's late read, late failure and late write
  (outcome kept, no retry); ported from the owner's review probes.
- `src/runtime/agui/actionBoardDetailTracks.test.tsx`: the detail's Track
  field, project move, refused save (exact words, draft kept), alias, delete
  with and without comment threads, unknown and foreign refusal texts,
  cancel, a selection change with the confirmation open or the refusal in
  flight, and cache-write failures after a save or delete.
- `src/runtime/agui/actionBoardDetailRaces.test.tsx`: overlapping saves
  (newer refused draft kept, older refusal not shown), a refusal answering
  after the selection moved, and the track editors (ported from the owner's
  review probes, plus rename and Add track).
- `src/runtime/agui/runtimeEvents.test.ts`: decoding.
- `src/runtime/agui/actionBoardProjectTab.test.tsx`: the board in a project
  tab beside the global board (isolated selection, inline detail, one
  listener, burst coalescing).
- `src/runtime/agui/actionBoardOverviewPanel.test.tsx`: the Overview panel
  beside the global board and the tab (a task expanded in place, its own
  selection and view, one listener, no window listener for the view).
- `src/runtime/agui/dashboardDecisionsSource.test.ts`: dashboard decision
  owners on the real store (first page and true total, the shared listener,
  burst coalescing, released and replaced owners, failed and stale reads,
  nothing read after the last unsubscribe, nothing stored).
- `ProjectsDashboardSurface.navigation.test.tsx`,
  `ProjectCodingPanelsSurface.test.tsx`, `ActionBoardDashboardWidget.test.tsx`,
  `ActionBoardProjectIntegration.persistence.test.tsx`: consumers and
  routing.
- `actionItemCallers.test.ts`: direct-caller guard.
