# Action Board decisions

Use `actionItems.getDecision(id)` for an exact decision through
`projects.action_decision_get`. A missing ID fails the read. A discussion
must still validate the project, reference, revision and current Board visit.

Status: The v4 Decisions page uses the same answer and discussion actions
as Needs you. It presents the recommendation first and resolves ticket
references from the project. Recording an answer and notifying an agent
are distinct outcomes. The original S7a read-only view is historical.
Owner: Action Board (Lens product state). Projects owns the `projects` rows
and [C37](./action-board-store.md) the tracks a decision may name.
Registry: [00-index.md](./00-index.md) (row C43)
(body and the binding rulings of 2026-11-22; the rulings win where they
differ). This contract number is C43; C42 stays reserved for the editor.

A decision is a question with a few options, an optional recommended option
and an answer. Decisions are their own product records, never action items:
they appear in no task list, count, progress meter, coding-panel ticket,
wiki sync or status digest, and the task statuses and Kanban never move
them.

## Storage

Two tables in the Lens store (`cache/ui-cache.sqlite3`), created inside
`lens.stores.action_board_schema.ensure_action_board_schema` (the
`_DECISION_OBJECTS` steps), after the shared `ref_counters` table. Store
open order stays Action Board (tracks, aliases, decisions), project manager,
comments LAST; the decision steps never name a comment object, so a store
whose comment schema is refused still opens with working decisions and its
refusal is decided at the open's final schema version (examined and logged
once, never re-examined because of the decision steps). Both tables are
non-rebuildable product data; the migration rules of C37 apply (additive,
one `BEGIN IMMEDIATE` transaction that commits or rolls back completely, a
read-only no-op when current, no FK: membership is checked in code inside
each write transaction). There is no backfill: no row predates the tables.

`action_decisions`:

| Column | Meaning |
|---|---|
| `id` | immutable opaque primary id (32 hex), host-assigned |
| `ref_number` | `n` of the display alias `D-<n>`, NOT NULL, unique (`idx_action_decisions_ref_number`) |
| `project_id`, `track_id` | optional project; optional track, only with a project (table CHECK) |
| `title`, `context`, `area` | the question (frozen) |
| `options_json` | the options `[{key, label, description}]` (frozen) |
| `recommended_key`, `recommendation` | the recommended option's key or NULL, and the prose "why" (frozen) |
| `state` | `open`, `decided` or `withdrawn` (CHECK) |
| `origin` | `local_user`; `import` and `agent_door` are reserved CHECK names that no code writes (CHECK) |
| `origin_ref` | reserved, always NULL in S1 (unique where not NULL) |
| `asked_by_json` | `{type, id, label}` stamped by the host: always `{"type":"user","id":"user","label":"User"}` in S1 |
| `current_answer_id` | the history row holding the current answer; set exactly when `state` is `decided` (CHECK) |
| `revision` | starts at 1, bumps by exactly one on every committed change |
| `created_at`, `updated_at`, `decided_at` | REAL seconds, served as integer milliseconds; `decided_at` set exactly when `decided` (CHECK) |

`action_decision_events` (the history):

| Column | Meaning |
|---|---|
| `id` | immutable opaque primary id |
| `decision_id`, `number` | the decision and the row's 1-based position in its history, unique together |
| `action` | `approve`, `change`, `reopen`, `withdraw`; `imported` is reserved (CHECK) |
| `option_key`, `option_label` | the chosen option and a copy of its label at answer time (both or neither) |
| `text` | a written answer (`change` only) |
| `note` | the user's note, verbatim, may be empty |
| `by_json`, `source` | stamped by the host: the local user and `local_user` (`import`, `agent_door` reserved) |
| `decision_revision`, `created_at` | the revision the decision reached with this row, and when |

Row CHECKs: `approve` names an option and has no text; `change` has exactly
one of option or text; `reopen` and `withdraw` have neither; `imported`
has text. History is append-only: the triggers
`trg_action_decision_events_no_update` and `..._no_delete` refuse every
UPDATE and DELETE with "action decision history is append-only". There is
no delete route for decisions or history.

## Display alias

`D-<n>` comes from the dedicated `decision` row of `ref_counters`,
allocated inside the insert's transaction (C37 rules: never derived from
`COUNT`/`MAX`, never changed, never recycled; a refused insert rolls its
number back with it). `projects.ref_lookup {ref: "D-<n>"}` returns `{ref,
kind: "decision", decision}`; an unknown alias is "reference not found:
D-<n>". The alias space is separate from `T-`, `TR-` and `TH-`.

## States and transitions

| From | Verb | To | Effect |
|---|---|---|---|
| open | answer (`approve` or `change`) | decided | history row with the answer; `current_answer_id` and `decided_at` set |
| open | withdraw | withdrawn | history row |
| decided | reopen | open | history row; `current_answer_id` and `decided_at` cleared; earlier answers kept |
| withdrawn | reopen | open | history row |

Every other pair is refused (below). A decided decision must be reopened
before it is answered again. The question is frozen: title, context, area,
options, recommended key and recommendation have no edit verb, and a
transition writes only `state`, `current_answer_id`, `revision`,
`updated_at` and `decided_at`.

## Verbs

Wire domain `projects`; every argument model refuses unknown fields
(`extra="forbid"`), and integers are strict (a string, a boolean or a float
is refused by validation).

| Wire | Arguments | Result |
|---|---|---|
| `projects.action_decisions_list` | `{project_id?, state?, limit?, cursor?}` | `{decisions, counts, has_more, next_cursor}` |
| `projects.action_decision_create` | `{project_id?, track_id?, title, context?, area?, options?: [{label, description?}], recommended_key?, recommendation?}` | `ActionDecision` |
| `projects.action_decision_answer` | `{id, expected_revision, via: "approve" \| "change", option_key?, text?, note?}` | `{status, decision}` |
| `projects.action_decision_reopen` | `{id, expected_revision, note?}` | `{status, decision}` |
| `projects.action_decision_withdraw` | `{id, expected_revision, note?}` | `{status, decision}` |
| `projects.action_decision_events_list` | `{id, limit?, cursor?}` | `{decision_id, events, total, has_more, next_cursor}` |

`ActionDecision`: `{id, ref, project_id, track_id, title, context, area,
options: [{key, label, description}], recommended_key, recommendation,
state, origin, asked_by: {type, id, label}, answer, revision, created_at,
updated_at, decided_at}`; `answer` is the current history row while decided,
else `null`. A history row: `{id, decision_id, number, action, option_key,
option_label, text, note, by, source, decision_revision, created_at}`.
Times are epoch milliseconds.

Create is INSERT-ONLY: the host assigns the id, the alias, the option keys
(`a`..`h` by position), the state `open`, revision 1, origin `local_user`
and the asker. No argument names any of them, there is no upsert (the same
id twice is refused by the primary key and changes nothing), and no
function in `action_decisions.py` takes an origin, asker or source: there
is no import and no agent constructor in S1.

A project and a track are optional; a track needs a project, must exist and
must belong to that project. Archived tracks stay eligible, as for tasks
(C37).

Answer: `via: "approve"` selects the STORED `recommended_key` and takes no
`option_key` or `text`; `via: "change"` takes exactly one of `option_key`
(a stored option) or `text`. Answering sends nothing to anyone and writes no
comment or system entry.

## Decisions in reference peeks

The peek for a `D-<n>` reference reads the canonical decision through
`projects.ref_lookup`. Selecting an option invokes the existing answer
command with that decision’s id, displayed revision, `via: "change"` and
the stored option key. Reopen uses the current decided revision. Both
operations preserve the usual history and change-event semantics.

Occurrences in one runtime visit share an alias read bound to that visit.
Installing another runtime retires the displayed record and its writer
together, even when both boards have the same alias, id and revision.
The selected option and green check come from the recorded answer. A write
or revision conflict supplies the canonical decision for every occurrence
before controls are enabled. The following alias read reconciles that record. A
failed write shows its error in the peek. A decided record must be reopened
before another answer can be recorded.

## Transactional semantics

Answer, reopen and withdraw run in ONE `BEGIN IMMEDIATE` writer transaction
(`_transition`), in this order against the STORED row:

1. the record exists, else the not-found refusal;
2. `expected_revision` equals the stored revision, else `{status:
   "conflict", decision}` with the current row: rolled back, nothing
   written, no event (the revision is compared before the state, so a racer
   that lost always gets the current row);
3. the state allows the verb, else the transition refusal;
4. the option: the stored recommendation for `approve` (refused when there
   is none) or a stored option for `change`.

Then the revision bump, the immutable history row and the current-answer
pointer commit together, and only after the commit one change event is
emitted. Two writers on independent connections that captured the same
revision: one commits, the other gets `conflict`.

## Refusals

Refusals are raised errors with these exact texts (`{ref}` is the
decision's `D-<n>`); nothing is written and nothing is emitted.

| Case | Text |
|---|---|
| missing record (answer, reopen, withdraw, events list) | `action decision not found: {id}` |
| empty or invalid id | `decision id cannot be empty`, `invalid decision id` |
| answer while decided | `{ref} is decided; reopen it before answering again` |
| answer while withdrawn | `{ref} is withdrawn; reopen it before answering` |
| withdraw while decided | `{ref} is decided; reopen it before withdrawing` |
| withdraw while withdrawn | `{ref} is already withdrawn` |
| reopen while open | `{ref} is already open` |
| approve with no recommended option | `{ref} has no recommended option to approve` |
| approve with an option or text | `approve takes no option_key or text; it selects the stored recommendation` |
| change with neither or both | `change takes exactly one of option_key or text` |
| change naming no stored option | `{ref} has no option {key}` |
| malformed option key | `invalid option_key` |
| other `via` | `via must be approve or change` |
| `expected_revision` outside 1..2^53-1 | `invalid expected_revision` |
| empty written answer | `answer text cannot be empty` |
| project / track membership | `project not found: {id}`, `invalid project id`, `track id cannot be empty`, `invalid track id`, `a decision needs a project to have a track`, `action track not found: {id}`, `action track {id} belongs to another project` |
| options | `decision options exceed 8`, `decision option labels must be unique`, `recommended_key must be one of the option keys` |
| text bounds | `<field> cannot be empty`, `<field> exceeds <max> characters`, `<field> contains control characters` for `decision title`, `decision area`, `decision context`, `decision option label`, `decision option description`, `decision recommendation`, `answer text`, `decision note` |
| list bounds | `limit must be 1-100`, `invalid cursor`, `invalid decision state: must be open, decided or withdrawn` |

## Bounds

Text lengths count Unicode code points (C37 rules: single-line fields are
trimmed and allow no control character; multi-line fields are verbatim and
allow only newline and tab).

| Field | Bound |
|---|---|
| title | single line, 1..200 |
| context | multi-line, 0..8000 |
| area | single line, 0..60 |
| options | 0..8; label single line 1..300, unique; description multi-line 0..2000 |
| recommended_key | one of the option keys, or absent |
| recommendation | multi-line, 0..2000 |
| answer text (`change`) | multi-line, 1..4000, not blank |
| note | multi-line, 0..4000 |
| option_key argument | 1..8 characters, no control character |
| expected_revision | integer 1..2^53-1 |
| page `limit` | integer 1..100, default 50 |
| `cursor` | a previous page's `next_cursor`, passed back verbatim (1..16 digits) |
| page byte budget | 1,048,576 UTF-8 bytes of row text per page |

Row text is measured in UTF-8 bytes: for a decision its title, context,
area, every option label and description, recommendation and its current
answer's option label, text and note (`decision_text_bytes`, at most
147,840 bytes); for a history row its option label, text and note
(`event_text_bytes`, at most 33,200 bytes). A page stops before its rows'
text would pass the budget and always holds at least one row when one
remains, so a page carries at most 100 rows and at most 1 MiB of text (or
one row).

## Reads

- `action_decisions_list` pages in `D-<n>` order (`ref_number`
  ascending); `next_cursor` is the last row's number. New decisions always
  get higher numbers, so a page already read never shifts: inserts between
  or during pages appear after the cursor, never as duplicates or gaps. A
  decision whose state changes between pages of a state-filtered list
  appears at most once. `project_id` scopes the list (an unknown but valid
  id lists nothing); `state` filters the rows.
- `counts {open, decided, withdrawn}` are true totals of the project scope
  (the state filter does not narrow them), counted in SQL in the same read
  snapshot as the page; `has_more` and `next_cursor` (`null` on the last
  page) say whether more rows follow. A page length is never presented as a
  total.
- `action_decision_events_list` pages one decision's history in `number`
  order; `total` is the true count of its rows in the same snapshot;
  appended rows land after the cursor.

## Change events

Every committed write emits `action_items_changed` after commit (the track
pattern of C37, no new plumbing): `{kind: "decision", change: "created" |
"answered" | "reopened" | "withdrawn", decisionId, projectId, revision}`
(`projectId` is `null` for a decision without a project). Refusals and
conflicts emit nothing. The renderer store does not read the payload
([C38](./action-board-cache-events.md)): such an event is one more
coalesced re-read of the items and tracks, like any other
`action_items_changed`, and of every subscribed dashboard decision owner
(below).

## Renderer: open decisions for the Projects dashboard (S7a)

The first renderer consumer is read-only. The Action Board store serves
the Projects dashboard's `decisions` source
([C35](./project-runtime-link-port.md) "Decisions source"): per host-made
owner, the FIRST page of OPEN decisions only, through
`listDecisions({project_id?, state: "open", limit})` (limit 5, the
host's constant), never a cursor. `openTotal` is `counts.open` of the same
response, the true total for the scope, never a count of loaded rows (with
the bounds above a 5-row page always fits the byte budget, so the page is
short only when fewer decisions are open). With no `project_id` the scope
is every decision, those without a project included. No write verb, events
list or `ref_lookup` is called.

The consumer is the project page's Decisions tab (C35 "Host: the
Decisions tab"): the open decisions of that project, oldest first, with the
true total on the tab and the panel; decided and withdrawn decisions,
paging, search and the all-projects view are not shown in this slice (a
"Decided" list would need a newest-first order the list verb does not
offer: it pages by `D-<n>` ascending only). Nothing in the product creates
a decision yet, so an empty Decisions tab shows “Needs you 0” with
“Nothing needs you” on hover. To see the tab
working, seed a disposable data home with
`scripts/dev/seed-isolated-decisions.mjs --data-home <mktemp -d dir>` (dev
only: it refuses any directory that is not an empty or tool-marked
directory inside the system temp dir, builds the bridge environment from
scratch inside it, and calls only `projects.list_projects`,
`projects.create_project` and `projects.action_decision_create` over the
Electron stdio bridge), then start Lens with `LENS_DATA_HOME` set to it.

## Discussion (S4)

A decision can have comment threads exactly as a task can, in the core
comment store ([C39](./comment-threads.md), subject `decision` v1
`{kind: "decision", v: 1, decisionId}`; UI [C40](./comment-threads-ui.md)
"Decision host"). The decision tables are never written by a thread: the
open reads the decision in its own transaction (missing: `action decision
not found: {id}`, nothing written) and the thread takes the decision's
`project_id`; an optional expected project refuses another project's
decision before any write. Threads show `D-<n>` as their subject reference
and are named `D-<n>/TH-<m>` in the `action-board` message envelope (type
`decision`) and by `lens-cmd thread history` and `lens-cmd thread reply`. Cards read `comments.decision_summaries`
(count, state, latest entry, open threads). Since decisions have no delete
verb, their threads are never deleted with them; a thread whose decision
row is gone takes no comment and admits nothing. Answering, reopening or
withdrawing a decision writes no comment and sends nothing; a comment never
answers a decision. A host shows it with the core `DecisionDiscussion`
control (the project page's Decisions tab is its first host, mounted
separately), passing the project's comment delivery, so who a comment goes
to follows the same explicit-choice rules as a task's (C40).

## Runtime contract

`LensActionItemsRuntime` (`src/runtime/LensRuntimeContract.ts`) exposes the
verbs as `listDecisions(input?)`, `createDecision(input)`,
`answerDecision(id, expected_revision, answer)`, `reopenDecision(id,
expected_revision, note?)`, `withdrawDecision(id, expected_revision, note?)`
and `listDecisionEvents(id, {limit?, cursor?})`, bound in `tauriDomains.ts`
(`listActionDecisions`, `createActionDecision`, `answerActionDecision`,
`reopenActionDecision`, `withdrawActionDecision`, `listActionDecisionEvents`)
and in `tauriPythonRuntime.ts`; the types are re-exported from
`src/runtime/types/projects.ts`. The names stay clear of the direct-caller
guard of C38 (`actionItemCallers.test.ts`).

- A binding sends only its verb's own fields, in snake_case, and omits what
  is not given; create sends each option as `{label, description?}` only.
  No binding can send an id, alias, state, revision, origin, asker or
  option key. `ActionDecisionAnswerInput` is `{via: "approve", note?}` or
  `{via: "change", option_key | text, note?}`; an option or text given with
  approve anyway is passed on, so the backend refuses it instead of
  approving the stored recommendation in its place.
- Results are returned as the backend gave them and are checked, never
  filled with defaults: a decision record needs a non-empty `id`, a `D-<n>`
  `ref`, a known `state`, an integer `revision >= 1` and an `options` array;
  a write result is `ok` or `conflict` with such a record; a page carries a
  `decisions` (or `events`) array of such records, counts (or `total`) that
  are non-negative integers, and `next_cursor` exactly when `has_more`.
  Anything else rejects with `invalid action decision result`, `invalid
  action decisions page` or `invalid action decision events page`; no count
  is ever fabricated.
- `RefLookupResult.kind` includes `"decision"` and the result carries
  `decision` (`null` for the other kinds), as the Python result does.

The shared fake (`src/runtime/agui/__tests__/fakeActionItemsBackend.ts`)
implements the six commands for the UI slices with the backend's rules and
refusal texts: insert-only create, unknown fields refused ("Extra inputs
are not permitted"), the transition order (not found, conflict, state,
option), pages with true totals, cursors and the byte budget, append-only
history, the change frames, and the track-delete refusal. It can hold
decision reads and writes, fail the list, and `seedDecision` without a
frame. Its errors carry the fake's `<command>: ` prefix and its ids are
`decision-<n>`, not 32 hex; type errors are worded like, not identical to,
the backend's validation errors.

## Not in S1-S3

- No import of the standalone board's items (S5, not approved: a
  separately reviewed, profile-bound, Lens-closed offline importer).
- No agent door: nothing creates or reads decisions for an agent, and the
  comment reply capability does not authorise one (S6, needs its own
  admission design).
- Discuss threads on a decision are S4 (above); still no `system` entry on
  answer, and no sending or delivery of any answer.
- No edit verb for the question, no delete verb for decisions or history.

## Tests

- `lens/stores/tests/test_action_board_schema.py`: fresh store, upgrade
  from a store as main 9a178bf9 left it (rows and objects kept, schema
  equal to fresh), rerun writes nothing, rollback on an injected failure,
  table CHECKs, append-only triggers, the refused comment store with working
  decisions examined once.
- `lens/domains/projects/tests/test_action_decisions.py`: bounds and texts,
  server-assigned keys, membership, host fields refused, insert-only, the
  counter, every legal and illegal transition, approve and change rules,
  conflicts, frozen question, history immutability, events after commit,
  nothing sent, pagination with true totals and the byte budget under
  concurrent inserts, racing writers on independent connections.
- `lens/domains/comments/tests/test_decision_threads.py`: the S4 decision
  subject, open and refusals, listing, summaries, the envelope, refusals
  once a decision is gone, enveloped replies and the agent script.
- `lens/domains/projects/tests/test_refs.py`: `D-<n>` lookup;
  `test_action_tracks.py`: the track-delete refusal (C37).
- `src/runtime/implementations/tauriDomains.actionBoard.test.ts`: exact wire
  arguments, fields never sent, result checks and refusals of malformed
  results, runtime routing, the `D-<n>` lookup type, and the fake's parity
  with the backend (create, bounds, membership, approve and change rules,
  transitions and conflicts, pages, history, the track-delete refusal).
- `src/runtime/agui/dashboardDecisionsSource.test.ts`: the dashboard's open
  first page with the true total through the real binding and the fake;
  `src/runtime/agui/dashboardNeedsYou.test.tsx`: the Decisions tab's panel
  through the real path; `scripts/dev/seed-isolated-decisions.test.mjs`: the
  dev seeding refusals and its seeds against the fake.

## Asking identity metadata and outcome delivery
Trusted local IPC may accept `asker: {kind: person|agent|system, id}` and
`linked_ticket_id` on create. These are bounded descriptive metadata, not
caller authentication: `origin`, `asked_by` and history writer provenance stay
host-stamped `local_user`. The linked ticket must exist in the same project.
`projects.action_decision_metadata_update` changes only these two fields,
checks `expected_revision` within the write transaction, and increments the
revision without changing the frozen question, answer, state or history.
Omitted fields stay unchanged; explicit null clears metadata. The authenticated
Gateway `agent_door` remains a separate follow-up. Asker-avatar presentation
awaits the approved v7 design.

Recording an answer closes current discussions but does not prohibit further
conversation on a decided decision. A follow-up reply reopens the addressed
discussion without reopening the decision. Withdrawn decisions and terminal
tickets retain their existing restrictions. A system outcome may be appended
to a closed discussion. Outcome notification targets the asking identity and
records its result independently of discussion openness; retries retain the
same recorded answer and target. Notification failure is a quiet accessible
mark with hover details and retry, never raw failure prose across the page.

 review correction: each answer transaction freezes its notification
recipient (or the absence of one), exact runtime-link row, asking identity,
message and key. Preparing a send never reads the decision's later asker or
PM. It locates the immutable answer event by its recorded revision (and may
name its answer id explicitly), so later metadata changes, reopens and answers
cannot retarget the original outcome. Retry refuses a replaced link. Answers
predating capture are not retroactively assigned a recipient. The Widget
Actionables parent retains a failed outcome and Retry after its popup closes.

## Document decision recipients
When creating questions from a plan, resolve the file owner once for the batch.
Prefer the assigned project agent, then the page owner when there is no assigned
owner or explicit clear. Otherwise use the agent issuing the request. Resolve a
unique project agent link and save its target ID as the asker. An unlinked
requester retains attribution and has no automatic delivery. Never change a
previously linked decision when recompiling a document. Discussion and answers
use the recorded asking identity. Existing answer recipients stay frozen.
