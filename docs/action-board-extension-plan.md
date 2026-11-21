# Action Board Extension Plan

Action Board should be the first real bundled extension, not a mock surface. It should
ship only when it is backed by persisted state, contributes through the
extension system, and can hand work to Egregore intentionally.

Extension-system contract: see [Extensions](extensions.md).

## Product Shape

- Action Board is a unified tracker for human, agent, mixed, and unassigned work.
- Unassigned action items live in a staging area until a human or agent owner is
  chosen. Synced and captured action items should land in staging by default when
  ownership is unclear.
- Action Board has four first-class views over the same persisted action item store:
  List, Kanban, Calendar, and Projects.
- An action item can be manual, chat-assisted, or queued for background execution.
- Agent execution is opt-in per action item. The board is not automatically an agent
  runner.
- Action Board may be pinned into the rail only after the extension contribution and
  layout state are real.
- The left rail, header navigation, side panels, and workspace shell stay
  available while Action Board is open.
- Action detail belongs in Lens's real right-side `side` slot as a transient
  surface, not as an internal column inside the Action Board page.

## Data Model

Initial action item fields:

- `id`
- `workspace_id`
- `title`
- `description`
- `status`: `staging`, `todo`, `doing`, `running`, `review`, `rework`, `done`, `cancelled`
- `owner`: `human`, `agent`, `mixed`, `unassigned`
- `execution_mode`: `manual`, `assist_in_chat`, `run_in_background`
- `priority`
- `assignee`
- `assigned_agent_id`
- `assigned_workflow_id`
- `labels`
- `due_date`
- `scheduled_start`
- `scheduled_end`
- `estimate_minutes`
- `parent_action_item_id`
- `project_id`
- `egregore_project_id`
- `repo_id`
- `repo_url`
- `branch`
- `linked_file_paths`
- `linked_session_ids`
- `linked_pull_request`
- `linked_issue`
- `created_at`
- `updated_at`
- `completed_at`
- `source`
- `external_id`
- `metadata`

Execution fields for background work:

- `run_id`
- `session_id`
- `branch`
- `last_agent_status`
- `last_agent_error`
- `last_agent_event_at`

View state should not fork the action item model. Each view stores only preferences
such as filters, sort, grouping, date range, selected action item, and visible columns.

## Storage

Start with a Lens-owned persisted action item store. Do not keep action item state in React
component state except for local form drafts.

Required operations:

- `listActionItems(workspaceId)`
- `createActionItem(input)`
- `updateActionItem(id, patch)`
- `moveActionItem(id, status)`
- `reorderActionItem(id, beforeId | afterId)`
- `scheduleActionItem(id, scheduledStart, scheduledEnd)`
- `deleteActionItem(id)`
- `requestActionExecution(id, options)`
- `listActionRuns(id)`
- `listActionEvents(id)`

## Event-Driven Execution

Action Board should not run an internal polling loop that scans for work.
The board is the source of truth for Lens-owned action state, so internal
execution should be pub/sub over persisted action events.

Core rule:

```text
Action command -> persisted action item mutation -> action event
Action event   -> subscribed projector / runner / UI / bridge handler
```

Initial event kinds:

- `action.created`
- `action.updated`
- `action.status_changed`
- `action.assigned`
- `action.execution_requested`
- `action.run.queued`
- `action.run.started`
- `action.run.event`
- `action.run.completed`
- `action.run.failed`
- `action.review_requested`
- `source.item_seen`
- `source.item_changed`
- `source.sync_completed`

Internal subscribers:

- Projection subscriber: rebuilds List, Kanban, Calendar, Projects, counts, and
  left-rail badges from the same action store/log.
- Execution subscriber: reacts to `action.execution_requested`, creates a run
  record, and hands the run to Egregore through session runner or workflow APIs.
- Review subscriber: moves successful agent work into `review`, not directly
  into `done`.
- Context subscriber: exposes the selected action item or current board slice as
  explicit context/scaffold contribution later.

The execution subscriber should be edge-triggered by events, not level-triggered
by repeatedly scanning the database. If a worker crashes, recovery can replay
unacked action events or query incomplete run records on startup. That recovery
pass is not the normal scheduling model.

Relationship to the Egregore universal event bus:

- Lens owns the Action Board item store and durable action activity log.
- Egregore owns runtime ordering, session execution, workflow execution, PACT,
  tool/scaffold delivery, and runtime bus messages.
- When Action Board starts a background agent or workflow run, Lens records an
  Action Board event and then calls the Egregore runtime boundary. Egregore then
  emits its own runtime bus/session events.
- Action Board run history stores references to Egregore `session_id`, `run_id`,
  bus/debug cursors, artifacts, and review state. It should not duplicate
  Egregore execution semantics.

Delivery guarantees for Action Board events:

- Append events durably before notifying subscribers.
- Include idempotency keys for external source items and run requests.
- Treat subscribers as at-least-once. Handlers must be idempotent.
- Keep large payloads behind artifact refs or provider metadata, not inline in
  every event.
- Never let an agent completion event mark an action item `done` unless an
  explicit board policy allows it. The default is `review`.

## Capture Assistant

Action Board should start with a minimal circular add affordance. Clicking it
opens a compact choice between `Manual` and `Aided`. `Manual` creates a normal
action item and opens the detail editor. `Aided` expands into a chat-shaped
capture bar using the same `ComposerInput` component as the slim composer shown
when a scaffold such as File Manager is maximized.

Implementation and usage contract: see
[Action Board Assistant](action-board-assistant.md).

Initial behavior:

- Accept natural task text, bullet lists, copied notes, or short directives.
- Route aided capture through a saved Action Board assistant profile/agent.
- Return structured JSON patches that Action Board validates and persists.
- Create one or more action items through the same store operation as manual
  creation.
- Collapse back to the circular add affordance after creation.
- Open the created or selected action in the real right-side Action detail
  surface.
- Assistant-created items default to staging if ownership is unclear.
- The assistant can link items to Egregore projects, saved agents, workflows,
  repos, sessions, files, and external source records.
- Do not render a fake long-running bot conversation. The bar is a capture and
  formatting affordance over a real assistant run.

## Connections And Sync

Action Board should support connected action sources as a first-class part of the
product. This is more sync/connect than one-time import.

Initial connected sources:

- Linear
- TickTick

Future connected sources:

- Google Tasks
- Google Calendar / other calendar `.ics` feeds
- Lens notes
- Microsoft To Do / Microsoft Tasks
- Outlook Calendar

Connection principles:

- Every connected item gets a `source` and provider-specific external id.
- Sync should be repeatable without duplicating action items.
- Provider metadata belongs in `metadata`; the common fields stay normalized.
- Lens should only add local execution tags to connected action items: owner,
  execution mode, agent/human assignment, repo/file/session links, and review
  state.
- Sync does not automatically mean "agent should do this." The user marks what
  should be done by a human, an agent, or both inside Lens.
- Polling is allowed only inside source adapters such as Linear, TickTick, or
  calendar sync. Those adapters publish idempotent `source.*` deltas into Action
  Board; the rest of Lens reacts through events.
- Linear issues should sync as connected action items/issues, but Linear should not be
  the source of truth for Lens execution. Lens keeps local owner/execution tags,
  repo/worktree links, background-run state, review status, and agent logs.
- The first Linear slice can be manual linking with `linear_key` and `linear_url`.
  API sync should reuse the same action item model once connector credentials
  and provider settings exist.
- Calendar connections create schedule/due-date action item records only when the user
  chooses to track them as action items.

## Extension Contribution

The bundled Action Board extension should eventually declare:

- Surface: `action_board`
- Commands: `action_board.create`, `action_board.open`, `action_board.pin`, `action_board.switch_view`
- Tools: `action.create`, `action.update`, `action.move`, `action.enqueue_run`
- Scaffold/context provider: selected action item summary and current board slice
- Settings: default owner, default execution mode, background-run policy

Implementation rule:

- Action Board must be registered through the extension registry.
- The shell may open generic extension surfaces, but it should not hard-code an
  `action-board` page as a core Lens page.
- The rail entry should be derived from extension surface contributions. Pinning
  can later promote the contributed surface into the main rail.

## UI

Extensions management page:

- Shows Action Board as planned until the persisted store and surface exist.
- Does not show Open or Pin actions for mock data.

Action Board surface:

- Uses the normal Lens shell.
- Avoids the oversized intro header shown in the prototype.
- Top area should be compact: title, search, filters, create button, and view
  switcher.
- Action item cards should support status, owner, execution mode, and review state.

Creation modes:

- Manual create opens a blank action item.
- Auto format create accepts natural language and drafts structured action item fields such
  as title, owner, execution mode, due date, project, repository, branch, and
  file links.
- Auto formatted action items should be reviewable before save.
- If auto format cannot infer an owner, the action item enters Staging.
- For connected action items, auto format should add Lens-local execution tags without
  overwriting the external source.

### List View

The List view is the default operational view. It should feel like a dense work
queue, not a marketing dashboard.

Primary use:

- Quickly scan all open work.
- Create and edit action items.
- Filter by owner, execution mode, label, status, project, and assignee.
- Sort by priority, due date, updated time, or manual order.
- Select an action item and open its detail panel.

Layout:

- Compact toolbar.
- Table/list with stable columns.
- Optional grouped sections such as Today, Upcoming, Blocked, Review, Done.
- Detail drawer or inline side region inside the surface, not the global right
  panel.

### Kanban View

Kanban is a status projection of the same action items.

Primary use:

- Move work across workflow states.
- Review agent-completed action items before marking done.
- See WIP by status.

Default columns:

- `todo`
- `doing`
- `review`
- `done`

Rules:

- Dragging across columns updates `status`.
- Reordering within a column updates manual order.
- Agent-run action items should land in `review`, not `done`, unless policy explicitly
  allows automatic completion.
- Cards should be compact and show owner, execution mode, due date, and agent
  state when present.

### Calendar View

Calendar is a schedule projection of action items with dates.

Primary use:

- Plan when work should happen.
- See due dates and scheduled blocks.
- Spot overloaded days.

Modes:

- Month for due-date overview.
- Week for planned execution windows.
- Day/agenda for focused work.

Rules:

- Action items with `scheduled_start` and `scheduled_end` render as time blocks.
- Action items with only `due_date` render as due markers.
- Dragging to a calendar slot updates schedule fields, not action item status.
- Background agent runs can reserve a schedule block but should still expose
  queue/run status separately.

### Projects View

Projects is a grouped planning view over Egregore projects.

Primary use:

- See work grouped by actual Egregore project.
- Understand which repo/workspace each project maps to.
- Triage synced/captured action items into the correct project.
- Open project-level action context before starting human or agent work.

Rules:

- Project grouping uses `egregore_project_id`, not an arbitrary text label.
- An action item may have no project yet; those action items appear in Staging.
- Project cards should show repo/workspace, open count, background queue count,
  and review count.
- Linking to an Egregore project should make repo/workspace context available to
  action item detail and agent execution.

### Shared Task Detail

Every view opens the same action item detail model:

- title
- description
- status
- owner
- execution mode
- assignee
- labels
- priority
- due date
- schedule
- related files/sessions
- agent run history
- event log

The action item detail editor must be reusable across Action Board, Kanban, Calendar, chat cards,
and future command palette flows.

### Staging Area

Staging is the inbox for unassigned or unresolved work.

Action items enter staging when:

- They are synced from a connected source without a clear owner.
- They are captured from chat or notes before triage.
- A provider source lacks enough metadata to place them confidently.
- A human intentionally clears the owner.

Staging actions:

- Assign owner.
- Choose execution mode.
- Attach repo/file/session context.
- Move into a project.
- Delete or merge duplicates.

### Issue-Like Expansion

Action Board should be able to expand into richer work items without becoming a full
Jira clone.

Issue-like action item detail should support:

- linked repository
- branch/worktree
- file paths
- sessions/conversations
- related PR or issue URL
- execution/run history
- activity log
- checklist/subtasks later

The core action list should stay light. The richer issue fields belong in task
detail and integrations.

## Agent Flow

Manual action items:

- Tracked by humans only.

Assist in chat:

- Opens or references the action item in the current chat.
- The human stays in control of execution.

Run in background:

- Publishes `action.execution_requested`.
- The execution subscriber creates a run record and queues a background Egregore
  run through session runner or workflow APIs.
- Creates a run record and event log.
- Updates action item status only through explicit policy.
- Human review remains the gate before `done`.

## Implementation Order

Current implementation status:

- Done: bundled extension registry contribution, generic extension surface mounting,
  action items persisted in the Lens store, TickTick-style List view, Kanban view,
  Calendar projection, Projects projection, shared detail editor, manual Linear
  linking fields, Egregore project selection, local background-run metadata, and
  quick-add parsing for owner/project/due/priority/repo/file hints.
- Storage (see `docs/contracts/action-board-store.md`): action items live in the
  `action_items` table of `cache/ui-cache.sqlite3` behind the
  `projects.action_item*` IPC verbs; legacy localStorage items are migrated once
  and localStorage is only a fallback read cache. Despite the file name these
  tables are non-rebuildable product data. Tracks (`action_tracks`, per project)
  and an item's optional `trackId` (`action_items.track_id`) have backend
  storage and verbs, and tasks and tracks have `T-<n>`/`TR-<n>` display
  aliases. Comments on a task use the core comment threads
  (`docs/contracts/comment-threads.md`). No UI uses them yet.
- Not done: TickTick API sync, Linear API sync,
  true drag/reorder operations, extension pin persistence, selected-item context
  contribution, durable action event log/pub-sub dispatch, background Egregore run
  queue integration, source poll adapters, and review/run automation policy.

1. Add action item persistence. Done: the Lens store via IPC (see Storage
   above).
2. Add a durable action event log and in-process subscriber dispatcher.
3. Add IPC operations once the local board shape stabilizes.
4. Add Linear-linked action item fields and source filtering.
5. Add TickTick connection/sync pipeline and review screen.
6. Link action items to actual Egregore projects.
7. Build the real Action Board surface shell with the compact toolbar and view switcher.
8. Implement List view from persisted data.
9. Add create/edit/delete and shared action item detail.
10. Implement Kanban view as a projection over the same store.
11. Implement Calendar view using `due_date` and schedule fields.
12. Implement Projects view grouped by Egregore project.
13. Add the bundled extension manifest for Action Board.
14. Add real pin-to-rail state for extension surfaces.
15. Add scaffold/context contribution for selected action items.
16. Add `action.execution_requested` subscriber that creates run records and
    calls Egregore session runner/workflow APIs.
17. Add source poll adapters for Linear/TickTick that emit idempotent `source.*`
    events instead of directly mutating UI state.
18. Add review workflow and run policy controls.
