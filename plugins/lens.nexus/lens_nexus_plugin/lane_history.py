"""Disposable, exact-viewer copies of validated Gateway lane pages and observed rows."""
from __future__ import annotations

import base64
from contextlib import closing
import hashlib
import heapq
import json
import os
from pathlib import Path
import sqlite3
import time


# Keep real page boundaries so the oldest kept record always has a valid
# Gateway cursor. Opaque cursors cannot be constructed for arbitrary rows.
# Disk copy retention (MAX_RECORDS / MAX_COPY_BYTES) is separated from live
# catch-up fetch budgets (MAX_CATCHUP_RECORDS / MAX_CATCHUP_BYTES) so
# bounded SQLite storage never shrinks live contiguous burst catch-up.
MAX_RECORDS = 300
MAX_CATCHUP_RECORDS = 2000
MAX_CATCHUP_BYTES = 12 * 1024 * 1024
MAX_PAGE_LIMIT = 80
MAX_SDK_PAGE_BYTES = 6 * 1024 * 1024
MAX_BRIDGE_LINE_CHARS = int(os.getenv("LENS_BRIDGE_MAX_LINE_CHARS", "12000000"))
MAX_BRIDGE_STRING_CHARS = int(os.getenv("LENS_BRIDGE_MAX_STRING_CHARS", "500000"))
MAX_BRIDGE_LIST_ITEMS = int(os.getenv("LENS_BRIDGE_MAX_LIST_ITEMS", "2000"))
MAX_BRIDGE_DEPTH = int(os.getenv("LENS_BRIDGE_MAX_DEPTH", "24"))
BRIDGE_ENVELOPE_OVERHEAD = 512
MAX_IPC_PAYLOAD_BYTES = max(
    65536, min(8 * 1024 * 1024, MAX_BRIDGE_LINE_CHARS - BRIDGE_ENVELOPE_OVERHEAD)
)
MAX_IPC_EVENTS = min(1000, MAX_BRIDGE_LIST_ITEMS)
MAX_CATCHUP_REQUESTS = 16
MAX_CATCHUP_SECONDS = 5.0
MAX_LIVE = 200
MAX_COPY_BYTES = 4 * 1024 * 1024
MAX_TOTAL_BYTES = 32 * 1024 * 1024
MAX_COPIES = 256


class IpcPayloadTooLargeError(ValueError):
    """Raised when even the newest real Gateway page cut cannot fit whole over IPC."""


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def wire_encoded_len(value) -> int:
    """Exact character count emitted by electron_bridge (ensure_ascii=True JSON)."""
    return len(json.dumps(value, ensure_ascii=True, separators=(",", ":")))


def fits_bridge_whole(
    value,
    *,
    max_string_chars: int = MAX_BRIDGE_STRING_CHARS,
    max_list_items: int = MAX_BRIDGE_LIST_ITEMS,
    max_depth: int = MAX_BRIDGE_DEPTH - 2,
    _depth: int = 0,
) -> bool:
    """True only when compact_for_bridge will not clip any string, list, or depth."""
    if _depth > max_depth:
        return False
    if isinstance(value, str):
        return len(value) <= max_string_chars
    if isinstance(value, (list, tuple, set)):
        if len(value) > max_list_items:
            return False
        return all(
            fits_bridge_whole(
                item,
                max_string_chars=max_string_chars,
                max_list_items=max_list_items,
                max_depth=max_depth,
                _depth=_depth + 1,
            )
            for item in value
        )
    if isinstance(value, dict):
        return all(
            fits_bridge_whole(
                item,
                max_string_chars=max_string_chars,
                max_list_items=max_list_items,
                max_depth=max_depth,
                _depth=_depth + 1,
            )
            for item in value.values()
        )
    return True


def fits_ipc_wire(
    payload,
    *,
    max_events: int = MAX_IPC_EVENTS,
    max_bytes: int = MAX_IPC_PAYLOAD_BYTES,
) -> bool:
    """True only when the payload passes Electron stdio whole without compaction."""
    events = payload.get("events") or ()
    return (
        len(events) <= max_events
        and fits_bridge_whole(payload)
        and wire_encoded_len(payload) <= max_bytes
    )


_SDK_PAGE_SIZE_ERROR_CODES = frozenset({
    "frame_too_large",
    "page_too_large",
    "payload_too_large",
    "response_too_large",
    "message_too_large",
    "buffer_limit_exceeded",
})


def _is_sdk_page_size_error(exc: Exception) -> bool:
    """Return True only for typed SDK/Gateway page-size refusals (never 429/throttling or generic errors)."""
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if type(cur).__name__ in ("RecordingPageTooLargeError", "BufferLimitError"):
            return True
        code = getattr(cur, "code", None)
        if isinstance(code, str) and code.strip().lower() in _SDK_PAGE_SIZE_ERROR_CODES:
            return True
        status = getattr(cur, "status", None) or getattr(cur, "status_code", None)
        if status is None:
            response = getattr(cur, "response", None)
            status = getattr(response, "status_code", None)
        if status == 413:
            return True
        cur = cur.__cause__ or cur.__context__
    return False


async def read_page_adaptive(
    read,
    cursor,
    limit,
    *,
    max_requests=MAX_CATCHUP_REQUESTS,
    max_seconds=MAX_CATCHUP_SECONDS,
):
    """Fetch one real Gateway page at *cursor*, halving *limit* on SDK/recorder
    page-size refusals or oversized wire payloads so direct Load Earlier and
    cold opens progress at the same opaque cursor without silent truncation."""
    deadline = time.monotonic() + max_seconds
    cur_limit = max(1, limit)
    requests = 0
    while True:
        try:
            page = await read(cursor, cur_limit)
            requests += 1
        except Exception as exc:
            requests += 1
            if (
                cur_limit > 1
                and _is_sdk_page_size_error(exc)
                and requests < max_requests
                and time.monotonic() < deadline
            ):
                cur_limit = max(1, cur_limit // 2)
                continue
            raise
        if (
            fits_ipc_wire(page)
            or cur_limit <= 1
            or requests >= max_requests
            or time.monotonic() >= deadline
        ):
            return page
        cur_limit = max(1, cur_limit // 2)


def _valid_stream_id(value) -> str | None:
    """Only opaque, boot-scoped Gateway `after` cursors may persist across cold opens."""
    if type(value) is not str or not value or value != value.strip() or len(value) > 4096:
        return None
    try:
        raw = base64.b64decode(
            value + "=" * (-len(value) % 4), altchars=b"-_", validate=True
        )
        decoded = json.loads(raw)
    except (ValueError, UnicodeError, RecursionError):
        return None
    if not isinstance(decoded, dict):
        return None
    version = decoded.get("v")
    epoch = decoded.get("daemonBootId")
    sequence = decoded.get("id")
    if (
        type(version) is not int
        or version != 1
        or not isinstance(epoch, str)
        or not epoch
        or type(sequence) is not int
        or not 0 <= sequence <= 2**53 - 1
    ):
        return None
    return value


class LaneHistoryStore:
    def __init__(self, directory: Path, gateway: str | None = None, *, host_data: Any = None):
        from lens.plugin.data import open_relational_handle

        self.gateway = gateway
        self.path = directory / "lane-history.sqlite3"
        self._handle = open_relational_handle(
            owner_plugin="lens.nexus",
            slug="lane-history",
            tables=("lane_copy",),
            durability="rebuildable",
            storage_class="cache",
            retention="14d",
            host_data=host_data,
            path_override=self.path,
        )

    def _open(self):
        db = self._handle.open(
            mode="rw",
            timeout=2.0,
            isolation_level="",
            synchronous="NORMAL",
            journal_mode="WAL",
        )
        db.execute("""CREATE TABLE IF NOT EXISTS lane_copy (
            viewer TEXT NOT NULL, agent TEXT NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL,
            stamp INTEGER NOT NULL, header BLOB NOT NULL, value BLOB NOT NULL,
            PRIMARY KEY(viewer, agent, session, kind))""")
        return db

    def read(self, lane, kind, *, header=False):
        if not self._handle.exists():
            return None
        with closing(self._open()) as db:
            column = "header" if header else "value"
            row = db.execute(f"""SELECT {column} FROM lane_copy
                WHERE viewer=? AND agent=? AND session=? AND kind=?""", (*lane, kind)).fetchone()
        if not row:
            return None
        value = json.loads(row[0])
        if kind == "saved":
            if not header and isinstance(value, dict) and value == {"anchorOnly": True}:
                return None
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
        copy = self.live_copy(lane)
        return copy[:2] if copy else None

    def live_stream_id(self, lane) -> str | None:
        if not self.path.exists():
            return None
        with closing(self._open()) as db:
            row = db.execute(
                """SELECT value FROM lane_copy
                WHERE viewer=? AND agent=? AND session=? AND kind='live'""",
                lane,
            ).fetchone()
        if not row:
            return None
        try:
            value = json.loads(row[0])
        except (ValueError, TypeError):
            return None
        if not isinstance(value, dict):
            return None
        return _valid_stream_id(value.get("lastStreamId"))

    @staticmethod
    def _is_stale_writer(
        writer_id: str | None,
        write_epoch: int | None,
        stored_writer_id: str | None,
        stored_write_epoch: int | None,
    ) -> bool:
        if write_epoch is None or stored_write_epoch is None:
            return False
        if writer_id != stored_writer_id:
            return False
        return write_epoch <= stored_write_epoch

    @staticmethod
    def _is_newer_writer(
        writer_id: str | None,
        write_epoch: int | None,
        stored_writer_id: str | None,
        stored_write_epoch: int | None,
    ) -> bool:
        if write_epoch is None:
            return False
        if stored_write_epoch is None or writer_id != stored_writer_id:
            return True
        return write_epoch > stored_write_epoch

    def _live_fence_state(
        self, lane
    ) -> tuple[int, str | None, int | None, tuple[str, ...]]:
        if not self.path.exists():
            return 0, None, None, ()
        with closing(self._open()) as db:
            row = db.execute(
                """SELECT value FROM lane_copy
                WHERE viewer=? AND agent=? AND session=? AND kind='live'""",
                lane,
            ).fetchone()
        if not row:
            return 0, None, None, ()
        try:
            value = json.loads(row[0])
        except (ValueError, TypeError):
            return 0, None, None, ()
        if not isinstance(value, dict):
            return 0, None, None, ()
        cursor_epoch = value.get("cursorEpoch") if type(value.get("cursorEpoch")) is int else 0
        raw_writer = value.get("writerId")
        writer_id = raw_writer if isinstance(raw_writer, str) and raw_writer else None
        write_epoch = value.get("writeEpoch") if type(value.get("writeEpoch")) is int else None
        raw_retired = value.get("retiredStreamIds")
        retired = tuple(
            item
            for item in (raw_retired if isinstance(raw_retired, list) else ())
            if _valid_stream_id(item) is not None
        )
        return cursor_epoch, writer_id, write_epoch, retired

    def _update_live_stream_id_for_header(
        self,
        lane,
        expected_header,
        stream_id,
        current,
        *,
        expected_cursor_epoch: int | None = None,
        writer_id: str | None = None,
        write_epoch: int | None = None,
    ) -> bool:
        clean_id = _valid_stream_id(stream_id) if stream_id is not None else None
        if stream_id is not None and clean_id is None:
            return False
        if not self.path.exists() or not current():
            return False
        with closing(self._open()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not current():
                return False
            key = (*lane, "live")
            row = db.execute(
                """SELECT header,value FROM lane_copy
                WHERE viewer=? AND agent=? AND session=? AND kind=?""",
                key,
            ).fetchone()
            if row is None:
                return False
            try:
                header = json.loads(row[0])
                value = json.loads(row[1])
            except (ValueError, TypeError):
                return False
            if header != expected_header:
                return False
            if isinstance(value, dict):
                stored_cursor_epoch = (
                    value.get("cursorEpoch") if type(value.get("cursorEpoch")) is int else 0
                )
                raw_stored_writer = value.get("writerId")
                stored_writer_id = (
                    raw_stored_writer
                    if isinstance(raw_stored_writer, str) and raw_stored_writer
                    else None
                )
                stored_write_epoch = (
                    value.get("writeEpoch") if type(value.get("writeEpoch")) is int else None
                )
                stored_retired = [
                    item
                    for item in (
                        value.get("retiredStreamIds")
                        if isinstance(value.get("retiredStreamIds"), list)
                        else ()
                    )
                    if _valid_stream_id(item) is not None
                ]
                stored_id = _valid_stream_id(value.get("lastStreamId"))
                if expected_cursor_epoch is not None and stored_cursor_epoch != expected_cursor_epoch:
                    return False
                if self._is_stale_writer(
                    writer_id, write_epoch, stored_writer_id, stored_write_epoch
                ):
                    return False
                newer_writer = self._is_newer_writer(
                    writer_id, write_epoch, stored_writer_id, stored_write_epoch
                )
                if clean_id is None:
                    retired = list(stored_retired)
                    if stored_id is not None and stored_id not in retired:
                        retired.append(stored_id)
                    if "lastStreamId" not in value and write_epoch is None:
                        return True
                    updated = {k: v for k, v in value.items() if k != "lastStreamId"}
                    if retired:
                        updated["retiredStreamIds"] = retired[-16:]
                else:
                    if clean_id in stored_retired and not newer_writer:
                        return False
                    if value.get("lastStreamId") == clean_id and write_epoch is None and not stored_retired:
                        return True
                    updated = {k: v for k, v in value.items() if k != "retiredStreamIds"}
                    updated["lastStreamId"] = clean_id
                updated["cursorEpoch"] = stored_cursor_epoch + 1
                if write_epoch is not None:
                    updated["writeEpoch"] = write_epoch
                    if writer_id is not None:
                        updated["writerId"] = writer_id
                    else:
                        updated.pop("writerId", None)
                elif stored_write_epoch is not None:
                    updated["writeEpoch"] = stored_write_epoch
                    if stored_writer_id is not None:
                        updated["writerId"] = stored_writer_id
            elif isinstance(value, list):
                if clean_id is None:
                    return True
                updated = {
                    "events": value,
                    "edges": [[i, i + 1] for i in range(max(0, len(value) - 1))],
                    "lastStreamId": clean_id,
                    "cursorEpoch": 1,
                    **({"writeEpoch": write_epoch} if write_epoch is not None else {}),
                    **(
                        {"writerId": writer_id}
                        if write_epoch is not None and writer_id is not None
                        else {}
                    ),
                }
            else:
                return False
            payload = encoded(updated)
            if len(payload) > MAX_COPY_BYTES:
                return False
            db.execute(
                "INSERT OR REPLACE INTO lane_copy VALUES (?,?,?,?,?,?,?)",
                (*key, time.time_ns(), encoded(header), payload),
            )
            return True

    def live_copy(self, lane):
        if not self.path.exists():
            return None
        with closing(self._open()) as db:
            row = db.execute("""SELECT header,value FROM lane_copy
                WHERE viewer=? AND agent=? AND session=? AND kind='live'""", lane).fetchone()
        if not row:
            return None
        revision, value = json.loads(row[0]), json.loads(row[1])
        events = value["events"] if isinstance(value, dict) else value
        if not isinstance(revision, str) or not isinstance(events, list) or any(not isinstance(e, dict) for e in events):
            raise ValueError("invalid observed lane copy")
        keys = [live_key(event) for event in events]
        if isinstance(value, dict):
            edges = []
            for left, right in value["edges"]:
                if not (type(left) is int and type(right) is int and 0 <= left < right < len(keys)):
                    raise ValueError("invalid observed sequence")
                edges.append((keys[left], keys[right]))
        else:
            # Legacy copies held only display order. A replay can correct it.
            edges = list(zip(keys, keys[1:]))
        return revision, events, edges

    def write(
        self,
        lane,
        kind,
        previous,
        header,
        value,
        current,
        *,
        expected_cursor_epoch: int | None = None,
        writer_id: str | None = None,
        write_epoch: int | None = None,
        retire_stream_id: bool = False,
        stale_supplement: bool = False,
        replace: bool = False,
    ):
        with closing(self._open()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not current():
                return False
            key = (*lane, kind)
            old = db.execute(
                """SELECT header,value FROM lane_copy
                WHERE viewer=? AND agent=? AND session=? AND kind=?""",
                key,
            ).fetchone()
            if not (replace and kind == "saved"):
                if (json.loads(old[0]) if old else None) != previous:
                    return False
            written_value = value
            if kind == "live" and isinstance(value, dict):
                old_value = None
                if old:
                    try:
                        old_value = json.loads(old[1])
                    except (ValueError, TypeError):
                        old_value = None
                stored_cursor_epoch = (
                    old_value.get("cursorEpoch")
                    if isinstance(old_value, dict) and type(old_value.get("cursorEpoch")) is int
                    else 0
                )
                raw_stored_writer = (
                    old_value.get("writerId") if isinstance(old_value, dict) else None
                )
                stored_writer_id = (
                    raw_stored_writer
                    if isinstance(raw_stored_writer, str) and raw_stored_writer
                    else None
                )
                stored_write_epoch = (
                    old_value.get("writeEpoch")
                    if isinstance(old_value, dict) and type(old_value.get("writeEpoch")) is int
                    else None
                )
                stored_retired = [
                    item
                    for item in (
                        old_value.get("retiredStreamIds")
                        if isinstance(old_value, dict) and isinstance(old_value.get("retiredStreamIds"), list)
                        else ()
                    )
                    if _valid_stream_id(item) is not None
                ]
                stored_stream_id = (
                    _valid_stream_id(old_value.get("lastStreamId"))
                    if isinstance(old_value, dict)
                    else None
                )
                stale_cursor_epoch = (
                    expected_cursor_epoch is not None
                    and stored_cursor_epoch != expected_cursor_epoch
                )
                stale_writer = self._is_stale_writer(
                    writer_id, write_epoch, stored_writer_id, stored_write_epoch
                )
                # If a cursor-only commit advanced cursorEpoch or writeEpoch after
                # keep_live built its payload, reject so keep_live reloads and runs
                # the successor-preserving supplemental merge instead of committing
                # an already-pruned row list.
                if stale_cursor_epoch:
                    return False
                if stale_writer and not stale_supplement:
                    return False
                incoming_id = _valid_stream_id(value.get("lastStreamId"))
                newer_writer = self._is_newer_writer(
                    writer_id, write_epoch, stored_writer_id, stored_write_epoch
                )
                written_value = {
                    k: v
                    for k, v in value.items()
                    if k
                    not in (
                        "lastStreamId",
                        "cursorEpoch",
                        "writerId",
                        "writeEpoch",
                        "retiredStreamIds",
                    )
                }
                cursor_fenced = stale_writer
                if cursor_fenced:
                    # Preserve bounded unique rows from a delayed/stale flush without
                    # ever mutating cursor ownership, retirement history, or epochs.
                    if stored_stream_id is not None:
                        written_value["lastStreamId"] = stored_stream_id
                    if stored_retired:
                        written_value["retiredStreamIds"] = stored_retired[-16:]
                    if stored_cursor_epoch:
                        written_value["cursorEpoch"] = stored_cursor_epoch
                    if stored_write_epoch is not None:
                        written_value["writeEpoch"] = stored_write_epoch
                        if stored_writer_id is not None:
                            written_value["writerId"] = stored_writer_id
                elif retire_stream_id:
                    retired = list(stored_retired)
                    if stored_stream_id is not None and stored_stream_id not in retired:
                        retired.append(stored_stream_id)
                    if retired:
                        written_value["retiredStreamIds"] = retired[-16:]
                    written_value["cursorEpoch"] = stored_cursor_epoch + 1
                    if write_epoch is not None:
                        written_value["writeEpoch"] = write_epoch
                        if writer_id is not None:
                            written_value["writerId"] = writer_id
                    elif stored_write_epoch is not None:
                        written_value["writeEpoch"] = stored_write_epoch
                        if stored_writer_id is not None:
                            written_value["writerId"] = stored_writer_id
                elif incoming_id is not None:
                    if incoming_id in stored_retired and not newer_writer:
                        # Keep any merged rows while refusing to resurrect a retired cursor.
                        if stored_stream_id is not None:
                            written_value["lastStreamId"] = stored_stream_id
                        if stored_retired:
                            written_value["retiredStreamIds"] = stored_retired[-16:]
                        if stored_cursor_epoch:
                            written_value["cursorEpoch"] = stored_cursor_epoch
                        if stored_write_epoch is not None:
                            written_value["writeEpoch"] = stored_write_epoch
                            if stored_writer_id is not None:
                                written_value["writerId"] = stored_writer_id
                    else:
                        written_value["lastStreamId"] = incoming_id
                        written_value["cursorEpoch"] = stored_cursor_epoch + 1
                        if write_epoch is not None:
                            written_value["writeEpoch"] = write_epoch
                            if writer_id is not None:
                                written_value["writerId"] = writer_id
                        elif stored_write_epoch is not None:
                            written_value["writeEpoch"] = stored_write_epoch
                            if stored_writer_id is not None:
                                written_value["writerId"] = stored_writer_id
                else:
                    # Cursor-less write (e.g. unconfirmed reopen): preserve stored cursor
                    # metadata untouched so a tentative reader never claims cursor ownership.
                    if stored_stream_id is not None:
                        written_value["lastStreamId"] = stored_stream_id
                    if stored_retired:
                        written_value["retiredStreamIds"] = stored_retired[-16:]
                    if stored_cursor_epoch:
                        written_value["cursorEpoch"] = stored_cursor_epoch
                    if stored_write_epoch is not None:
                        written_value["writeEpoch"] = stored_write_epoch
                        if stored_writer_id is not None:
                            written_value["writerId"] = stored_writer_id
            if kind == "saved" and value == {"anchorOnly": True}:
                if not (
                    isinstance(header, dict)
                    and {"head", "before", "after", "last", "digest"} <= header.keys()
                ):
                    return False
                payload = encoded({"anchorOnly": True})
            else:
                payload = encoded(written_value)
                if len(payload) > MAX_COPY_BYTES:
                    if kind == "live" and isinstance(value, dict) and cursor_fenced:
                        return False
                    if (
                        kind == "saved"
                        and isinstance(header, dict)
                        and {"head", "before", "after", "last", "digest"} <= header.keys()
                    ):
                        # Preserve the validated anchor header without pinning a
                        # multi-MB body in SQLite so held incremental viewers
                        # keep `after` catch-up instead of falling back to replace.
                        payload = encoded({"anchorOnly": True})
                    else:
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


def starts_next_revision(row, previous_revision):
    entry = row["evidence"]["entry"]
    if entry["revision"] != previous_revision + 1:
        return False
    ordinal = entry["ordinal"]
    if ordinal == 0:
        return True
    # Gateway hook_history / pipeline_history validate each native fragment
    # at ordinals 0..n-1 in this same transaction before expanding its manifest.
    # Only this exact layout rules out an earlier visible row in the revision.
    record = entry.get("record", {})
    expansion = {"nexus.recording.hook.v1": "hook",
                 "nexus.recording.processing.v1": "processing"}.get(record.get("schema"))
    payload = record.get("payload", {})
    chunks = payload.get("chunkIds")
    return (expansion is not None and isinstance(entry.get(expansion), dict)
            and payload.get("encoding") == "json-text" and isinstance(chunks, list)
            and len(chunks) == ordinal)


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


def failed_turns(store, lane):
    """The kept lines that say why a turn failed, each with the message it answers. No recording holds them."""
    copy = store.live_copy(lane)
    asked, failed = None, []
    for row in copy[1] if copy else ():
        if row.get("role") == "operator":
            asked = row.get("messageId") or row.get("id")
        elif row.get("turnFailed"):
            failed.append({"after": asked, "row": row})
    return failed


def live_version(row):
    """The observe source uses numeric sequence IDs, sometimes prefixed by its boot."""
    value = str(row.get("sourceSeq", ""))
    boot, _, number = value.rpartition(":")
    if number.isascii() and number.isdecimal() and len(number) <= 40:
        return boot, int(number)
    return None


def has_live_content(row):
    tool = row.get("tool") or {}
    return bool(
        row.get("text")
        or tool.get("args")
        or tool.get("result")
        or (row.get("channel") == "compaction" and row.get("compaction"))
    )


def _same_exact_turn_end_version(previous, row, old, new):
    """Turn-end proof carries only for exact proved identity, version, and payload."""
    if previous.get("settled") is False or row.get("settled") is False:
        return False
    prev_occ = str(previous.get("occurrenceId") or "").strip()
    row_occ = str(row.get("occurrenceId") or "").strip()
    if prev_occ != row_occ:
        return False
    prev_seq = str(previous.get("sourceSeq") or "").strip()
    row_seq = str(row.get("sourceSeq") or "").strip()
    if prev_seq != row_seq or old != new:
        return False
    # Both versions absent (old is None) or unscoped bare numbers without an
    # occurrenceId cannot prove the rows are the same version.
    has_scoped_seq = bool(old and old[0])
    if not prev_occ and not has_scoped_seq:
        return False
    return (
        previous.get("role") == row.get("role")
        and (previous.get("channel") or None) == (row.get("channel") or None)
        and (previous.get("messageId") or None) == (row.get("messageId") or None)
        and previous.get("text") == row.get("text")
        and (previous.get("tool") or None) == (row.get("tool") or None)
        and (previous.get("compaction") or None) == (row.get("compaction") or None)
    )


def observed_row(previous, row):
    if not previous:
        return row
    old, new = live_version(previous), live_version(row)
    # Unscoped sequences restart with their producer. A shared occurrence ID
    # proves this is the same generated turn; an explicit boot also scopes IDs.
    if old and new and old[0] == new[0] and (old[0] or row.get("occurrenceId")):
        if old[1] > new[1]:
            return previous
        if new[1] > old[1]:
            return row
    # START and CONTENT can share a source sequence. A restarted reader may
    # have replayed only START when polled. Match the renderer: an unfinished
    # blank opener cannot replace content already witnessed at that version.
    seq = row.get("sourceSeq")
    prior_seq = previous.get("sourceSeq")
    if seq is not None and prior_seq is not None and str(seq) == str(prior_seq):
        tool = row.get("tool")
        opening = not row.get("settled") and not has_live_content(row) and (not tool or tool.get("status") == "running")
        if opening and has_live_content(previous):
            return previous
    if row.get("occurrenceId") and previous.get("settled") and not row.get("settled"):
        return previous
    if (
        previous.get("turnEnded") is True
        and not row.get("turnEnded")
        and _same_exact_turn_end_version(previous, row, old, new)
    ):
        merged = {**row, "turnEnded": True}
        prev_when = previous.get("when")
        if (
            isinstance(prev_when, (int, float))
            and not isinstance(prev_when, bool)
            and prev_when > 0
        ):
            merged["when"] = prev_when
        return merged
    return row


def merge_live_order(ids, witnessed, incoming):
    """Each reader window proves its own relative order. Disjoint joins stay provisional."""
    rank = {key: i for i, key in enumerate(ids)}
    edges = set(witnessed) | set(zip(incoming, incoming[1:]))

    def ordered(links):
        children = {key: [] for key in ids}
        parents = dict.fromkeys(ids, 0)
        for left, right in links:
            children[left].append(right)
            parents[right] += 1
        ready = [rank[key] for key in ids if not parents[key]]
        heapq.heapify(ready)
        result = []
        while ready:
            key = ids[heapq.heappop(ready)]
            result.append(key)
            for child in children[key]:
                parents[child] -= 1
                if not parents[child]:
                    heapq.heappush(ready, rank[child])
        return result

    order = ordered(edges)
    if len(order) != len(ids):
        # A legacy copy can have inferred adjacency contrary to the new read.
        # Preserve previous constraints compatible with the actual observation.
        edges = set()
        descendants = dict.fromkeys(ids, 0)
        for left, right in [*zip(incoming, incoming[1:]), *witnessed]:
            left_bit, right_bit = 1 << rank[left], 1 << rank[right]
            if left == right or descendants[right] & left_bit or descendants[left] & right_bit:
                continue
            edges.add((left, right))
            children = right_bit | descendants[right]
            for ancestor in ids:
                if ancestor == left or descendants[ancestor] & left_bit:
                    descendants[ancestor] |= children
        order = ordered(edges)
    return order, edges


def keep_live(
    store,
    lane,
    events,
    held,
    current,
    *,
    last_stream_id=None,
    clear_stream_id=False,
    writer_id=None,
    write_epoch=None,
):
    """Merge bounded observations by occurrence order, carrying anchors only as IDs."""
    # The token identifies BOTH the observed input and the retained copy. A
    # reader returning to the same narrow input can have a different history.
    incoming_stream_id = _valid_stream_id(last_stream_id)
    strip_stream_id = bool(clear_stream_id and incoming_stream_id is None)
    (
        stored_cursor_epoch,
        stored_writer_id,
        stored_write_epoch,
        stored_retired,
    ) = store._live_fence_state(lane)
    stale_writer = store._is_stale_writer(
        writer_id, write_epoch, stored_writer_id, stored_write_epoch
    )
    newer_writer = store._is_newer_writer(
        writer_id, write_epoch, stored_writer_id, stored_write_epoch
    )
    prefix = hashlib.sha256(encoded([lane, events])).hexdigest() + ":"
    header = store.read(lane, "live", header=True)
    if held and held == header and held.startswith(prefix):
        if not stale_writer:
            if strip_stream_id:
                if store.live_stream_id(lane) is not None or write_epoch is not None:
                    store._update_live_stream_id_for_header(
                        lane,
                        held,
                        None,
                        current,
                        expected_cursor_epoch=stored_cursor_epoch,
                        writer_id=writer_id,
                        write_epoch=write_epoch,
                    )
            elif incoming_stream_id is not None and (
                incoming_stream_id not in stored_retired or newer_writer
            ) and store.live_stream_id(lane) != incoming_stream_id:
                store._update_live_stream_id_for_header(
                    lane,
                    held,
                    incoming_stream_id,
                    current,
                    expected_cursor_epoch=stored_cursor_epoch,
                    writer_id=writer_id,
                    write_epoch=write_epoch,
                )
        return [], {"tailRevision": held, "tailUnchanged": True}

    observed = {}
    for _attempt in range(3):
        previous, old, witnessed = store.live_copy(lane) or (None, [], [])
        (
            stored_cursor_epoch,
            stored_writer_id,
            stored_write_epoch,
            stored_retired,
        ) = store._live_fence_state(lane)
        stale_writer = store._is_stale_writer(
            writer_id, write_epoch, stored_writer_id, stored_write_epoch
        )
        newer_writer = store._is_newer_writer(
            writer_id, write_epoch, stored_writer_id, stored_write_epoch
        )
        stored_stream_id = store.live_stream_id(lane)
        committed_stream_id = (
            incoming_stream_id
            if (
                not stale_writer
                and not strip_stream_id
                and incoming_stream_id is not None
                and (incoming_stream_id not in stored_retired or newer_writer)
            )
            else None
        )
        prior = {live_key(row): row for row in old}
        observed = {}
        for row in events:
            key = live_key(row)
            observed[key] = observed_row(observed.get(key, prior.get(key)), row)
        if previous and previous.startswith(prefix):
            # A concurrent reader may already have corrected the copy. Without a
            # matching token, this client still needs its retained relative order.
            if not stale_writer:
                if strip_stream_id:
                    if stored_stream_id is not None or write_epoch is not None:
                        store._update_live_stream_id_for_header(
                            lane,
                            previous,
                            None,
                            current,
                            expected_cursor_epoch=stored_cursor_epoch,
                            writer_id=writer_id,
                            write_epoch=write_epoch,
                        )
                elif committed_stream_id is not None and stored_stream_id != committed_stream_id:
                    store._update_live_stream_id_for_header(
                        lane,
                        previous,
                        committed_stream_id,
                        current,
                        expected_cursor_epoch=stored_cursor_epoch,
                        writer_id=writer_id,
                        write_epoch=write_epoch,
                    )
            if any(key not in prior for key in observed):
                # `prior` is capped to MAX_LIVE and can have evicted older keys
                # that are still present in `observed`. Always include every
                # returned observed key in `tailOrder` so readers never drop
                # omitted prefix rows to the end of the conversation.
                tail_order, _ = merge_live_order(
                    list(dict.fromkeys([*prior, *observed])),
                    witnessed,
                    list(observed),
                )
            else:
                tail_order = list(prior)
            return list(observed.values()), {"tailRevision": previous, "tailOrder": tail_order}

        if stale_writer and prior:
            # A delayed older stop supplements missing unique rows only within the
            # remaining retention budget and never evicts or regresses successor rows.
            remaining = max(0, MAX_LIVE - len(prior))
            older_only = [key for key in observed if key not in prior]
            supplement = older_only[-remaining:] if remaining > 0 else []
            if not supplement:
                return list(observed.values()), {}
            ids = list(dict.fromkeys([*supplement, *prior]))
            observed_for_merge = [
                key for key in observed if key in supplement or key in prior
            ]
            order, edges = merge_live_order(ids, witnessed, observed_for_merge)
            kept_keys = order[-MAX_LIVE:]
            kept = [prior[key] if key in prior else observed[key] for key in kept_keys]
        else:
            ids = list(dict.fromkeys([*prior, *observed]))
            order, edges = merge_live_order(ids, witnessed, list(observed))
            kept_keys = order[-MAX_LIVE:]
            kept = [observed[key] if key in observed else prior[key] for key in kept_keys]
        if previous is None and not kept and strip_stream_id:
            return [], {}
        indexes = {key: i for i, key in enumerate(kept_keys)}
        # Store witnessed edges as indexes into the bounded copy; names and bodies
        # need not be duplicated. Trimming a topological prefix keeps all links
        # between remaining occurrences.
        core_copy = {"events": kept, "edges": sorted((indexes[a], indexes[b]) for a, b in edges if a in indexes and b in indexes)}
        revision = prefix + hashlib.sha256(encoded(core_copy)).hexdigest()
        copy = {**core_copy, "lastStreamId": committed_stream_id} if committed_stream_id is not None else core_copy
        if store.write(
            lane,
            "live",
            previous,
            revision,
            copy,
            current,
            expected_cursor_epoch=stored_cursor_epoch,
            writer_id=writer_id,
            write_epoch=write_epoch,
            retire_stream_id=(strip_stream_id and not stale_writer),
            stale_supplement=(stale_writer and bool(prior)),
        ):
            metadata = {"tailRevision": revision}
            full_order = order
            if any(key not in order for key in observed):
                full_order, _ = merge_live_order(
                    list(dict.fromkeys([*order, *observed])),
                    list(edges),
                    list(observed),
                )
            corrected = [key for key in order if key in prior] != list(prior)
            if corrected:
                # Moving a held occurrence can move unseen neighbours with it.
                metadata["tailOrder"] = full_order
            if held and held == previous:
                changed = {key for key, row in observed.items() if prior.get(key) != row}
                if not corrected:
                    anchors = {right for left, right in zip(full_order, full_order[1:]) if left not in prior and right in prior}
                    if anchors:
                        metadata["tailOrder"] = [key for key in full_order if key in changed or key in anchors]
                return [row for key, row in observed.items() if key in changed], {**metadata, "tailDelta": True}
            if prior:
                metadata["tailOrder"] = full_order
            return list(observed.values()), metadata
        if not current():
            return list(observed.values()), {}
    return list(observed.values()), {}


def fit_ipc_window(
    page,
    mode=None,
    *,
    max_events=MAX_IPC_EVENTS,
    max_bytes=MAX_IPC_PAYLOAD_BYTES,
):
    """Bound a wire transcript reply using only real Gateway page cuts.

    Measures the actual ASCII-escaped Electron bridge encoding and per-field
    compaction limits (string length, list length, nesting depth) so generic
    IPC compaction never shortens a response or certifies a head/after cursor
    past unsent records. If an append reply cannot fit whole on the wire, it
    trims oldest page segments at real ``_cuts`` boundaries and downgrades to
    ``mode="replace"`` with that cut's true ``before`` cursor. If even the
    newest real cut cannot fit whole, raises ``IpcPayloadTooLargeError``.
    """
    events = list(page.get("events") or [])
    cuts = dict(page.get("_cuts") or {})
    if events and not cuts:
        cuts[events[0]["id"]] = [
            (page.get("cursors") or {}).get("before"),
            bool(page.get("has_before")),
        ]
    base = {k: v for k, v in page.items() if k not in ("_cuts", "events", "cursors", "has_before")}
    after_cursor = (page.get("cursors") or {}).get("after")

    def build(kept_events, before_cursor, has_before, out_mode):
        built = {
            **base,
            "events": kept_events,
            "has_before": has_before,
            "cursors": {"before": before_cursor, "after": after_cursor},
        }
        if out_mode is not None:
            built["mode"] = out_mode
        return built

    initial = build(
        events,
        (page.get("cursors") or {}).get("before"),
        bool(page.get("has_before")),
        mode,
    )
    if fits_ipc_wire(initial, max_events=max_events, max_bytes=max_bytes):
        return initial

    # Drop oldest full page segments using only real Gateway cuts.
    trimmed_mode = "replace" if mode is not None else None
    cut_indices = [i for i, row in enumerate(events) if row["id"] in cuts]
    for start in cut_indices:
        if start == 0:
            continue
        kept_events = events[start:]
        if len(kept_events) > max_events:
            continue
        before_cursor, has_before = cuts[kept_events[0]["id"]]
        candidate = build(kept_events, before_cursor, bool(has_before), trimmed_mode)
        if fits_ipc_wire(candidate, max_events=max_events, max_bytes=max_bytes):
            return candidate

    raise IpcPayloadTooLargeError(
        "Gateway transcript window exceeds IPC transport limits without truncation"
    )


async def latest_window(
    read,
    old,
    limit,
    *,
    max_catchup=None,
    max_bytes=None,
    max_requests=MAX_CATCHUP_REQUESTS,
    max_seconds=MAX_CATCHUP_SECONDS,
):
    """Return a newest page or a contiguous suffix using only opaque SDK reads.

    An after cursor pins the historical snapshot. The newest-one probe is
    therefore necessary even for an unchanged recording, and it alone answers
    "nothing new". When the recording changed, walk backward from *its* cursor
    in full pages (stopping once the copy's last row is in hand), within the
    caller's window (or up to *max_catchup* records / *max_bytes* ASCII-escaped
    wire chars on the same file so bursts wider than a single page remain
    contiguous without exceeding the IPC transport budget or wiping the kept
    copy).

    Native ordinals count hidden fragments, so the number of missing visible
    rows is unknown. The last page may therefore reach back past the copy's
    last row (at most one page). Those older rows are real Gateway rows on the
    same file with their real page cuts; callers de-duplicate them (join_pages
    by row id; the held append reply keeps only revisions after the copy head).
    """
    deadline = time.monotonic() + max_seconds
    requests = 0

    async def read_adaptive(cursor, req_count):
        nonlocal requests
        cur_count = max(1, req_count)
        while True:
            try:
                page = await read(cursor, cur_count)
                requests += 1
                return page, cur_count
            except Exception as exc:
                requests += 1
                if (
                    cur_count > 1
                    and _is_sdk_page_size_error(exc)
                    and requests < max_requests
                    and time.monotonic() < deadline
                ):
                    cur_count = max(1, cur_count // 2)
                    continue
                raise

    if not old or (not old.get("last") and not (old.get("head") and old.get("after"))):
        req_limit = limit
        while True:
            page, used_count = await read_adaptive(None, req_limit)
            if (
                fits_ipc_wire(page)
                or used_count <= 1
                or requests >= max_requests
                or time.monotonic() >= deadline
            ):
                return page, False
            req_limit = max(1, used_count // 2)
    # A one-row probe keeps the dominant unchanged poll cheap (every open
    # lane, every ~2 s). Once something changed, walk back in full pages.
    newest, _ = await read_adaptive(None, 1)
    events = newest["events"]
    head, previous = newest["head"], old["head"]
    same_file = bool(head and previous and head["root_id"] == previous["root_id"]
                     and head["revision"] >= previous["revision"])
    old_last = old.get("last")
    old_digest = old.get("digest")
    if events and same_file and (
        (old_last is not None and events[-1]["id"] == old_last)
        or (
            old_last is None
            and head["revision"] == previous["revision"]
            and token(newest, "after") == old.get("after")
        )
    ):
        if old_digest is not None and page_header(newest)["digest"] != old_digest:
            raise RuntimeError("Gateway evidence identity conflict; saved history was not replaced")
        return {**newest, "events": []}, True
    # On replacement or a burst wider than the catch-up/wire budget, return a
    # bounded new window with its own older cursor and real page cuts.
    previous_rev = previous["revision"] if same_file else -1
    catchup_enabled = same_file and max_catchup is not None
    target_limit = (
        min(max(limit, max_catchup), MAX_IPC_EVENTS)
        if catchup_enabled
        else limit
    )
    byte_budget = (
        max_bytes
        if max_bytes is not None
        else (min(MAX_IPC_PAYLOAD_BYTES, MAX_CATCHUP_BYTES - 65536) if catchup_enabled else None)
    )
    # Cap individual SDK reads to the caller's page limit (<= MAX_PAGE_LIMIT)
    # and adapt downward when wide rows could approach Gateway's 8 MiB SDK cap.
    base_page_limit = min(max(1, limit), MAX_PAGE_LIMIT) if catchup_enabled else limit
    first_page = newest
    cuts = {events[0]["id"]: [newest["cursors"]["before"], newest["has_before"]]} if events else {}
    wire_size = sum(wire_encoded_len(row) for row in events)
    while events and len(events) < target_limit and first_page["has_before"]:
        first_rev, _ = position(events[0])
        # Stop once the read reaches the copy: its last row is in hand (the
        # usual small gap: probe plus one page), the read crossed into the copy's
        # revisions, or the first visible row of the next revision is held.
        if same_file and (
            (old_last is not None and any(row["id"] == old_last for row in events))
            or first_rev <= previous_rev
            or starts_next_revision(events[0], previous_rev)
        ):
            break
        if catchup_enabled and (requests >= max_requests or time.monotonic() >= deadline):
            break
        if byte_budget is not None and wire_size >= byte_budget:
            break
        cursor = token(first_page, "before")
        if not cursor:
            raise ValueError("Gateway latest page has no earlier cursor")
        remaining = target_limit - len(events)
        if catchup_enabled:
            avg_row_chars = max(1, wire_size // max(1, len(events)))
            # Leave headroom for both Gateway's 8 MiB SDK page limit and remaining IPC budget.
            sdk_safe = max(1, min(base_page_limit, MAX_SDK_PAGE_BYTES // avg_row_chars))
            if byte_budget is not None:
                budget_left = max(0, byte_budget - wire_size)
                ipc_safe = max(1, budget_left // avg_row_chars)
                page_cap = min(sdk_safe, ipc_safe)
            else:
                page_cap = sdk_safe
        else:
            page_cap = base_page_limit
        # Full pages. Revision gaps and ordinals cannot size the read: a busy
        # lane writes several visible rows per revision and ordinals count
        # hidden fragments. Reaching past the copy costs at most this one page
        # of rows the caller de-duplicates; the stop above ends the walk there.
        count = min(remaining, page_cap)
        try:
            older, used_count = await read_adaptive(cursor, count)
        except Exception as exc:
            if _is_sdk_page_size_error(exc):
                # An older row still failed with a typed SDK/Gateway size error
                # even at count=1. Keep the valid newest suffix with its real
                # before cursor (non-contiguous -> mode="replace") instead of
                # aborting the entire latest read; auth/authority/other errors
                # still propagate immediately.
                break
            raise
        if used_count < count:
            base_page_limit = min(base_page_limit, used_count)
        if older["head"] != head or not older["events"] or position(older["events"][-1]) >= position(events[0]):
            raise ValueError("Gateway earlier page did not advance within its snapshot")
        older_wire = sum(wire_encoded_len(row) for row in older["events"])
        older_whole = all(fits_bridge_whole(row) for row in older["events"])
        if (byte_budget is not None and wire_size + older_wire > byte_budget) or not older_whole:
            if (
                used_count > 1
                and requests < max_requests
                and time.monotonic() < deadline
            ):
                base_page_limit = min(base_page_limit, max(1, used_count // 2))
                continue
            # Do not include a page that would push the wire reply past the
            # transport budget or trigger per-field bridge clipping; keep the
            # previous real before cursor cleanly.
            break
        events = older["events"] + events
        first_page = older
        cuts[older["events"][0]["id"]] = [older["cursors"]["before"], older["has_before"]]
        wire_size += older_wire
    # A full page may begin inside the copy, so the boundary row (first
    # visible row of previous_rev + 1) can sit anywhere in the suffix.
    contiguous = bool(same_file and events and (
        (old_last is not None and any(row["id"] == old_last for row in events))
        or (old_last is None and any(position(row)[0] <= previous_rev for row in events))
        or any(starts_next_revision(row, previous_rev) for row in events)))
    return {**newest, "events": events, "has_before": first_page["has_before"],
            "cursors": {"before": first_page["cursors"]["before"], "after": newest["cursors"]["after"]},
            **({"_cuts": cuts} if cuts else {})}, contiguous
