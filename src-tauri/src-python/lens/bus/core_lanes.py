"""Lens core's own lanes (Owner 2026-12-09: "there should also be a lens core lane").

Declared here because core has no manifest; same shape and rules as plugin lanes.
"""

from __future__ import annotations

from lens.bus.declarations import LaneDecl, parse_lanes
from lens.bus.registry import CORE_PLUGIN_ID

_OBJ = {"type": "object"}
_STR = {"type": "string", "maxLength": 256}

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
        "name": "settings", "kind": "event", "key": "key",
        "types": {"setting.changed": {"type": "object", "properties": {"key": _STR}, "required": ["key"]}},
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
