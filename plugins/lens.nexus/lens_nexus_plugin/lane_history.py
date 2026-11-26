"""Disposable, exact-viewer copies of validated Gateway lane pages and observed rows."""
from __future__ import annotations

from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import time


# Keep real page boundaries so the oldest kept record always has a valid
# Gateway cursor. Opaque cursors cannot be constructed for arbitrary rows.
MAX_RECORDS = 2000
MAX_LIVE = 200
MAX_COPY_BYTES = 12 * 1024 * 1024
MAX_TOTAL_BYTES = 128 * 1024 * 1024
MAX_COPIES = 256


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class LaneHistoryStore:
    def __init__(self, directory: Path, gateway: str | None = None):
        self.gateway = gateway
        self.path = directory / "lane-history.sqlite3"

    def _open(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(self.path, os.O_CREAT | os.O_WRONLY, 0o600)
        os.close(fd)
        db = sqlite3.connect(self.path, timeout=2)
        db.execute("""CREATE TABLE IF NOT EXISTS lane_copy (
            viewer TEXT NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL,
            stamp INTEGER NOT NULL, header BLOB NOT NULL, value BLOB NOT NULL,
            PRIMARY KEY(viewer, agent, session, kind))""")
        return db

    def read(self, lane, kind, *, header=False):
        if not self.path.exists():
            return None
        with closing(self._open()) as db:
            column = "header" if header else "value"
            row = db.execute(f"""SELECT {column} FROM lane_copy
                WHERE viewer=? AND agent=? AND session=? AND kind=?""", (*lane, kind)).fetchone()
        if not row:
            return None
        value = json.loads(row[0])
        if kind == "saved":
            needed = {"head", "before", "after", "last", "digest"} if header else {
                "head", "events", "cursors", "_cuts", "has_before", "has_after"}
            if not isinstance(value, dict) or not needed <= value.keys():
                raise ValueError("invalid saved lane copy")
            head = value["head"]
            if head is not None and (not isinstance(head, dict) or not isinstance(head.get("root_id"), str)
                                     or type(head.get("revision")) is not int):
                raise ValueError("invalid saved lane version")
            if not header:
                if not isinstance(value["events"], list) or not isinstance(value["_cuts"], dict):
                    raise ValueError("invalid saved lane records")
                for event in value["events"]:
                    evidence = event["evidence"]
                    binding, native = evidence["binding"], evidence["nativeVersion"]
                    if ((binding["agentId"], binding["sessionId"]) != lane[1:]
                            or (self.gateway and binding["gateway"] != self.gateway)
                            or not head or native["fileIdentity"] != head["root_id"]
                            or native["branchId"] != "main" or evidence["entry"]["branch_id"] != "main"):
                        raise ValueError("mismatched saved lane record")
        return value

    def live_snapshot(self, lane):
        if not self.path.exists():
            return None
        with closing(self._open()) as db:
            row = db.execute("""SELECT header,value FROM lane_copy
                WHERE viewer=? AND agent=? AND session=? AND kind='live'""", lane).fetchone()
        return (json.loads(row[0]), json.loads(row[1])) if row else None

    def write(self, lane, kind, previous, header, value, current):
        payload = encoded(value)
        with closing(self._open()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not current():
                return False
            key = (*lane, kind)
            old = db.execute("""SELECT header FROM lane_copy
                WHERE viewer=? AND agent=? AND session=? AND kind=?""", key).fetchone()
            if (json.loads(old[0]) if old else None) != previous:
                return False
            if len(payload) > MAX_COPY_BYTES:
                db.execute("DELETE FROM lane_copy WHERE viewer=? AND agent=? AND session=? AND kind=?", key)
                return False
            db.execute("INSERT OR REPLACE INTO lane_copy VALUES (?,?,?,?,?,?,?)",
                       (*key, time.time_ns(), encoded(header), payload))
            db.execute("""DELETE FROM lane_copy WHERE rowid IN (
                SELECT id FROM (SELECT rowid id,
                    row_number() OVER (ORDER BY stamp DESC,rowid DESC) rank,
                    sum(length(value)) OVER (ORDER BY stamp DESC,rowid DESC) bytes
                    FROM lane_copy) WHERE rank>? OR bytes>?)""", (MAX_COPIES, MAX_TOTAL_BYTES))
            return True


def token(page, side):
    return (page.get("cursors", {}).get(side) or {}).get("row_id")


def position(row):
    entry = row["evidence"]["entry"]
    return entry["revision"], entry["ordinal"]


def page_header(page):
    rows = page["events"]
    return {"head": page["head"], "after": token(page, "after"), "before": token(page, "before"),
            "last": rows[-1]["id"] if rows else None,
            "digest": hashlib.sha256(encoded(rows[-1]["evidence"]["entry"])).hexdigest() if rows else None}


def join_pages(old, fresh, append):
    """Retain contiguous segments, including each segment's true before cursor."""
    rows = {row["id"]: row for row in old["events"]} if old and append else {}
    for row in fresh["events"]:
        prior = rows.get(row["id"])
        if prior and prior["evidence"]["entry"] != row["evidence"]["entry"]:
            raise RuntimeError("Gateway evidence identity conflict; saved history was not replaced")
        rows[row["id"]] = row
    ordered = sorted(rows.values(), key=position)
    cuts = dict(old["_cuts"]) if old and append else {}
    cuts.update(fresh.get("_cuts", {}))
    if fresh["events"]:
        cuts[fresh["events"][0]["id"]] = [fresh["cursors"]["before"], fresh["has_before"]]
    # If over budget drop whole old segments, never mint a cursor or imply that
    # a skipped section was loaded. Large individual rows remain Gateway-readable.
    size = 0
    boundary = len(ordered)
    for index in range(len(ordered) - 1, -1, -1):
        size += len(encoded(ordered[index]))
        if len(ordered) - index > MAX_RECORDS or size > MAX_COPY_BYTES - 65536:
            break
        if ordered[index]["id"] in cuts:
            boundary = index
    if ordered and boundary == len(ordered):
        boundary = next(i for i, row in enumerate(ordered) if row["id"] == fresh["events"][0]["id"])
    kept = ordered[boundary:]
    before, more = cuts[kept[0]["id"]] if kept else [None, False]
    return {"events": kept, "head": fresh["head"], "has_after": fresh["has_after"], "has_before": more,
            "cursors": {"before": before, "after": fresh["cursors"]["after"]},
            "_cuts": {row["id"]: cuts[row["id"]] for row in kept if row["id"] in cuts}}


def keep_earlier(store, lane, page, anchor, current):
    if not page["events"]:
        return
    old = store.read(lane, "saved")
    if (not old or not old["events"] or token(old, "before") != anchor
            or page["head"]["root_id"] != old["head"]["root_id"]
            or position(page["events"][-1]) >= position(old["events"][0])):
        return
    earlier = join_pages(None, page, False)
    kept = join_pages(earlier, old, True)
    store.write(lane, "saved", page_header(old), page_header(kept), kept, current)


def live_key(row):
    tool = row.get("tool") or {}
    return (row.get("occurrenceId") or row.get("messageId") or
            (f"tool:{tool['id']}" if tool.get("id") else None) or row.get("id") or
            f"row:{row['when']}:{row['role']}")


def keep_live(store, lane, events, held, current):
    """Send changed rows only to a reader holding the previous exact tail."""
    revision = hashlib.sha256(encoded([lane, events])).hexdigest()
    previous = store.read(lane, "live", header=True)
    if previous == revision:
        if held == revision:
            return [], {"tailRevision": revision, "tailUnchanged": True}
        return events, {"tailRevision": revision}
    old = store.read(lane, "live") or []
    rows = {live_key(row): row for row in old}
    delta = [row for row in events if rows.get(live_key(row)) != row]
    for row in events:
        key = live_key(row)
        rows[key] = row
    kept = list(rows.values())[-MAX_LIVE:]
    if not store.write(lane, "live", previous, revision, kept, current):
        return events, {}
    if held and held == previous:
        return delta, {"tailRevision": revision, "tailDelta": True}
    return events, {"tailRevision": revision}


async def latest_window(read, old, limit):
    """Return a newest page or a contiguous suffix using only opaque SDK reads.

    An after cursor pins the historical snapshot. The newest-one probe is
    therefore necessary even for an unchanged recording. Walk backward from
    *its* cursor to cover only the new records, within the caller's window.
    """
    if not old or not old["last"]:
        return await read(None, limit), False
    newest = await read(None, 1)
    events = newest["events"]
    head, previous = newest["head"], old["head"]
    same_file = bool(head and previous and head["root_id"] == previous["root_id"]
                     and head["revision"] >= previous["revision"])
    if events and same_file and events[-1]["id"] == old["last"]:
        if page_header(newest)["digest"] != old["digest"]:
            raise RuntimeError("Gateway evidence identity conflict; saved history was not replaced")
        return {**newest, "events": []}, True
    # On replacement or a burst wider than the window, return a bounded new
    # window with its own older cursor. Renderers can fetch the unread middle.
    previous_rev = previous["revision"] if same_file else -1
    first_page = newest
    while events and len(events) < limit and first_page["has_before"]:
        first_rev, first_ord = position(events[0])
        if same_file and (first_rev <= previous_rev or (first_rev == previous_rev + 1 and first_ord == 0)):
            break
        cursor = token(first_page, "before")
        if not cursor:
            raise ValueError("Gateway latest page has no earlier cursor")
        remaining = limit - len(events)
        count = min(remaining, max(1, first_rev - previous_rev - 1 + first_ord)) if same_file else remaining
        older = await read(cursor, count)
        if older["head"] != head or not older["events"] or position(older["events"][-1]) >= position(events[0]):
            raise ValueError("Gateway earlier page did not advance within its snapshot")
        events = older["events"] + events
        first_page = older
    contiguous = bool(same_file and events and (
        any(row["id"] == old["last"] for row in events)
        or position(events[0]) == (previous_rev + 1, 0)))
    return {**newest, "events": events, "has_before": first_page["has_before"],
            "cursors": {"before": first_page["cursors"]["before"], "after": newest["cursors"]["after"]}}, contiguous
