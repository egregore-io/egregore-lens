"""The one event envelope every lane carries (T-1170 plan §5).

Ids are uuidv7 (time-ordered), the hybrid clock orders events across stores and
devices without trusting wall clocks, and ``cause`` / ``corr`` let one chain be
followed end to end.
"""

from __future__ import annotations

import os
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

ACTOR_KINDS = frozenset({"user", "agent", "plugin", "system"})


def uuid7_hex() -> str:
    """RFC 9562 uuidv7 (time-ordered); works on Python < 3.14 too."""
    ms = int(time.time() * 1000) & ((1 << 48) - 1)
    rand = int.from_bytes(os.urandom(10), "big")
    value = (ms << 80) | (0x7 << 76) | ((rand >> 62) & 0xFFF) << 64 | (0b10 << 62) | (rand & ((1 << 62) - 1))
    return uuid.UUID(int=value).hex


def new_event_id() -> str:
    return "ev_" + uuid7_hex()


def new_corr_id() -> str:
    return "co_" + uuid7_hex()


class Hlc:
    """Hybrid logical clock: ``<ms:013d>-<counter:04d>-<node>``.

    Monotonic within this process; ``observe`` folds in a foreign stamp so a
    later local event always sorts after what it has seen."""

    def __init__(self, node: str) -> None:
        self._node = node
        self._ms = 0
        self._counter = 0
        self._lock = threading.Lock()

    @property
    def node(self) -> str:
        return self._node

    def now(self) -> str:
        wall = int(time.time() * 1000)
        with self._lock:
            if wall > self._ms:
                self._ms, self._counter = wall, 0
            else:
                self._counter += 1
            return f"{self._ms:013d}-{self._counter:04d}-{self._node}"

    def observe(self, stamp: str) -> None:
        try:
            ms_text, counter_text, _node = stamp.split("-", 2)
            ms, counter = int(ms_text), int(counter_text)
        except (ValueError, AttributeError):
            return
        with self._lock:
            if (ms, counter) > (self._ms, self._counter):
                self._ms, self._counter = ms, counter


def actor(kind: str, actor_id: str) -> dict[str, str]:
    if kind not in ACTOR_KINDS:
        raise ValueError(f'actor kind "{kind}" is not one of {sorted(ACTOR_KINDS)}')
    return {"kind": kind, "id": str(actor_id)}


@dataclass
class Envelope:
    id: str
    lane: str
    type: str
    seq: int
    origin: dict[str, Any]
    hlc: str
    at: str
    payload: Any
    cause: str | None = None
    corr: str | None = None
    key: str | None = None
    src: dict[str, Any] | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    def to_wire(self) -> dict[str, Any]:
        wire: dict[str, Any] = {
            "id": self.id,
            "lane": self.lane,
            "type": self.type,
            "seq": self.seq,
            "origin": self.origin,
            "hlc": self.hlc,
            "at": self.at,
            "payload": self.payload,
        }
        for name in ("cause", "corr", "key", "src"):
            value = getattr(self, name)
            if value is not None:
                wire[name] = value
        return wire

    @classmethod
    def from_wire(cls, wire: dict[str, Any]) -> "Envelope":
        return cls(
            id=wire["id"],
            lane=wire["lane"],
            type=wire["type"],
            seq=int(wire["seq"]),
            origin=wire["origin"],
            hlc=wire["hlc"],
            at=wire["at"],
            payload=wire.get("payload"),
            cause=wire.get("cause"),
            corr=wire.get("corr"),
            key=wire.get("key"),
            src=wire.get("src"),
        )

    def log_fields(self) -> str:
        """Ids and state only — never the payload (plan §12, §13)."""
        actor_info = self.origin.get("actor") or {}
        return (
            f"lane={self.lane} type={self.type} seq={self.seq} id={self.id} "
            f"hlc={self.hlc} key={self.key or '-'} corr={self.corr or '-'} "
            f"cause={self.cause or '-'} plugin={self.origin.get('plugin', '-')} "
            f"actor={actor_info.get('kind', '-')}:{actor_info.get('id', '-')}"
        )


def utc_now_iso() -> str:
    now = time.time()
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + f".{int(now * 1000) % 1000:03d}Z"
