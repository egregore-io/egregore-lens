"""Lens core's own lanes ("there should also be a lens core lane").

Declared here because core has no manifest; same shape and rules as plugin lanes.
"""

from __future__ import annotations

from lens.bus.declarations import LaneDecl, parse_lanes
from lens.bus.registry import CORE_PLUGIN_ID

_OBJ = {"type": "object"}
_STR = {"type": "string", "maxLength": 256}
_KEYED = {"type": "object", "properties": {"key": _STR}, "required": ["key"]}

CORE_LANES = [
    {
        "name": "app", "kind": "now",
        "types": {
            "window.state": {"type": "object", "properties": {"windowId": _STR, "state": _STR}, "required": ["windowId", "state"]},
            "focus.changed": {"type": "object", "properties": {"windowId": _STR, "surface": _STR}},
        },
    },
    {
        "name": "plugins", "kind": "event", "key": "pluginId",
        "types": {
            "plugin.loaded": {"type": "object", "properties": {"pluginId": _STR, "version": _STR}, "required": ["pluginId"]},
            "plugin.failed": {"type": "object", "properties": {"pluginId": _STR, "error": {"type": "string", "maxLength": 2048}}, "required": ["pluginId"]},
            "plugin.unloaded": {"type": "object", "properties": {"pluginId": _STR}, "required": ["pluginId"]},
        },
    },
    {
        # Saved settings: profiles, agents, scaffold profiles and configs, and
        # a live session's instructions and agent settings. Each notice carries
        # the record's id as "key" plus the fields the old change notice had;
        # windows re-read (audit D4).
        "name": "settings", "kind": "event", "key": "key",
        "types": {
            "setting.changed": _KEYED,
            "profile.changed": _KEYED,
            "agent.changed": _KEYED,
            "scaffold_profile.changed": _KEYED,
            "scaffold_configs.changed": _KEYED,
            "instructions.changed": _KEYED,
            "agent_settings.changed": _KEYED,
        },
    },
    {
        # Per-session notices, keyed by session (D1).
        "name": "sessions", "kind": "event", "key": "session_id",
        "types": {
            "display_shape.updated": {"type": "object", "properties": {"session_id": _STR}, "required": ["session_id"]},
            "session.changed": {"type": "object", "properties": {"session_id": _STR}, "required": ["session_id"]},
            "session.file_restored": {"type": "object", "properties": {"session_id": _STR}, "required": ["session_id"]},
        },
    },
    {
        # Project, Nerve Center document, and plan-comment notices (D2).
        "name": "projects", "kind": "event", "key": "key",
        "types": {
            "project.changed": _KEYED,
            "doc.changed": _KEYED,
            "plan_comment.changed": _KEYED,
        },
    },
    {
        # Comment-thread & file-review live updates across all subjects (D3).
        "name": "comments", "kind": "event", "key": "threadId",
        "types": {
            "comment.added": {
                "type": "object",
                "properties": {
                    "threadId": _STR,
                    "subjectKind": _STR,
                    "subjectKey": {"type": "string", "maxLength": 1024},
                    "change": _STR,
                    "entryId": _STR,
                },
                "required": ["threadId", "subjectKind", "subjectKey", "change", "entryId"],
            },
            "thread.changed": {
                "type": "object",
                "properties": {
                    "threadId": _STR,
                    "subjectKind": _STR,
                    "subjectKey": {"type": "string", "maxLength": 1024},
                    "change": _STR,
                },
                "required": ["threadId"],
            },
            "review.changed": {
                "type": "object",
                "properties": {
                    "threadId": _STR,
                    "subjectKind": _STR,
                    "subjectKey": {"type": "string", "maxLength": 1024},
                    "path": {"type": "string", "maxLength": 1024},
                    "change": _STR,
                },
                "required": ["threadId"],
            },
        },
    },
    {
        # Approval / control request lifecycle (D5).
        "name": "controls", "kind": "event", "key": "requestId",
        "types": {
            "control.request": {"type": "object", "properties": {"requestId": _STR}, "required": ["requestId"]},
            "control.resolved": {"type": "object", "properties": {"requestId": _STR}, "required": ["requestId"]},
        },
    },
    {
        # Cross-project Needs-you attention queue lifecycle and
        # pushed Projects badge count.
        "name": "needs-you", "kind": "event", "key": "id",
        "types": {
            "needs_you.created": {
                "type": "object",
                "properties": {"id": _STR, "type": _STR, "reason": {"type": "string", "maxLength": 512}},
                "required": ["id", "type"],
            },
            "needs_you.updated": {
                "type": "object",
                "properties": {"id": _STR, "type": _STR},
                "required": ["id", "type"],
            },
            "needs_you.resolved": {
                "type": "object",
                "properties": {"id": _STR, "type": _STR},
                "required": ["id", "type"],
            },
            "needs_badge.changed": {
                "type": "object",
                "properties": {
                    "id": _STR,
                    "count": {"type": "integer", "minimum": 0},
                    "decisions": {"type": "integer", "minimum": 0},
                    "tickets": {"type": "integer", "minimum": 0},
                    "revision": {"type": "integer", "minimum": 0},
                },
                "required": ["id", "count", "decisions", "tickets", "revision"],
            },
        },
    },
    {
        "name": "sync", "kind": "now",
        "types": {"sync.status": _OBJ},
    },
    {
        "name": "bus", "kind": "now",
        "types": {"bus.alarm": _OBJ, "bus.refusals": _OBJ, "bus.expired": _OBJ},
    },
]


def core_lane_declarations() -> list[LaneDecl]:
    return parse_lanes(CORE_PLUGIN_ID, CORE_LANES)
