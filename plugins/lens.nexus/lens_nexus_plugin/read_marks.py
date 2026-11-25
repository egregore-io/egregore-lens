"""Rail read marks: what the operator last saw in each linked conversation.

The Gateway has no unread feed and keeps no per-reader position, so Lens
keeps one: for each viewer (the Gateway and the proved local operator) and
each conversation, the newest thing the operator was shown there. A channel
keeps the message id and time of its newest shown message; an agent's chat
keeps the saved-history root and revision it had shown. Unread is worked out
from that anchor and one bounded Gateway read, never guessed:

- a channel's count is exact only while the anchor message is in the read
  page; a full page of newer messages with no anchor is a dot; an anchor
  that is not where it must be (deleted, or another channel under the reused
  name) proves nothing, so the row shows no mark;
- an agent's chat is a dot only: saved history keeps text in chunks, so no
  message count exists, and only the agent's own text output counts (the
  operator's prompts and bus deliveries are input, never unread);
- with no anchor at all (never opened in Lens), no mark: Lens does not know
  what the operator has read.

Bounded: at most ``READ_MARK_CAPACITY`` conversations per viewer, the
least recently seen dropped first. Never exposes the viewer key.
"""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import sqlite3
from typing import Any, Callable, Iterable

from lens_nexus.config import normalize_gateway_url

#: Conversations remembered per viewer (Gateway and operator); oldest go first.
READ_MARK_CAPACITY = 256

#: Messages read from a channel to place its anchor (the newest page).
THREAD_PAGE_LIMIT = 50

#: Saved-history records read from an agent's chat (the newest page).
AGENT_PAGE_LIMIT = 40

_HOOK = "nexus.recording.hook.v1"
_PROCESSING = "nexus.recording.processing.v1"
_EVIDENCE = "nexus.recording.evidence.v1"


class StaleReadMark(RuntimeError):
    """The Gateway or operator changed before the mark was stored."""


def read_viewer(gateway: str, name: str, project: str) -> str:
    """The viewer a read mark belongs to: this Gateway and this proved
    local operator (name and project). Never exposed to the renderer."""
    encoded = json.dumps(["nexus-rail-read-viewer-v1", normalize_gateway_url(gateway),
                          ["local-operator", name, project]],
                         ensure_ascii=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def thread_key(name: str) -> str:
    return json.dumps(["thread", name], ensure_ascii=True, separators=(",", ":"))


def agent_key(agent_id: str, session_id: str) -> str:
    return json.dumps(["agent", agent_id, session_id], ensure_ascii=True, separators=(",", ":"))


def _thread_anchor(anchor: Any) -> dict | None:
    if (isinstance(anchor, dict) and set(anchor) == {"messageId", "when"}
            and isinstance(anchor["messageId"], str) and anchor["messageId"]
            and type(anchor["when"]) is int and anchor["when"] > 0):
        return anchor
    return None


def _agent_anchor(anchor: Any) -> dict | None:
    if (isinstance(anchor, dict) and set(anchor) == {"rootId", "revision"}
            and isinstance(anchor["rootId"], str) and anchor["rootId"]
            and type(anchor["revision"]) is int and anchor["revision"] >= 0):
        return anchor
    return None


def _newer(kind: str, stored: dict | None, offered: dict) -> dict:
    """The anchor to keep: a late or older mark never moves it back."""
    if stored is None:
        return offered
    if kind == "thread":
        return offered if (offered["when"], offered["messageId"]) >= (stored["when"], stored["messageId"]) else stored
    if offered["rootId"] != stored["rootId"]:
        return offered  # the chat's saved history was replaced: start from what was shown
    return offered if offered["revision"] >= stored["revision"] else stored


class ReadMarks:
    def __init__(self, directory: Path, *, capacity: int = READ_MARK_CAPACITY):
        self.path = directory / "rail-read-marks.sqlite3"
        self.capacity = capacity

    @contextmanager
    def _db(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        try:
            descriptor = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            pass
        else:
            os.close(descriptor)
        connection = sqlite3.connect(self.path, timeout=2)
        try:
            connection.execute("PRAGMA synchronous=FULL")
            connection.execute("""CREATE TABLE IF NOT EXISTS read_marks (
                viewer TEXT NOT NULL, conversation TEXT NOT NULL,
                kind TEXT NOT NULL CHECK (kind IN ('thread', 'agent')),
                anchor TEXT NOT NULL, seen INTEGER NOT NULL,
                PRIMARY KEY(viewer, conversation))""")
            connection.execute("""CREATE INDEX IF NOT EXISTS read_marks_age
                ON read_marks(viewer, seen)""")
            connection.execute("BEGIN IMMEDIATE")
            yield connection
            connection.commit()
        except BaseException:
            connection.rollback()
            raise
        finally:
            connection.close()

    def record(self, viewer: str, kind: str, conversation: str, anchor: dict, *,
               now: int, current: Callable[[], bool]) -> dict:
        """Store what the operator was shown. ``current`` re-checks, inside
        the write transaction, that the Gateway and operator the mark was
        captured under are still the ones in force; otherwise nothing is
        stored. Returns the anchor now kept (never older than before)."""
        valid = _thread_anchor(anchor) if kind == "thread" else _agent_anchor(anchor) if kind == "agent" else None
        if valid is None:
            raise ValueError("read mark anchor is malformed")
        with self._db() as db:
            if not current():
                raise StaleReadMark("Gateway or operator changed; nothing recorded")
            row = db.execute("SELECT kind, anchor FROM read_marks WHERE viewer=? AND conversation=?",
                             (viewer, conversation)).fetchone()
            stored = None
            if row is not None and row[0] == kind:
                parsed = json.loads(row[1])
                stored = _thread_anchor(parsed) if kind == "thread" else _agent_anchor(parsed)
            kept = _newer(kind, stored, valid)
            db.execute("""INSERT INTO read_marks VALUES (?,?,?,?,?)
                ON CONFLICT(viewer, conversation) DO UPDATE
                SET kind=excluded.kind, anchor=excluded.anchor, seen=excluded.seen""",
                       (viewer, conversation, kind, json.dumps(kept, sort_keys=True), now))
            db.execute("""DELETE FROM read_marks WHERE viewer=? AND rowid NOT IN (
                SELECT rowid FROM read_marks WHERE viewer=?
                ORDER BY seen DESC, rowid DESC LIMIT ?)""", (viewer, viewer, self.capacity))
            return kept

    def anchors(self, viewer: str, conversations: Iterable[tuple[str, str]]) -> dict[str, dict]:
        """The stored anchors for these (kind, conversation) pairs only."""
        found: dict[str, dict] = {}
        with self._db() as db:
            for kind, conversation in conversations:
                row = db.execute("SELECT kind, anchor FROM read_marks WHERE viewer=? AND conversation=?",
                                 (viewer, conversation)).fetchone()
                if row is None or row[0] != kind:
                    continue
                parsed = json.loads(row[1])
                anchor = _thread_anchor(parsed) if kind == "thread" else _agent_anchor(parsed)
                if anchor is not None:
                    found[conversation] = anchor
        return found


def unknown(reason: str) -> dict:
    return {"state": "unknown", "reason": reason}


def thread_unread(entries: list[dict], anchor: dict | None, operator: str, *, limit: int) -> dict:
    """A channel's mark from its newest page (oldest first) and the anchor.

    Exact only while the anchor message is in the page. A page of ``limit``
    messages that are all newer than the anchor is "more than this": a dot.
    Anything else that does not hold the anchor proves nothing."""
    if anchor is None:
        return unknown("not opened in Lens yet")
    ids = [entry.get("messageId") for entry in entries]
    if any(not isinstance(value, str) or not value for value in ids) or len(set(ids)) != len(ids):
        return unknown("history has messages without an identity")
    since = None
    if anchor["messageId"] in ids:
        position = ids.index(anchor["messageId"])
        if entries[position].get("when") != anchor["when"]:
            return unknown("the last seen message changed")
        since = entries[position + 1:]
        exact = True
    else:
        mark = (anchor["when"], anchor["messageId"])
        if len(entries) < limit or any((entry.get("when"), entry["messageId"]) <= mark for entry in entries):
            # The page reaches back past the anchor and it is not there: the
            # message was deleted or this is another channel under the name.
            return unknown("the last seen message is not in this channel")
        since = entries
        exact = False
    others = sum(1 for entry in since if entry.get("from") != operator)
    if exact:
        return {"state": "read"} if others == 0 else {"state": "unread", "count": others}
    if others == 0:
        return unknown("only the operator's own messages are in reach")
    return {"state": "unread", "count": None, "atLeast": others}


def _record_kind(entry: dict) -> str:
    """'text' (the agent's own text output), 'gap', or 'other'."""
    record = entry.get("record") or {}
    schema, payload = record.get("schema"), record.get("payload") or {}
    if schema == _HOOK:
        event = payload.get("event") or entry.get("hook") or {}
        return "text" if (event.get("document") or {}).get("kind") == "text" else "other"
    if schema == _PROCESSING:
        handoff = payload.get("handoff") or entry.get("processing") or {}
        original = (handoff.get("prepared") or {}).get("originalDocument") or {}
        return "text" if handoff.get("event") == "agent.output" and original.get("kind") == "text" else "other"
    if schema == _EVIDENCE:
        if payload.get("type") == "gap":
            return "gap"
        event = (payload.get("envelope") or {}).get("event") or {}
        return "text" if event.get("type") == "agent.update" and event.get("kind") == "text" else "other"
    return "gap"


def agent_unread(page: dict, anchor: dict | None) -> dict:
    """An agent chat's mark from its newest saved-history page and the anchor
    (the root and revision the chat had shown). A dot or nothing."""
    if anchor is None:
        return unknown("not opened in Lens yet")
    head = page.get("head")
    if not isinstance(head, dict) or not isinstance(head.get("root_id"), str) or type(head.get("revision")) is not int:
        return unknown("saved history has no head")
    if head["root_id"] != anchor["rootId"]:
        return unknown("saved history was replaced")
    if head["revision"] <= anchor["revision"]:
        return {"state": "read"}
    entries = [((event.get("evidence") or {}).get("entry") or {}) for event in page.get("events") or []]
    revisions = [entry.get("revision") for entry in entries]
    if any(type(value) is not int for value in revisions):
        return unknown("saved history is malformed")
    after = [entry for entry in entries if entry["revision"] > anchor["revision"]]
    kinds = [_record_kind(entry) for entry in after]
    if "text" in kinds:
        return {"state": "unread", "count": None}
    if "gap" in kinds:
        return unknown("saved history has a gap")
    reaches_back = page.get("has_before") is False or any(value <= anchor["revision"] for value in revisions)
    return {"state": "read"} if reaches_back else unknown("newer saved history is out of reach")
