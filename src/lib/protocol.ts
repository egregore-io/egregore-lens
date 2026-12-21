// The Lens event protocol — the ONE home for the wire strings.
//
// Mirrors src-tauri/src-python/lens/protocol.py; the two files are kept in
// sync by hand, so change them together.

// --- UI session-event kinds (bridge -> frontend) ---------------------------

export const SESSION_EVENT_KINDS = [
  "session_created",
  "user_message",
  "assistant_delta",
  "assistant_message",
  "response_segment",
  "snapshot",
  "runtime_state",
  "pact_projection_updated",
  "ui_state_patch",
  "tool_start",
  "tool_output",
  "tool_end",
  "tool_error",
  "tool_event",
  "error",
] as const;

export type SessionEventKind = (typeof SESSION_EVENT_KINDS)[number];

export const SESSION_CREATED = "session_created";
export const USER_MESSAGE = "user_message";
export const ASSISTANT_DELTA = "assistant_delta";
export const ASSISTANT_MESSAGE = "assistant_message";
export const RESPONSE_SEGMENT = "response_segment";
export const SNAPSHOT = "snapshot";
export const RUNTIME_STATE = "runtime_state";
export const PACT_PROJECTION_UPDATED = "pact_projection_updated";
export const UI_STATE_PATCH = "ui_state_patch";
export const TOOL_START = "tool_start";
export const TOOL_OUTPUT = "tool_output";
export const TOOL_END = "tool_end";
export const TOOL_ERROR = "tool_error";
export const TOOL_EVENT = "tool_event";

// --- Stream channels --------------------------------------------------------

export const CHANNEL_CONTENT = "content";
export const CHANNEL_REASONING = "reasoning";
export const CHANNEL_INTERNAL_THOUGHT = "internal_thought";

export type LiveResponseChannel =
  | typeof CHANNEL_CONTENT
  | typeof CHANNEL_REASONING
  | typeof CHANNEL_INTERNAL_THOUGHT;

// --- Task-control channels (bridge -> frontend forwarders) ------------------
// See internal/plans (egregore-v2): lens-task-control-integration.

export const CONTROL_REQUEST_CHANNEL = "control-request";
export const CONTROL_RESOLVED_CHANNEL = "control-resolved";
export const TASK_OUTPUT_CHANNEL = "task-output";
export const TASK_LIFECYCLE_CHANNEL = "task-lifecycle";

// --- Egregore bus fact kinds -----------------------------------------------

export const SESSION_AGENT_LANE_FACT_PREFIX = "session.agent.lane.";
export const SESSION_AGENT_LANE_UPSERTED_FACT = "session.agent.lane.upserted";
export const SESSION_AGENT_LANE_REMOVED_FACT = "session.agent.lane.removed";
export const SESSION_AGENT_LANE_STATUS_CHANGED_FACT = "session.agent.lane.status.changed";
export const SESSION_AGENT_LANE_FACTS = [
  SESSION_AGENT_LANE_UPSERTED_FACT,
  SESSION_AGENT_LANE_REMOVED_FACT,
  SESSION_AGENT_LANE_STATUS_CHANGED_FACT,
] as const;

// --- App bus endpoint -------------------------------------------------------

// Per-subscriber app bus channel: the backend emits on `${BUS_CHANNEL_PREFIX}${channelId}`.
// MUST match BUS_CHANNEL_PREFIX in lens/runtime/egregore_adapter/bus_endpoint.py.
export const BUS_CHANNEL_PREFIX = "bus:";

/**
 * Window event the app's global AG-UI consumer dispatches when the backend
 * reports `projects_changed` (an AG-UI CUSTOM event on the global `agui`
 * channel; there is no dedicated "projects_changed" transport channel).
 * `detail` is the change payload, e.g. `{id: <projectId>, runtime_link_added}`.
 */
export const LENS_PROJECTS_REFRESH_EVENT = "lens:projects-refresh";

/**
 * Window event the app's global AG-UI consumer dispatches when the backend
 * reports `action_items_changed` (an AG-UI CUSTOM event on the global `agui`
 * channel, sent by every action item create/update/delete; there is no
 * dedicated "action_items_changed" transport channel). `detail` is the change
 * payload, e.g. `{id: <actionId>, created | updated | deleted: true}`. The
 * Action Board store is its one listener.
 */
export const LENS_ACTION_ITEMS_REFRESH_EVENT = "lens:action-items-refresh";

/**
 * Window event the app's global AG-UI consumer dispatches when the backend
 * reports `comment_threads_changed` (an AG-UI CUSTOM event on the global
 * `agui` channel, sent after every committed comment thread write and when a
 * task is deleted with its threads; there is no dedicated transport channel).
 * `detail` is the change payload, e.g. `{threadId, subjectKind, subjectKey,
 * change}`. The core comments port (`src/ports/comments`) is its listener.
 */
export const LENS_COMMENT_THREADS_REFRESH_EVENT = "lens:comment-threads-refresh";

/**
 * Window event dispatched whenever `lens.core/needs-you` changes (created,
 * updated, resolved, or gap resync). Consumers (Needs-you badge/panel) re-read
 * `projects.needs_you_list`.
 */
export const LENS_NEEDS_YOU_REFRESH_EVENT = "lens:needs-you-refresh";

/**
 * Window event dispatched ONLY when a genuinely new or superseded Needs-you
 * item fires (`needs_you.created`), for desktop notification / toast hooks.
 */
export const LENS_NEEDS_YOU_NOTIFY_EVENT = "lens:needs-you-notify";

/**
 * Window event dispatched when `lens.core/needs-you` pushes `needs_badge.changed`
 * (or emits a resync gap). Carries `{ count, decisions, tickets, revision }`
 * directly on live changes (zero follow-up RPCs) or `{ resync: true, reason }`
 * on reconnect gaps.
 */
export const LENS_PROJECTS_NEEDS_BADGE_EVENT = "lens:projects-needs-badge";
