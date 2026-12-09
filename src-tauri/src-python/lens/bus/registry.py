"""The lane registry: which lanes exist, who may publish, who subscribes.

Built from loaded manifests (plus Lens core's built-in declarations). Every
rule here refuses with a :class:`BusRefused` carrying a stable reason code; the
bus logs each refusal and counts it on ``lens.core/bus`` (plan §4.2).
"""

from __future__ import annotations

import threading
from dataclasses import dataclass

from lens.bus.declarations import LaneDecl, LaneUse

CORE_PLUGIN_ID = "lens.core"


class BusRefused(RuntimeError):
    def __init__(self, reason: str, detail: str) -> None:
        self.reason = reason
        self.detail = detail
        super().__init__(f"[lens-bus] refused ({reason}): {detail}")


@dataclass(frozen=True)
class Subscription:
    """A declared subscriber of a lane (from ``laneUses``)."""

    plugin_id: str
    lane: str
    delivery: str


class LaneRegistry:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._lanes: dict[str, LaneDecl] = {}
        self._uses: dict[str, dict[str, LaneUse]] = {}   # plugin -> lane -> use
        self._enabled: set[str] = set()

    # -- registration --------------------------------------------------------
    def register(self, plugin_id: str, lanes: list[LaneDecl], uses: list[LaneUse]) -> None:
        with self._lock:
            for decl in lanes:
                if decl.plugin_id != plugin_id:
                    raise BusRefused("foreign_lane", f"{plugin_id} cannot declare {decl.full_name}")
            self.unregister(plugin_id)
            for decl in lanes:
                self._lanes[decl.full_name] = decl
            self._uses[plugin_id] = {use.lane: use for use in uses}
            self._enabled.add(plugin_id)

    def unregister(self, plugin_id: str) -> None:
        """Disabled or uninstalled: its lanes stop and it no longer holds events."""
        with self._lock:
            for name in [n for n, d in self._lanes.items() if d.plugin_id == plugin_id]:
                del self._lanes[name]
            self._uses.pop(plugin_id, None)
            self._enabled.discard(plugin_id)

    # -- reads ---------------------------------------------------------------
    def lane(self, name: str) -> LaneDecl | None:
        with self._lock:
            return self._lanes.get(name)

    def lanes(self) -> list[LaneDecl]:
        with self._lock:
            return list(self._lanes.values())

    def require_lane(self, name: str) -> LaneDecl:
        decl = self.lane(name)
        if decl is None:
            raise BusRefused("undeclared_lane", f'lane "{name}" is not declared by any loaded plugin')
        return decl

    def check_publish(self, publisher: str, lane: str, event_type: str, *, via_user: bool = False, host_write: bool = False) -> LaneDecl:
        decl = self.require_lane(lane)
        schema = decl.types.get(event_type)
        if schema is None:
            raise BusRefused("undeclared_type", f'type "{event_type}" is not declared on {lane}')
        if host_write:
            if schema != "host":
                raise BusRefused("not_host_type", f'type "{event_type}" on {lane} is not host-written')
            return decl
        if schema == "host":
            raise BusRefused("host_type", f'type "{event_type}" on {lane} is written only by the host')
        allowed = set(decl.publish)
        if publisher == decl.plugin_id and "self" in allowed:
            return decl
        if via_user and "user" in allowed and publisher == decl.plugin_id:
            return decl
        if publisher in allowed:
            return decl
        raise BusRefused("publisher_not_allowed", f"{publisher} may not publish on {lane}")

    def check_subscribe(self, plugin_id: str, lane: str) -> LaneUse | None:
        """A plugin subscribes only to lanes it lists in ``laneUses`` (its own
        lanes are always readable). Returns its use, or None for its own lane."""
        decl = self.require_lane(lane)
        with self._lock:
            use = self._uses.get(plugin_id, {}).get(lane)
        if use is not None:
            return use
        if decl.plugin_id == plugin_id or plugin_id == CORE_PLUGIN_ID:
            return None  # own lanes, and Lens core (kernel views such as the bus debug view)
        raise BusRefused("undeclared_use", f'{plugin_id} does not list "{lane}" in laneUses')

    def required_subscribers(self, lane: str) -> list[str]:
        """Enabled plugins that declared ``required`` delivery on ``lane``."""
        with self._lock:
            return sorted(
                plugin for plugin, uses in self._uses.items()
                if plugin in self._enabled and lane in uses and uses[lane].delivery == "required"
            )

    def unmet_uses(self, plugin_id: str) -> list[str]:
        """Lanes the plugin lists whose owner has not declared them: an unmet dependency."""
        with self._lock:
            return sorted(lane for lane in self._uses.get(plugin_id, {}) if lane not in self._lanes)
