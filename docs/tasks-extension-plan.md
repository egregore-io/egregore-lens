# Tasks Extension Plan

Tasks should be the first real bundled extension, not a mock surface. It should
ship only when it is backed by persisted state, contributes through the
extension system, and can hand work to Egregore intentionally.

## Product Shape

- Tasks is a unified tracker for human, agent, mixed, and unassigned work.
- Tasks has three first-class views over the same persisted task store:
  Tasks, Kanban, and Calendar.
- A task can be manual, chat-assisted, or queued for background execution.
- Agent execution is opt-in per task. The board is not automatically an agent
  runner.
- Tasks may be pinned into the rail only after the extension contribution and
  layout state are real.
- The left rail, header navigation, side panels, and workspace shell stay
  available while Tasks is open.

## Data Model

Initial task fields:

- `id`
- `workspace_id`
- `title`
- `description`
- `status`: `todo`, `doing`, `review`, `done`
- `owner`: `human`, `agent`, `mixed`, `unassigned`
- `execution_mode`: `manual`, `assist_in_chat`, `run_in_background`
- `priority`
- `assignee`
- `labels`
- `due_date`
- `scheduled_start`
- `scheduled_end`
- `estimate_minutes`
- `parent_task_id`
- `project_id`
- `created_at`
- `updated_at`
- `completed_at`
- `source`
- `metadata`

Execution fields for background work:

- `run_id`
- `session_id`
- `branch`
- `last_agent_status`
- `last_agent_error`
- `last_agent_event_at`

View state should not fork the task model. Each view stores only preferences
such as filters, sort, grouping, date range, selected task, and visible columns.

## Storage

Start with a Lens-owned persisted task store. Do not keep task state in React
component state except for local form drafts.

Required operations:

- `listTasks(workspaceId)`
- `createTask(input)`
- `updateTask(id, patch)`
- `moveTask(id, status)`
- `reorderTask(id, beforeId | afterId)`
- `scheduleTask(id, scheduledStart, scheduledEnd)`
- `deleteTask(id)`
- `enqueueTaskRun(id)`
- `listTaskEvents(id)`

## Extension Contribution

The bundled Tasks extension should eventually declare:

- Surface: `tasks`
- Commands: `tasks.create`, `tasks.open`, `tasks.pin`, `tasks.switch_view`
- Tools: `task.create`, `task.update`, `task.move`, `task.enqueue_run`
- Scaffold/context provider: selected task summary and current board slice
- Settings: default owner, default execution mode, background-run policy

## UI

Extensions management page:

- Shows Tasks as planned until the persisted store and surface exist.
- Does not show Open or Pin actions for mock data.

Tasks surface:

- Uses the normal Lens shell.
- Avoids the oversized intro header shown in the prototype.
- Top area should be compact: title, search, filters, create button, and view
  switcher.
- Task cards should support status, owner, execution mode, and review state.

### Tasks View

The Tasks view is the default operational view. It should feel like a dense work
queue, not a marketing dashboard.

Primary use:

- Quickly scan all open work.
- Create and edit tasks.
- Filter by owner, execution mode, label, status, project, and assignee.
- Sort by priority, due date, updated time, or manual order.
- Select a task and open its detail panel.

Layout:

- Compact toolbar.
- Table/list with stable columns.
- Optional grouped sections such as Today, Upcoming, Blocked, Review, Done.
- Detail drawer or inline side region inside the surface, not the global right
  panel.

### Kanban View

Kanban is a status projection of the same tasks.

Primary use:

- Move work across workflow states.
- Review agent-completed tasks before marking done.
- See WIP by status.

Default columns:

- `todo`
- `doing`
- `review`
- `done`

Rules:

- Dragging across columns updates `status`.
- Reordering within a column updates manual order.
- Agent-run tasks should land in `review`, not `done`, unless policy explicitly
  allows automatic completion.
- Cards should be compact and show owner, execution mode, due date, and agent
  state when present.

### Calendar View

Calendar is a schedule projection of tasks with dates.

Primary use:

- Plan when work should happen.
- See due dates and scheduled blocks.
- Spot overloaded days.

Modes:

- Month for due-date overview.
- Week for planned execution windows.
- Day/agenda for focused work.

Rules:

- Tasks with `scheduled_start` and `scheduled_end` render as time blocks.
- Tasks with only `due_date` render as due markers.
- Dragging to a calendar slot updates schedule fields, not task status.
- Background agent runs can reserve a schedule block but should still expose
  queue/run status separately.

### Shared Task Detail

Every view opens the same task detail model:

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

The detail editor must be reusable across Tasks, Kanban, Calendar, chat cards,
and future command palette flows.

## Agent Flow

Manual tasks:

- Tracked by humans only.

Assist in chat:

- Opens or references the task in the current chat.
- The human stays in control of execution.

Run in background:

- Queues a background Egregore run.
- Creates a run record and event log.
- Updates task status only through explicit policy.
- Human review remains the gate before `done`.

## Implementation Order

1. Add task persistence and IPC operations.
2. Build the real Tasks surface shell with the compact toolbar and view switcher.
3. Implement Tasks view from persisted data.
4. Add create/edit/delete and shared task detail.
5. Implement Kanban view as a projection over the same store.
6. Implement Calendar view using `due_date` and schedule fields.
7. Add the bundled extension manifest for Tasks.
8. Add real pin-to-rail state for extension surfaces.
9. Add scaffold/context contribution for selected tasks.
10. Add background execution queue integration.
11. Add event logs and review workflow.
