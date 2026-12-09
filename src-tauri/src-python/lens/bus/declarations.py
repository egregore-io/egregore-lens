"""Lane declarations from ``lens-plugin.json`` (T-1170 plan §4.2).

``lanes`` declares the lanes a plugin owns; ``laneUses`` declares the lanes it
subscribes to (a dependency, Owner 2026-12-09). Violations are plugin-gate errors
with the exact fix, raised when the manifest loads.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from lens.plugin.gate import PluginGateError
from lens.plugin.interop_schema import validate_schema

LANE_NAME_RE = re.compile(r"^[a-z][a-z0-9-]{0,63}$")
TYPE_NAME_RE = re.compile(r"^[a-z][a-z0-9_.-]{0,63}$")
PLUGIN_ID_RE = re.compile(r"^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$")
LANE_REF_RE = re.compile(r"^([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+)/([a-z][a-z0-9-]{0,63})$")

LANE_KINDS = ("event", "now")
SYNC_MODES = ("local", "owned")
DELIVERY_MODES = ("live", "required")
HOST_WRITTEN = "host"

DEFAULT_MAX_PAYLOAD = 64 * 1024
MAX_PAYLOAD_LIMIT = 1024 * 1024
MAX_LANES_PER_PLUGIN = 32
MAX_USES_PER_PLUGIN = 64


@dataclass(frozen=True)
class LaneDecl:
    plugin_id: str
    name: str
    kind: str
    types: dict[str, Any]          # type name -> schema dict | "host"
    publish: tuple[str, ...]
    key: str | None
    sync: str
    max_payload: int

    @property
    def full_name(self) -> str:
        return f"{self.plugin_id}/{self.name}"


@dataclass(frozen=True)
class LaneUse:
    plugin_id: str
    lane: str
    delivery: str

    @property
    def owner(self) -> str:
        return self.lane.split("/", 1)[0]


def _gate(plugin_id: str, locus: str, problem: str, fix: str) -> PluginGateError:
    return PluginGateError(plugin_id, f"lens-plugin.json#{locus}", problem, fix)


def parse_lanes(plugin_id: str, raw: Any) -> list[LaneDecl]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise _gate(plugin_id, "lanes", "must be an array", 'Write "lanes": [ { "name": ..., "kind": ..., "types": {...} } ]')
    if len(raw) > MAX_LANES_PER_PLUGIN:
        raise _gate(plugin_id, "lanes", f"declares more than {MAX_LANES_PER_PLUGIN} lanes", "Merge lanes; a lane carries many types")
    seen: set[str] = set()
    decls: list[LaneDecl] = []
    for index, entry in enumerate(raw):
        locus = f"lanes[{index}]"
        if not isinstance(entry, dict):
            raise _gate(plugin_id, locus, "must be an object", "Declare the lane as an object")
        extra = set(entry) - {"name", "kind", "types", "publish", "key", "sync", "maxPayload"}
        if extra:
            raise _gate(plugin_id, f"{locus}.{sorted(extra)[0]}", "is not a lane field", "Remove it; lane fields are name, kind, types, publish, key, sync, maxPayload")
        name = entry.get("name")
        if not isinstance(name, str) or not LANE_NAME_RE.match(name):
            raise _gate(plugin_id, f"{locus}.name", f'"{name}" is not a valid lane name', "Use lowercase letters, digits and dashes, starting with a letter (max 64)")
        if name in seen:
            raise _gate(plugin_id, f"{locus}.name", f'lane "{name}" is declared twice', "Declare each lane once")
        seen.add(name)
        kind = entry.get("kind")
        if kind not in LANE_KINDS:
            raise _gate(plugin_id, f"{locus}.kind", f'"{kind}" is not a lane kind', 'Use "event" or "now"')
        types = entry.get("types")
        if not isinstance(types, dict) or not types:
            raise _gate(plugin_id, f"{locus}.types", "must declare at least one change type", 'Add "types": { "<type>": <schema> }; only declared types are on the feed')
        parsed_types: dict[str, Any] = {}
        for type_name, schema in types.items():
            if not TYPE_NAME_RE.match(type_name):
                raise _gate(plugin_id, f"{locus}.types.{type_name}", "is not a valid type name", "Use lowercase letters, digits, dots, dashes or underscores (max 64)")
            if schema == HOST_WRITTEN:
                if kind != "event":
                    raise _gate(plugin_id, f"{locus}.types.{type_name}", 'host-written types are only allowed on "event" lanes', "Remove it or make the lane an event lane")
                parsed_types[type_name] = HOST_WRITTEN
                continue
            try:
                validate_schema(schema)
            except (ValueError, TypeError) as err:
                raise _gate(plugin_id, f"{locus}.types.{type_name}", f"has an invalid payload schema ({err})", "Use the bounded schema subset documented in src/plugin/schema/README.md") from err
            parsed_types[type_name] = schema
        publish = entry.get("publish", ["self"])
        if not isinstance(publish, list) or not publish or any(not isinstance(p, str) for p in publish):
            raise _gate(plugin_id, f"{locus}.publish", "must be a non-empty array of publishers", 'Use ["self"], "user", or other plugin ids')
        for publisher in publish:
            if publisher not in ("self", "user") and not PLUGIN_ID_RE.match(publisher):
                raise _gate(plugin_id, f"{locus}.publish", f'"{publisher}" is not a publisher', 'Use "self", "user" or a plugin id')
        key = entry.get("key")
        if key is not None and (not isinstance(key, str) or not key):
            raise _gate(plugin_id, f"{locus}.key", "must be a payload field name", 'Name the payload field holding the entity id, e.g. "itemId"')
        sync = entry.get("sync", "local")
        if sync not in SYNC_MODES:
            raise _gate(plugin_id, f"{locus}.sync", f'"{sync}" is not a sync mode', 'Use "local" or "owned"')
        if sync == "owned" and kind == "now":
            raise _gate(plugin_id, f"{locus}.sync", "now lanes never sync", 'Remove "sync" or make it "local"')
        max_payload = entry.get("maxPayload", DEFAULT_MAX_PAYLOAD)
        if isinstance(max_payload, bool) or not isinstance(max_payload, int) or not 1 <= max_payload <= MAX_PAYLOAD_LIMIT:
            raise _gate(plugin_id, f"{locus}.maxPayload", "must be bytes between 1 and 1048576", "Store large content as a blob and carry a reference")
        decls.append(LaneDecl(
            plugin_id=plugin_id, name=name, kind=kind, types=parsed_types,
            publish=tuple(publish), key=key, sync=sync, max_payload=max_payload,
        ))
    return decls


def parse_lane_uses(plugin_id: str, raw: Any) -> list[LaneUse]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise _gate(plugin_id, "laneUses", "must be an array", 'Write "laneUses": [ { "lane": "<plugin-id>/<lane>" } ]')
    if len(raw) > MAX_USES_PER_PLUGIN:
        raise _gate(plugin_id, "laneUses", f"lists more than {MAX_USES_PER_PLUGIN} lanes", "Use fewer lanes")
    seen: set[str] = set()
    uses: list[LaneUse] = []
    for index, entry in enumerate(raw):
        locus = f"laneUses[{index}]"
        if not isinstance(entry, dict):
            raise _gate(plugin_id, locus, "must be an object", 'Write { "lane": "<plugin-id>/<lane>", "delivery": "live" }')
        extra = set(entry) - {"lane", "delivery"}
        if extra:
            raise _gate(plugin_id, f"{locus}.{sorted(extra)[0]}", "is not a laneUses field", "Remove it; fields are lane and delivery")
        lane = entry.get("lane")
        if not isinstance(lane, str) or not LANE_REF_RE.match(lane):
            raise _gate(plugin_id, f"{locus}.lane", f'"{lane}" is not a lane name', 'Use "<plugin-id>/<lane>", e.g. "lens.core/app"')
        if lane in seen:
            raise _gate(plugin_id, f"{locus}.lane", f'"{lane}" is listed twice', "List each lane once")
        seen.add(lane)
        delivery = entry.get("delivery", "live")
        if delivery not in DELIVERY_MODES:
            raise _gate(plugin_id, f"{locus}.delivery", f'"{delivery}" is not a delivery mode', 'Use "live" (catch up from tables) or "required" (every event held until acked)')
        uses.append(LaneUse(plugin_id=plugin_id, lane=lane, delivery=delivery))
    return uses


def parse_manifest_lanes(plugin_id: str, lanes: Any, lane_uses: Any) -> tuple[list[LaneDecl], list[LaneUse]]:
    return parse_lanes(plugin_id, lanes), parse_lane_uses(plugin_id, lane_uses)
