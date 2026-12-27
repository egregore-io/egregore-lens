"""What was done on a ticket, one entry per piece of work.

An entry is found by ticket, source, kind and key (a build's run number) and is
changed in place. What a kind means is its writer's affair: this file knows keys
and states only. Beside the entries stands one small record per ticket, so that
the strip on a card needs no entries.
"""
from __future__ import annotations

import hashlib
import hmac
import re
import time
from collections.abc import Callable, Iterable
from typing import Any

from pydantic import Field

from lens.plugin.data import Filter, LensRecord, OrderBy

LANE = "lens.activity/entries"
RECENT = 10
#: Work that never said how it ended is not running for ever.
LOST_AFTER_MS = 24 * 3600 * 1000
ENDED = ("passed", "failed")
_SETTLED = {"running": 0, "not_run": 1, "passed": 2, "failed": 2}

_WORD = {
    "source": re.compile(r"[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+"),
    "kind": re.compile(r"[a-z][a-z0-9_-]*"),
    "key": re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]*"),
    "commit": re.compile(r"[0-9a-f]{7,64}"),
}


class NotYours(ValueError):
    pass


class Entry(LensRecord):
    __store__ = "entries"
    __collection__ = "entries"

    item_id: str
    source: str
    kind: str
    key: str
    label: str
    state: str
    by: str
    by_name: str
    started_at: int
    finished_at: int | None = None
    duration_s: int | None = None
    log_path: str | None = None
    commit: str | None = None
    write_key: str | None = None


class Ticket(LensRecord):
    """Its running work and its last few, newest last: [key, state, started, finished]."""
    __store__ = "entries"
    __collection__ = "tickets"

    running: list[list[Any]] = Field(default_factory=list)
    recent: list[list[Any]] = Field(default_factory=list)


def _line(value: str | None, name: str) -> str | None:
    if value is None:
        return None
    text = value.strip()
    if not text or not text.isprintable():
        raise ValueError(f"{name} must be one line of text")
    if name in _WORD and not _WORD[name].fullmatch(text):
        raise ValueError(f"{name} is not valid")
    return text


def _hash(write_key: str) -> str:
    return hashlib.sha256(write_key.encode()).hexdigest()


def as_wire(entry: Entry, now_ms: int) -> dict[str, Any]:
    """An entry as others see it: never the writer's key."""
    lost = entry.state == "running" and now_ms - entry.started_at > LOST_AFTER_MS
    return {
        "id": entry.id, "itemId": entry.item_id, "source": entry.source, "kind": entry.kind, "key": entry.key,
        "label": entry.label, "by": entry.by, "byName": entry.by_name,
        "state": "not_run" if lost else entry.state,
        "startedAt": entry.started_at, "finishedAt": entry.finished_at, "durationS": entry.duration_s,
        "logPath": entry.log_path, "commit": entry.commit, "revision": entry.revision,
    }


def summary(rows: Iterable[Iterable[Any]], now_ms: int) -> dict[str, Any]:
    """The strip of a card: how many run, how the last one ended, the last ten."""
    known = {row[0]: list(row) for row in rows}
    ordered = sorted(known.values(), key=lambda row: (row[2], row[0]))
    states = [("not_run" if row[1] == "running" and now_ms - row[2] > LOST_AFTER_MS else row[1], row) for row in ordered]
    ended = [row for state, row in states if state in ENDED]
    last = max(ended, key=lambda row: row[3] or row[2], default=None)
    return {
        "running": sum(state == "running" for state, _ in states),
        "last": last[1] if last else None,
        "recent": [state for state, _ in states[-RECENT:]],
        "lastAt": next((at for at, (_, row) in enumerate(states[-RECENT:]) if row is last), None),
    }


class Entries:
    def __init__(self, data: Any, lanes: Any, *, clock: Callable[[], float] = time.time) -> None:
        self._data, self._lanes, self._clock = data, lanes, clock

    def now_ms(self) -> int:
        return int(self._clock() * 1000)

    def of(self, item_id: str) -> list[Entry]:
        return self._data.collection(Entry).query(filters=[Filter("item_id", "eq", item_id)])

    def tickets(self) -> dict[str, Ticket]:
        return {row.id: row for row in self._data.collection(Ticket).list()}

    def ticket(self, item_id: str) -> Ticket | None:
        return self._data.collection(Ticket).get(item_id)

    def set(self, item_id: str, *, by: str | None, by_name: str = "", source: str, kind: str, key: str, state: str,
            label: str | None = None, log_path: str | None = None, commit: str | None = None,
            duration_s: int | None = None, write_key: str | None = None) -> Entry:
        """Create or change one entry and return what is stored.

        ``by`` is the proven agent, or None. Only that agent, or whoever has the
        key the entry was made with, may change it. An entry never goes back:
        the same message again, or a late one, changes nothing.
        """
        if state not in _SETTLED:
            raise ValueError("state is not valid")
        source, kind, key = (_line(value, name) for value, name in ((source, "source"), (kind, "kind"), (key, "key")))
        label, log_path, commit = _line(label, "label"), _line(log_path, "logPath"), _line(commit, "commit")
        now = self.now_ms()
        entry_id = hashlib.sha256("\0".join((item_id, source, kind, key)).encode()).hexdigest()[:32]
        with self._data.transaction(store="entries") as tx:
            entries, tickets = tx.collection(Entry), tx.collection(Ticket)
            stored = entries.get(entry_id)
            if stored is None:
                if not by:
                    raise NotYours("Only an agent of this computer can write here, and this one is not known")
                ended = state != "running"
                stored = entries.create(Entry(
                    id=entry_id, item_id=item_id, source=source, kind=kind, key=key, label=label or key, state=state,
                    by=by, by_name=by_name or by, log_path=log_path, commit=commit,
                    started_at=now - (duration_s or 0) * 1000 if ended else now,
                    finished_at=now if ended else None, duration_s=duration_s if ended else None,
                    write_key=_hash(write_key) if write_key else None,
                ))
            else:
                known = bool(write_key and stored.write_key and hmac.compare_digest(_hash(write_key), stored.write_key))
                if not known and by != stored.by:
                    raise NotYours("This entry belongs to another agent")
                change: dict[str, Any] = {}
                if _SETTLED[state] > _SETTLED[stored.state]:
                    change = {"state": state, "finished_at": now,
                              "duration_s": duration_s if duration_s is not None else (now - stored.started_at) // 1000}
                if change or (state == stored.state == "running"):
                    change |= {name: value for name, value in (("log_path", log_path), ("commit", commit), ("label", label))
                               if value is not None and value != getattr(stored, name)}
                if not change:
                    return stored
                stored = entries.update(entry_id, expected_revision=stored.revision, **change)
            newest = entries.query(filters=[Filter("item_id", "eq", item_id)], order_by=[OrderBy("started_at", desc=True)], limit=RECENT)
            running = entries.query(filters=[Filter("item_id", "eq", item_id), Filter("state", "eq", "running")])
            record = {"recent": [_brief(row) for row in reversed(newest)], "running": [_brief(row) for row in running]}
            ticket = tickets.get(item_id)
            if ticket is None:
                tickets.create(Ticket(id=item_id, **record))
            else:
                tickets.update(item_id, expected_revision=ticket.revision, **record)
        return stored

    def publish(self, entry: Entry, strip: dict[str, Any]) -> None:
        self._lanes.publish(LANE, "entry.changed", {
            "itemId": entry.item_id, "entry": as_wire(entry, self.now_ms()), "strip": strip}, key=entry.item_id)


def _brief(entry: Entry) -> list[Any]:
    return [entry.key, entry.state, entry.started_at, entry.finished_at]
