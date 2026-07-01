"""The Lens event protocol — the ONE home for the wire strings.

Mirrored by ``src/lib/protocol.ts`` on the frontend; the two files are kept in
sync by hand, so change them together.

Two vocabularies live here:

- **UI session events** — what the bridge emits to the frontend as
  ``session_event`` payloads, and the stream channel names attached to deltas.
  The channel values must match what egregore stamps into stream-chunk
  metadata (``egregore/core/agent/base/streaming_ops.py``).
- **Egregore bus facts** — what the runtime publishes on
  ``egregore.core.bus``; the bridge consumes these (``session.turn.completed``
  carries the final assistant text in ``payload["content"]`` and the session
  id in ``fact.meta["session_id"]``).
"""

from __future__ import annotations

from typing import Any

# --- UI session-event kinds (bridge -> frontend) ---------------------------

SESSION_CREATED = "session_created"
USER_MESSAGE = "user_message"
ASSISTANT_DELTA = "assistant_delta"
ASSISTANT_MESSAGE = "assistant_message"
AUX_LANE_TURN = "aux_lane_turn"
SNAPSHOT = "snapshot"
RUNTIME_STATE = "runtime_state"
PACT_PROJECTION_UPDATED = "pact_projection_updated"
UI_STATE_PATCH = "ui_state_patch"
TOOL_START = "tool_start"
TOOL_OUTPUT = "tool_output"
TOOL_END = "tool_end"
TOOL_ERROR = "tool_error"
TOOL_EVENT = "tool_event"

# Tool kinds that belong on the chat timeline.
CHAT_TOOL_EVENT_KINDS = (TOOL_START, TOOL_END, TOOL_EVENT, TOOL_ERROR)

# Kinds that participate in the chat/tool timeline query.
CHAT_TIMELINE_EVENT_KINDS = (
    USER_MESSAGE,
    ASSISTANT_MESSAGE,
    TOOL_START,
    TOOL_END,
    TOOL_ERROR,
)

# Live projections that must never be persisted in the durable event log.
TRANSIENT_EVENT_KINDS = frozenset({ASSISTANT_DELTA, SNAPSHOT})

# --- Stream channels --------------------------------------------------------

CHANNEL_CONTENT = "content"
CHANNEL_REASONING = "reasoning"
CHANNEL_INTERNAL_THOUGHT = "internal_thought"

# Providers/chunk layers use several aliases for reasoning; normalize at the
# first boundary so only the canonical channel names cross the wire.
REASONING_CHANNEL_ALIASES = frozenset(
    {"reasoning", "reasoning_content", "thinking", "thought"}
)


def normalize_channel(value: Any) -> str | None:
    """Collapse channel aliases to the canonical channel names.

    The raw stream transport (egregore's slim Delta) calls its content
    channel "text"; the UI protocol calls it "content".
    """

    if value is None:
        return None
    text = str(value)
    if text in REASONING_CHANNEL_ALIASES:
        return CHANNEL_REASONING
    if text == "text":
        return CHANNEL_CONTENT
    return text


# --- Egregore bus fact kinds (runtime -> bus; bridge consumes) --------------

SESSION_TURN_QUEUED_FACT = "session.turn.queued"
SESSION_TURN_STARTED_FACT = "session.turn.started"
SESSION_TURN_COMPLETED_FACT = "session.turn.completed"
SESSION_TURN_ERRORED_FACT = "session.turn.errored"
SESSION_TURN_CANCELLED_FACT = "session.turn.cancelled"
SESSION_AGENT_LANE_FACT_PREFIX = "session.agent.lane."
SESSION_AGENT_LANE_UPSERTED_FACT = "session.agent.lane.upserted"
SESSION_AGENT_LANE_REMOVED_FACT = "session.agent.lane.removed"
SESSION_AGENT_LANE_STATUS_CHANGED_FACT = "session.agent.lane.status.changed"
SESSION_CREATED_FACT = "session.created"
SESSION_LOADED_FACT = "session.loaded"
SESSION_RESUMED_FACT = "session.resumed"
TOOL_CALL_STARTED_FACT = "tool.call.started"
TOOL_CALL_COMPLETED_FACT = "tool.call.completed"
TOOL_CALL_FAILED_FACT = "tool.call.failed"
TOOL_TASK_STARTED_FACT = "tool.task.started"
TOOL_TASK_COMPLETED_FACT = "tool.task.completed"
TOOL_TASK_FAILED_FACT = "tool.task.failed"
TOOL_TASK_DEFERRED_FACT = "tool.task.deferred"
TOOL_TASK_OUTPUT_FACT = "tool.task.output"

# Task-control integration (internal/plans/2026-06-10-lens-task-control-
# integration-handoff.md): control requests/resolutions ride the bus; Lens
# must surface audience != "model" requests or nobody will.
CONTROL_REQUEST_FACT = "control.request"
CONTROL_RESOLVED_FACT = "control.resolved"
CONTEXT_OP_FACT_PREFIX = "context."

TOOL_TASK_LIFECYCLE_FACTS = frozenset({
    TOOL_TASK_STARTED_FACT,
    TOOL_TASK_COMPLETED_FACT,
    TOOL_TASK_FAILED_FACT,
    TOOL_TASK_DEFERRED_FACT,
})

SESSION_AGENT_LANE_FACTS = frozenset({
    SESSION_AGENT_LANE_UPSERTED_FACT,
    SESSION_AGENT_LANE_REMOVED_FACT,
    SESSION_AGENT_LANE_STATUS_CHANGED_FACT,
})

# Frontend channels for the task-control forwarders (work item A.1).
CONTROL_REQUEST_CHANNEL = "control-request"
CONTROL_RESOLVED_CHANNEL = "control-resolved"
TASK_OUTPUT_CHANNEL = "task-output"
TASK_LIFECYCLE_CHANNEL = "task-lifecycle"


def fact_session_id(fact: Any) -> str | None:
    """The session a bus fact belongs to.

    Typed facts carry a flat ``session_id`` field (on the envelope payload
    dataclass or on the bare fact); older envelopes stamped it into
    ``fact.meta``.
    """

    meta = getattr(fact, "meta", None)
    if isinstance(meta, dict):
        value = meta.get("session_id")
        if value:
            return str(value)
    payload = getattr(fact, "payload", None)
    if payload is not None:
        value = (
            payload.get("session_id")
            if isinstance(payload, dict)
            else getattr(payload, "session_id", None)
        )
        if value:
            return str(value)
    value = getattr(fact, "session_id", None)
    return str(value) if value else None
