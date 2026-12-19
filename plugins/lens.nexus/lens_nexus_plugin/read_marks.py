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
- the first time the rail learns of a conversation for a viewer, it keeps a
  BASELINE anchor: the conversation's newest message (an agent's chat: its
  saved-history head), so what arrives after it is unread. A channel whose
  whole newest page is later than the viewer's first sight (created since)
  is unread from its first message (the ``origin`` anchor). A baseline is
  stored as such (``source = 'baseline'``), only where no anchor exists, and
  is not a read by the operator; opening the conversation replaces it.

Bounded: at most ``READ_MARK_CAPACITY`` conversations per viewer, the
least recently seen dropped first, and ``VIEWER_CAPACITY`` viewers, the
oldest dropped with their marks. Never exposes the viewer key.

The lane inbox (card T-248) keeps its read state in the same store, for the
same viewer: per agent chat, when the inbox first saw it (``since``), the
newest item it had to show then (``anchor``: what came before it is not new;
a Lens restart replays a live lane, so arrival times alone cannot say this)
and which delivered items the viewer opened or, for a failed delivery,
dismissed. Item ids are the Gateway's message ids.
Bounded the same way: ``READ_MARK_CAPACITY`` agent chats per viewer and
``INBOX_ITEM_CAPACITY`` items per chat, the least recently marked dropped
first (a dropped item that arrived after ``since`` shows as new again).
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

#: Viewers (Gateway and operator pairs) remembered; the oldest go first, with their marks.
VIEWER_CAPACITY = 64

#: Before the first message: everything in the conversation is after it.
ORIGIN = {"origin": True}

#: Inbox items remembered per agent chat and viewer; oldest marks go first.
INBOX_ITEM_CAPACITY = 2048

#: Inbox items one mark may name.
INBOX_MARK_LIMIT = 256

#: Message creation times remembered per Gateway (a fact of the Gateway, not
#: of a viewer); the least recently used go first.
INBOX_TIME_CAPACITY = 16384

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


def inbox_key(agent_id: str, session_id: str) -> str:
    return json.dumps(["inbox", agent_id, session_id], ensure_ascii=True, separators=(",", ":"))


def _thread_anchor(anchor: Any) -> dict | None:
    if anchor == ORIGIN:
        return ORIGIN
    if (isinstance(anchor, dict) and set(anchor) == {"messageId", "when"}
            and isinstance(anchor["messageId"], str) and anchor["messageId"]
            and type(anchor["when"]) is int and anchor["when"] > 0):
        return anchor
    return None


def _agent_anchor(anchor: Any) -> dict | None:
    if anchor == ORIGIN:
        return ORIGIN
    if (isinstance(anchor, dict) and set(anchor) == {"rootId", "revision"}
            and isinstance(anchor["rootId"], str) and anchor["rootId"]
            and type(anchor["revision"]) is int and anchor["revision"] >= 0):
        return anchor
    return None


def _stored_anchor(kind: str, text: Any) -> dict | None:
    """A stored anchor, or None when the row is corrupt (it is then skipped
    by reads and overwritten by the next mark)."""
    try:
        parsed = json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return None
    return _thread_anchor(parsed) if kind == "thread" else _agent_anchor(parsed)


def _times_usable(entries: list[dict]) -> bool:
    return all(type(entry.get("when")) is int and entry["when"] > 0 for entry in entries)


def _newer(kind: str, stored: dict | None, offered: dict) -> dict:
    """The anchor to keep: a late or older mark never moves it back."""
    if stored is None or stored == ORIGIN:
        return offered
    if offered == ORIGIN:
        return stored
    if kind == "thread":
        # Same millisecond: the later mark is the later message (ids are random).
        return offered if offered["when"] >= stored["when"] else stored
    if offered["rootId"] != stored["rootId"]:
        return offered  # the chat's saved history was replaced: start from what was shown
    return offered if offered["revision"] >= stored["revision"] else stored


_INITIALIZED_DBS: set[tuple[str, int, int]] = set()


class ReadMarks:
    def __init__(self, directory: Path, *, host_data: Any = None, capacity: int = READ_MARK_CAPACITY):
        from lens.plugin.data import open_relational_handle

        self.path = directory / "rail-read-marks.sqlite3"
        self.capacity = capacity
        self._handle = open_relational_handle(
            owner_plugin="lens.nexus",
            slug="read-marks",
            tables=("read_marks", "read_viewers", "inbox_views", "inbox_times", "inbox_items", "rail_unread_cache"),
            durability="product",
            storage_class="durable",
            retention="keep",
            host_data=host_data,
            path_override=self.path,
        )

    def _ensure_schema(self, connection: sqlite3.Connection, db_key: tuple[str, int, int]) -> None:
        if db_key in _INITIALIZED_DBS:
            return
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("""CREATE TABLE IF NOT EXISTS read_marks (
            viewer TEXT NOT NULL, conversation TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('thread', 'agent')),
            anchor TEXT NOT NULL, seen INTEGER NOT NULL,
            source TEXT NOT NULL CHECK (source IN ('seen', 'baseline')),
            PRIMARY KEY(viewer, conversation))""")
        connection.execute("""CREATE INDEX IF NOT EXISTS read_marks_age
            ON read_marks(viewer, seen)""")
        # When the rail first saw each viewer: what is newer is new to them.
        connection.execute("""CREATE TABLE IF NOT EXISTS read_viewers (
            viewer TEXT PRIMARY KEY, since INTEGER NOT NULL)""")
        # The lane inbox: when it first saw each agent chat for a viewer,
        # and the items that viewer opened or dismissed there.
        connection.execute("""CREATE TABLE IF NOT EXISTS inbox_views (
            viewer TEXT NOT NULL, conversation TEXT NOT NULL,
            since INTEGER NOT NULL, seen INTEGER NOT NULL, anchor TEXT,
            PRIMARY KEY(viewer, conversation))""")
        # Creation times of inbox items, read from their Gateway once.
        connection.execute("""CREATE TABLE IF NOT EXISTS inbox_times (
            gateway TEXT NOT NULL, item TEXT NOT NULL,
            created INTEGER NOT NULL, seen INTEGER NOT NULL,
            PRIMARY KEY(gateway, item))""")
        connection.execute("""CREATE TABLE IF NOT EXISTS inbox_items (
            viewer TEXT NOT NULL, conversation TEXT NOT NULL, item TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('read', 'dismissed')), seen INTEGER NOT NULL,
            PRIMARY KEY(viewer, conversation, item))""")
        # T-1825: persisted computed rail unread marks keyed by (viewer, conversation)
        # and validated by the caller's exact change signal (lastAt + anchor).
        connection.execute("""CREATE TABLE IF NOT EXISTS rail_unread_cache (
            viewer TEXT NOT NULL, conversation TEXT NOT NULL,
            signal TEXT NOT NULL, mark_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(viewer, conversation))""")
        connection.execute("""CREATE INDEX IF NOT EXISTS rail_unread_cache_age
            ON rail_unread_cache(viewer, updated_at)""")
        _INITIALIZED_DBS.add(db_key)

    @contextmanager
    def _db(self):
        connection = self._handle.open(
            mode="rw",
            timeout=2.0,
            isolation_level=None,
            synchronous="FULL",
            journal_mode=None,
        )
        db_key = self._handle.stat_key()
        try:
            if db_key is not None:
                self._ensure_schema(connection, db_key)
            else:
                self._ensure_schema(connection, ("", 0, 0))
            connection.execute("BEGIN IMMEDIATE")
            yield connection
            connection.execute("COMMIT")
        except BaseException:
            if connection.in_transaction:
                connection.execute("ROLLBACK")
            raise
        finally:
            connection.close()

    @contextmanager
    def _read_db(self):
        if not self._handle.exists():
            yield None
            return
        connection = self._handle.open(
            mode="rw",
            timeout=2.0,
            isolation_level=None,
            journal_mode=None,
        )
        db_key = self._handle.stat_key()
        try:
            if db_key is None or db_key not in _INITIALIZED_DBS:
                self._ensure_schema(connection, db_key or ("", 0, 0))
            yield connection
        finally:
            connection.close()

    def record(self, viewer: str, kind: str, conversation: str, anchor: dict, *,
               now: int, current: Callable[[], bool]) -> dict:
        """Store what the operator was shown. ``current`` re-checks, inside
        the write transaction, that the Gateway and operator the mark was
        captured under are still the ones in force; otherwise nothing is
        stored. Returns the anchor now kept (never older than before)."""
        return self._write(viewer, kind, conversation, anchor, now=now, current=current, source="seen")

    def baseline(self, viewer: str, kind: str, conversation: str, anchor: dict, *,
                 now: int, current: Callable[[], bool]) -> dict:
        """The rail's first sight of a conversation: kept only where no
        anchor exists (never over what was seen), stored as a baseline, not
        a read. Same in-transaction identity check. Returns the anchor kept."""
        return self._write(viewer, kind, conversation, anchor, now=now, current=current, source="baseline")

    def viewer_since(self, viewer: str, *, now: int, current: Callable[[], bool]) -> int:
        """When the rail first saw this viewer (recorded now if never)."""
        with self._db() as db:
            if not current():
                raise StaleReadMark("Gateway or operator changed; nothing recorded")
            row = db.execute("SELECT since FROM read_viewers WHERE viewer=?", (viewer,)).fetchone()
            if row is not None:
                return row[0]
            db.execute("INSERT INTO read_viewers VALUES (?,?)", (viewer, now))
            dropped = [value for (value,) in db.execute(
                """SELECT viewer FROM read_viewers WHERE rowid NOT IN (
                   SELECT rowid FROM read_viewers ORDER BY since DESC, rowid DESC LIMIT ?)""",
                (VIEWER_CAPACITY,)).fetchall()]
            for value in dropped:
                db.execute("DELETE FROM read_viewers WHERE viewer=?", (value,))
                db.execute("DELETE FROM read_marks WHERE viewer=?", (value,))
                db.execute("DELETE FROM rail_unread_cache WHERE viewer=?", (value,))
                db.execute("DELETE FROM inbox_views WHERE viewer=?", (value,))
                db.execute("DELETE FROM inbox_items WHERE viewer=?", (value,))
            return now

    def _write(self, viewer: str, kind: str, conversation: str, anchor: dict, *,
               now: int, current: Callable[[], bool], source: str) -> dict:
        valid = _thread_anchor(anchor) if kind == "thread" else _agent_anchor(anchor) if kind == "agent" else None
        if valid is None:
            raise ValueError("read mark anchor is malformed")
        with self._db() as db:
            if not current():
                raise StaleReadMark("Gateway or operator changed; nothing recorded")
            row = db.execute("SELECT kind, anchor FROM read_marks WHERE viewer=? AND conversation=?",
                             (viewer, conversation)).fetchone()
            stored = _stored_anchor(kind, row[1]) if row is not None and row[0] == kind else None
            if source == "baseline" and stored is not None:
                return stored
            kept = _newer(kind, stored, valid)
            db.execute("""INSERT INTO read_marks VALUES (?,?,?,?,?,?)
                ON CONFLICT(viewer, conversation) DO UPDATE
                SET kind=excluded.kind, anchor=excluded.anchor, seen=excluded.seen, source=excluded.source""",
                       (viewer, conversation, kind, json.dumps(kept, sort_keys=True), now, source))
            db.execute(
                "DELETE FROM rail_unread_cache WHERE viewer=? AND conversation=?",
                (viewer, conversation),
            )
            db.execute("""DELETE FROM read_marks WHERE viewer=? AND rowid NOT IN (
                SELECT rowid FROM read_marks WHERE viewer=?
                ORDER BY seen DESC, rowid DESC LIMIT ?)""", (viewer, viewer, self.capacity))
            return kept

    def _inbox_view(self, db, viewer: str, conversation: str, now: int) -> int:
        """The inbox's first sight of this chat for the viewer (kept now if
        none), its use time refreshed; the least recently used chats beyond
        the capacity are dropped with their items."""
        row = db.execute("SELECT since FROM inbox_views WHERE viewer=? AND conversation=?",
                         (viewer, conversation)).fetchone()
        since = row[0] if row is not None else now
        db.execute("""INSERT INTO inbox_views VALUES (?,?,?,?,NULL)
            ON CONFLICT(viewer, conversation) DO UPDATE SET seen=excluded.seen""",
                   (viewer, conversation, since, now))
        dropped = [value for (value,) in db.execute(
            """SELECT conversation FROM inbox_views WHERE viewer=? AND rowid NOT IN (
               SELECT rowid FROM inbox_views WHERE viewer=? ORDER BY seen DESC, rowid DESC LIMIT ?)""",
            (viewer, viewer, self.capacity)).fetchall()]
        for value in dropped:
            db.execute("DELETE FROM inbox_views WHERE viewer=? AND conversation=?", (viewer, value))
            db.execute("DELETE FROM inbox_items WHERE viewer=? AND conversation=?", (viewer, value))
        return since

    def inbox(self, viewer: str, conversation: str, *, now: int, current: Callable[[], bool]) -> dict:
        """The viewer's inbox read state for one agent chat: ``since`` (the
        first sight, recorded now if never) and the opened and dismissed item
        ids. Same in-transaction identity check as the rail marks."""
        with self._db() as db:
            if not current():
                raise StaleReadMark("Gateway or operator changed; nothing recorded")
            since = self._inbox_view(db, viewer, conversation, now)
            anchor = db.execute("SELECT anchor FROM inbox_views WHERE viewer=? AND conversation=?",
                                (viewer, conversation)).fetchone()[0]
            read: list[str] = []
            dismissed: list[str] = []
            for item, state in db.execute(
                    "SELECT item, state FROM inbox_items WHERE viewer=? AND conversation=? ORDER BY seen, rowid",
                    (viewer, conversation)).fetchall():
                (dismissed if state == "dismissed" else read).append(item)
            return {"since": since, "anchor": anchor, "read": read, "dismissed": dismissed}

    def inbox_mark(self, viewer: str, conversation: str, items: Iterable[str], state: str, *,
                   now: int, current: Callable[[], bool]) -> None:
        """Record items as opened (``read``) or, for a failed delivery,
        ``dismissed`` (which is also read). A dismissal is never undone by a
        later open. Bounded per chat, the least recently marked dropped."""
        if state not in ("read", "dismissed", "anchor"):
            raise ValueError("inbox mark state is malformed")
        ids = list(dict.fromkeys(items))
        if not ids or len(ids) > INBOX_MARK_LIMIT or any(
                not isinstance(item, str) or not item or len(item) > 256 for item in ids):
            raise ValueError("inbox mark items are malformed")
        if state == "anchor" and len(ids) != 1:
            raise ValueError("an inbox anchor is one item")
        with self._db() as db:
            if not current():
                raise StaleReadMark("Gateway or operator changed; nothing recorded")
            self._inbox_view(db, viewer, conversation, now)
            if state == "anchor":
                # The newest item when the inbox first had items to show:
                # what came before it is not new. Kept once, never moved.
                db.execute("""UPDATE inbox_views SET anchor=? WHERE viewer=? AND conversation=?
                    AND anchor IS NULL""", (ids[0], viewer, conversation))
                return
            for item in ids:
                db.execute("""INSERT INTO inbox_items VALUES (?,?,?,?,?)
                    ON CONFLICT(viewer, conversation, item) DO UPDATE
                    SET seen=excluded.seen,
                        state=CASE WHEN inbox_items.state='dismissed' THEN 'dismissed' ELSE excluded.state END""",
                           (viewer, conversation, item, state, now))
            db.execute("""DELETE FROM inbox_items WHERE viewer=? AND conversation=? AND rowid NOT IN (
                SELECT rowid FROM inbox_items WHERE viewer=? AND conversation=?
                ORDER BY seen DESC, rowid DESC LIMIT ?)""",
                       (viewer, conversation, viewer, conversation, INBOX_ITEM_CAPACITY))

    def inbox_times(self, gateway: str, items: Iterable[str], *, now: int) -> dict[str, int]:
        """The creation times kept for these items on this Gateway."""
        found: dict[str, int] = {}
        gateway = normalize_gateway_url(gateway)
        with self._db() as db:
            for item in dict.fromkeys(items):
                row = db.execute("SELECT created FROM inbox_times WHERE gateway=? AND item=?",
                                 (gateway, item)).fetchone()
                if row is not None:
                    found[item] = row[0]
                    db.execute("UPDATE inbox_times SET seen=? WHERE gateway=? AND item=?", (now, gateway, item))
        return found

    def keep_inbox_times(self, gateway: str, times: dict[str, int], *, now: int) -> None:
        """Keep creation times read from the Gateway; bounded, the least
        recently used dropped first."""
        gateway = normalize_gateway_url(gateway)
        rows = [(gateway, item, created, now) for item, created in times.items()
                if isinstance(item, str) and item and len(item) <= 256 and type(created) is int and created > 0]
        if not rows:
            return
        with self._db() as db:
            db.executemany("""INSERT INTO inbox_times VALUES (?,?,?,?)
                ON CONFLICT(gateway, item) DO UPDATE SET created=excluded.created, seen=excluded.seen""", rows)
            db.execute("""DELETE FROM inbox_times WHERE rowid NOT IN (
                SELECT rowid FROM inbox_times ORDER BY seen DESC, rowid DESC LIMIT ?)""", (INBOX_TIME_CAPACITY,))

    def anchors(self, viewer: str, conversations: Iterable[tuple[str, str]]) -> dict[str, dict]:
        """The stored anchors for these (kind, conversation) pairs only."""
        pairs = list(conversations)
        if not pairs:
            return {}
        found: dict[str, dict] = {}
        with self._read_db() as db:
            if db is None:
                return {}
            keys = list(dict.fromkeys(conv for _, conv in pairs))
            kind_by_key = {conv: kind for kind, conv in pairs}
            placeholders = ",".join("?" for _ in keys)
            rows = db.execute(
                f"SELECT conversation, kind, anchor FROM read_marks "
                f"WHERE viewer=? AND conversation IN ({placeholders})",
                (viewer, *keys),
            ).fetchall()
            for conversation, stored_kind, raw_anchor in rows:
                expected_kind = kind_by_key.get(conversation)
                if stored_kind != expected_kind:
                    continue
                anchor = _stored_anchor(expected_kind, raw_anchor)
                if anchor is not None:
                    found[conversation] = anchor
        return found

    def cached_marks(self, viewer: str, conversations: Iterable[str]) -> dict[str, tuple[str, dict]]:
        """Persisted computed rail unread marks keyed by conversation -> (signal, mark)."""
        keys = list(dict.fromkeys(conversations))
        if not keys:
            return {}
        found: dict[str, tuple[str, dict]] = {}
        with self._read_db() as db:
            if db is None:
                return {}
            placeholders = ",".join("?" for _ in keys)
            rows = db.execute(
                f"SELECT conversation, signal, mark_json FROM rail_unread_cache "
                f"WHERE viewer=? AND conversation IN ({placeholders})",
                (viewer, *keys),
            ).fetchall()
            for conversation, signal, mark_json in rows:
                if not isinstance(signal, str):
                    continue
                try:
                    parsed = json.loads(mark_json)
                except (json.JSONDecodeError, TypeError):
                    continue
                if isinstance(parsed, dict) and parsed.get("state") in ("read", "unread"):
                    found[conversation] = (signal, parsed)
        return found

    def put_cached_marks(
        self,
        viewer: str,
        entries: Iterable[tuple[str, str, dict]],
        *,
        now: int,
        current: Callable[[], bool],
    ) -> None:
        """Persist computed rail unread marks under the same in-transaction viewer fence."""
        rows = [
            (viewer, conversation, signal, json.dumps(mark, sort_keys=True), now)
            for conversation, signal, mark in entries
            if isinstance(conversation, str)
            and conversation
            and isinstance(signal, str)
            and isinstance(mark, dict)
            and mark.get("state") in ("read", "unread")
        ]
        if not rows:
            return
        with self._db() as db:
            if not current():
                raise StaleReadMark("Gateway or operator changed; nothing recorded")
            db.executemany(
                """INSERT INTO rail_unread_cache (viewer, conversation, signal, mark_json, updated_at)
                   VALUES (?,?,?,?,?)
                   ON CONFLICT(viewer, conversation) DO UPDATE
                   SET signal=excluded.signal, mark_json=excluded.mark_json, updated_at=excluded.updated_at""",
                rows,
            )
            db.execute(
                """DELETE FROM rail_unread_cache WHERE viewer=? AND rowid NOT IN (
                   SELECT rowid FROM rail_unread_cache WHERE viewer=?
                   ORDER BY updated_at DESC, rowid DESC LIMIT ?)""",
                (viewer, viewer, self.capacity),
            )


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
    if not _times_usable(entries):
        return unknown("history has messages without a usable time")
    since = None
    if anchor == ORIGIN:
        since = entries
        exact = len(entries) < limit
    elif anchor["messageId"] in ids:
        position = ids.index(anchor["messageId"])
        if entries[position].get("when") != anchor["when"]:
            return unknown("the last seen message changed")
        since = entries[position + 1:]
        exact = True
    else:
        # Only an EARLIER message proves the page reaches back past the anchor:
        # same-millisecond neighbours are not ordered by their ids.
        if len(entries) < limit or any(entry["when"] < anchor["when"] for entry in entries):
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


def thread_baseline(entries: list[dict], since: int) -> dict | None:
    """The anchor for a channel the rail sees for the first time: its newest
    message, unless every message in reach is later than the viewer's first
    sight (``since``), when the channel is new to them: the origin. None when
    the history has messages without an identity."""
    ids = [entry.get("messageId") for entry in entries]
    if any(not isinstance(value, str) or not value for value in ids) or len(set(ids)) != len(ids):
        return None
    if not _times_usable(entries):
        return None
    if not any(entry["when"] <= since for entry in entries):
        return ORIGIN
    # The page is oldest first: in a same-millisecond tie the later entry is newer.
    latest = max(entry["when"] for entry in entries)
    newest = [entry for entry in entries if entry["when"] == latest][-1]
    return {"messageId": newest["messageId"], "when": newest["when"]}


def agent_baseline(page: dict) -> dict | None:
    """The anchor for an agent's chat seen for the first time: its saved-
    history head, or the origin when it has no saved history yet."""
    head = page.get("head")
    if head is None and not page.get("events"):
        return ORIGIN
    if not isinstance(head, dict) or not isinstance(head.get("root_id"), str) or not head["root_id"] \
            or type(head.get("revision")) is not int or head["revision"] < 0:
        return None
    return {"rootId": head["root_id"], "revision": head["revision"]}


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
    if anchor == ORIGIN and head is None and not page.get("events"):
        return {"state": "read"}
    if not isinstance(head, dict) or not isinstance(head.get("root_id"), str) or type(head.get("revision")) is not int:
        return unknown("saved history has no head")
    origin = anchor == ORIGIN
    floor = -1 if origin else anchor["revision"]
    if not origin and head["root_id"] != anchor["rootId"]:
        return unknown("saved history was replaced")
    if head["revision"] <= floor:
        return {"state": "read"}
    entries = [((event.get("evidence") or {}).get("entry") or {}) for event in page.get("events") or []]
    revisions = [entry.get("revision") for entry in entries]
    if any(type(value) is not int for value in revisions):
        return unknown("saved history is malformed")
    after = [entry for entry in entries if entry["revision"] > floor]
    kinds = [_record_kind(entry) for entry in after]
    if "text" in kinds:
        return {"state": "unread", "count": None}
    if "gap" in kinds:
        return unknown("saved history has a gap")
    reaches_back = page.get("has_before") is False or any(value <= floor for value in revisions)
    return {"state": "read"} if reaches_back else unknown("newer saved history is out of reach")
