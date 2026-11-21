"""Local comment threads on action items.

Non-rebuildable product data in the Lens store (see
``lens.stores.action_board_schema``). Threads belong to a task; entries
belong to a thread; receipts belong to an entry. Membership is checked in
code inside each write transaction (the store does not enforce foreign keys).

Rules:

- Entries are append-only. Body and authorship never change; no verb edits
  or deletes an entry (a storage trigger refuses UPDATE as well).
- The local append verb records only entries typed in this Lens:
  ``note``/``ask`` (and ``system``), authored by the local user
  (``source == "local_user"``). Agent ``reply`` entries are a relay storage
  shape (``source == "relay"`` with the provider message ids); no local verb
  can write one.
- Delivery is never a rewrite of an entry. Each piece of delivery evidence is
  a separate append-only receipt; an entry's ``delivery`` is its latest.
  Nothing here sends anything.
- A thread's task never changes, so moving a task between projects or tracks
  never touches its threads, entries or receipts.

Writes emit ``action_item_threads_changed`` after commit with
``{taskId, threadId, change, entryId?}``.
"""
from __future__ import annotations

import json
import re
import time
import uuid
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.domains.projects._helpers import _project_ms
from lens.domains.projects.action_board_rules import (
    entity_id,
    multiline_text,
    single_line_text,
)
from lens.domains.projects.action_items import (
    ActionItemHasThreadsError,
    _read_connection,
    _write_transaction,
)
from lens.schemas import (
    ActionItemThread,
    ActionItemThreadAppendArgs,
    ActionItemThreadAuthor,
    ActionItemThreadEntriesListArgs,
    ActionItemThreadEntriesListResult,
    ActionItemThreadEntry,
    ActionItemThreadEntryReceipt,
    ActionItemThreadOpenArgs,
    ActionItemThreadPage,
    ActionItemThreadReceiptArgs,
    ActionItemThreadRelayRef,
    ActionItemThreadsListArgs,
    ActionItemThreadsListResult,
    ActionItemThreadStateArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

_CHANGE_CHANNEL = "action_item_threads_changed"
_THREAD_TITLE_MAX = 200
_ENTRY_BODY_MAX = 8000
_AUTHOR_ID_MAX = 128
_AUTHOR_LABEL_MAX = 120
_LOCAL_ENTRY_KINDS = ("note", "ask", "system")
_RECEIPT_KINDS = ("note", "ask")
_RECEIPT_STATES = ("not_sent", "accepted_by_bus", "failed", "unknown")
_RECEIPT_PROVIDER = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
_RECEIPT_MESSAGE_ID_MAX = 256
_RECEIPT_DETAIL_MAX = 1000
_RECEIPT_TARGET_MAX_BYTES = 4096
_ENTRY_LIMIT_MAX = 100
_THREAD_LIMIT_MAX = 50
_ENTRIES_PAGE_MAX = 200

_THREAD_COLUMNS = "t.id, t.task_id, t.number, t.title, t.state, t.created_at, t.closed_at"
_ENTRY_COLUMNS = (
    "id, thread_id, number, kind, author_type, author_id, author_label, source, "
    "relay_provider_id, relay_message_id, body, created_at"
)
_RECEIPT_COLUMNS = (
    "id, entry_id, number, state, target_json, provider_id, message_id, detail, recorded_at"
)
_RECEIPT_COLUMNS_R = ", ".join(f"r.{name.strip()}" for name in _RECEIPT_COLUMNS.split(","))


# ---------------------------------------------------------------------------
# Row mapping
# ---------------------------------------------------------------------------

def _thread_from_row(row: Any) -> ActionItemThread:
    thread_id, task_id, number, title, state, created_at, closed_at, entry_count = row
    return ActionItemThread(
        id=str(thread_id),
        task_id=str(task_id),
        number=int(number),
        title=None if title is None else str(title),
        state=str(state),
        created_at=_project_ms(created_at),
        closed_at=None if closed_at is None else _project_ms(closed_at),
        entry_count=int(entry_count),
    )


def _receipt_from_row(row: Any) -> ActionItemThreadEntryReceipt:
    (
        receipt_id, entry_id, _number, state, target_json,
        provider_id, message_id, detail, recorded_at,
    ) = row
    try:
        target = json.loads(str(target_json or "{}"))
    except ValueError:
        target = {}
    return ActionItemThreadEntryReceipt(
        id=str(receipt_id),
        entry_id=str(entry_id),
        state=str(state),
        target=target if isinstance(target, dict) else {},
        provider_id=None if provider_id is None else str(provider_id),
        message_id=None if message_id is None else str(message_id),
        detail=str(detail or ""),
        recorded_at=_project_ms(recorded_at),
    )


def _entry_from_row(row: Any, delivery: ActionItemThreadEntryReceipt | None) -> ActionItemThreadEntry:
    (
        entry_id, thread_id, number, kind, author_type, author_id, author_label,
        source, relay_provider_id, relay_message_id, body, created_at,
    ) = row
    relay = (
        ActionItemThreadRelayRef(provider_id=str(relay_provider_id), message_id=str(relay_message_id))
        if relay_provider_id is not None and relay_message_id is not None
        else None
    )
    return ActionItemThreadEntry(
        id=str(entry_id),
        thread_id=str(thread_id),
        number=int(number),
        kind=str(kind),
        author=ActionItemThreadAuthor(type=str(author_type), id=str(author_id), label=str(author_label)),
        source=str(source),
        relay=relay,
        body=str(body),
        created_at=_project_ms(created_at),
        delivery=delivery,
    )


def _latest_receipts(conn: Any, entry_ids: list[str]) -> dict[str, ActionItemThreadEntryReceipt]:
    if not entry_ids:
        return {}
    marks = ", ".join("?" for _ in entry_ids)
    rows = conn.execute(
        f"""
        SELECT {_RECEIPT_COLUMNS_R}
        FROM action_item_thread_receipts r
        JOIN (
            SELECT entry_id, MAX(number) AS number
            FROM action_item_thread_receipts
            WHERE entry_id IN ({marks})
            GROUP BY entry_id
        ) latest ON latest.entry_id = r.entry_id AND latest.number = r.number
        """,
        entry_ids,
    ).fetchall()
    return {str(row[1]): _receipt_from_row(row) for row in rows}


def _entries_with_delivery(conn: Any, rows: list[Any]) -> list[ActionItemThreadEntry]:
    receipts = _latest_receipts(conn, [str(row[0]) for row in rows])
    return [_entry_from_row(row, receipts.get(str(row[0]))) for row in rows]


def _read_thread(conn: Any, thread_id: str) -> ActionItemThread | None:
    row = conn.execute(
        f"""
        SELECT {_THREAD_COLUMNS},
               (SELECT COUNT(*) FROM action_item_thread_entries e WHERE e.thread_id = t.id)
        FROM action_item_threads t WHERE t.id = ?
        """,
        (thread_id,),
    ).fetchone()
    return None if row is None else _thread_from_row(row)


def _require_thread(conn: Any, thread_id: str) -> ActionItemThread:
    thread = _read_thread(conn, thread_id)
    if thread is None:
        raise RuntimeError(f"action item thread not found: {thread_id}")
    return thread


def _require_task(conn: Any, task_id: str) -> None:
    if conn.execute("SELECT 1 FROM action_items WHERE id = ?", (task_id,)).fetchone() is None:
        raise RuntimeError(f"action item not found: {task_id}")


def _entry_page(conn: Any, thread_id: str, before: int | None, limit: int) -> tuple[list[ActionItemThreadEntry], int | None]:
    """The ``limit`` newest entries below ``before``, oldest first, plus the next cursor."""
    rows = conn.execute(
        f"""
        SELECT {_ENTRY_COLUMNS} FROM action_item_thread_entries
        WHERE thread_id = ? AND (? IS NULL OR number < ?)
        ORDER BY number DESC
        LIMIT ?
        """,
        (thread_id, before, before, limit + 1),
    ).fetchall()
    more = len(rows) > limit
    rows = list(reversed(rows[:limit]))
    entries = _entries_with_delivery(conn, rows)
    return entries, (entries[0].number if more and entries else None)


def _bounded_int(value: int, label: str, high: int) -> int:
    if not 1 <= int(value) <= high:
        raise RuntimeError(f"{label} must be between 1 and {high}")
    return int(value)


def _cursor(value: int | None, label: str) -> int | None:
    if value is None:
        return None
    if int(value) < 1:
        raise RuntimeError(f"{label} must be a positive entry number")
    return int(value)


def _event(thread: ActionItemThread, change: str, **extra: Any) -> dict[str, Any]:
    return {"taskId": thread.task_id, "threadId": thread.id, "change": change, **extra}


# ---------------------------------------------------------------------------
# Reads
# ---------------------------------------------------------------------------

async def action_item_threads_list_impl(
    body: ActionItemThreadsListArgs,
    app_handle: "AppHandle",
) -> ActionItemThreadsListResult:
    """A task's threads, newest first, each with its newest entries."""
    task_id = entity_id(body.task_id, "task id")
    entry_limit = _bounded_int(body.entry_limit, "entry_limit", _ENTRY_LIMIT_MAX)
    thread_limit = _bounded_int(body.thread_limit, "thread_limit", _THREAD_LIMIT_MAX)
    before = _cursor(body.threads_before, "threads_before")
    with _read_connection() as conn:
        _require_task(conn, task_id)
        rows = conn.execute(
            f"""
            SELECT {_THREAD_COLUMNS},
                   (SELECT COUNT(*) FROM action_item_thread_entries e WHERE e.thread_id = t.id)
            FROM action_item_threads t
            WHERE t.task_id = ? AND (? IS NULL OR t.number < ?)
            ORDER BY t.number DESC
            LIMIT ?
            """,
            (task_id, before, before, thread_limit + 1),
        ).fetchall()
        more = len(rows) > thread_limit
        threads = [_thread_from_row(row) for row in rows[:thread_limit]]
        pages = []
        for thread in threads:
            entries, entries_before = _entry_page(conn, thread.id, None, entry_limit)
            pages.append(ActionItemThreadPage(thread=thread, entries=entries, entries_before=entries_before))
    return ActionItemThreadsListResult(
        task_id=task_id,
        threads=pages,
        threads_before=threads[-1].number if more and threads else None,
    )


async def action_item_thread_entries_list_impl(
    body: ActionItemThreadEntriesListArgs,
    app_handle: "AppHandle",
) -> ActionItemThreadEntriesListResult:
    """Older entries of one thread: the newest ``limit`` numbered below ``before``."""
    thread_id = entity_id(body.thread_id, "thread id")
    limit = _bounded_int(body.limit, "limit", _ENTRIES_PAGE_MAX)
    before = _cursor(body.before, "before")
    with _read_connection() as conn:
        _require_thread(conn, thread_id)
        entries, next_before = _entry_page(conn, thread_id, before, limit)
    return ActionItemThreadEntriesListResult(thread_id=thread_id, entries=entries, before=next_before)


# ---------------------------------------------------------------------------
# Writes
# ---------------------------------------------------------------------------

async def action_item_thread_open_impl(
    body: ActionItemThreadOpenArgs,
    app_handle: "AppHandle",
) -> ActionItemThread:
    """Open a new thread on a task (with or without a project)."""
    task_id = entity_id(body.task_id, "task id")
    title = (
        None
        if body.title is None
        else single_line_text(body.title, "thread title", max_len=_THREAD_TITLE_MAX, required=False) or None
    )
    with _write_transaction() as conn:
        _require_task(conn, task_id)
        (last,) = conn.execute(
            "SELECT MAX(number) FROM action_item_threads WHERE task_id = ?",
            (task_id,),
        ).fetchone()
        thread_id = uuid.uuid4().hex
        conn.execute(
            """
            INSERT INTO action_item_threads (id, task_id, number, title, state, created_at, closed_at)
            VALUES (?, ?, ?, ?, 'open', ?, NULL)
            """,
            (thread_id, task_id, int(last or 0) + 1, title, time.time()),
        )
        thread = _require_thread(conn, thread_id)
    emit_change(app_handle, _CHANGE_CHANNEL, _event(thread, "opened"))
    return thread


async def action_item_thread_append_impl(
    body: ActionItemThreadAppendArgs,
    app_handle: "AppHandle",
) -> ActionItemThreadEntry:
    """Append a locally typed, user-authored entry.

    ``note`` and ``ask`` need an open thread; ``system`` may be appended to a
    closed one. ``reply`` is refused: replies arrive only through a relay.
    """
    thread_id = entity_id(body.thread_id, "thread id")
    if body.kind == "reply":
        raise RuntimeError(
            "reply entries come only from a relay; append accepts note, ask or system"
        )
    if body.kind not in _LOCAL_ENTRY_KINDS:
        raise RuntimeError("invalid entry kind: must be note, ask or system")
    entry_body = multiline_text(body.body, "entry body", max_len=_ENTRY_BODY_MAX)
    if not entry_body.strip():
        raise RuntimeError("entry body cannot be empty")
    author_id = single_line_text(body.author.id, "author id", max_len=_AUTHOR_ID_MAX, required=True)
    author_label = single_line_text(
        body.author.label, "author label", max_len=_AUTHOR_LABEL_MAX, required=True
    )
    with _write_transaction() as conn:
        thread = _require_thread(conn, thread_id)
        if thread.state == "closed" and body.kind != "system":
            raise RuntimeError(f"thread is closed: {thread_id}")
        entry_id = uuid.uuid4().hex
        conn.execute(
            f"""
            INSERT INTO action_item_thread_entries ({_ENTRY_COLUMNS})
            VALUES (?, ?, ?, ?, 'user', ?, ?, 'local_user', NULL, NULL, ?, ?)
            """,
            (
                entry_id,
                thread_id,
                thread.entry_count + 1,
                body.kind,
                author_id,
                author_label,
                entry_body,
                time.time(),
            ),
        )
        row = conn.execute(
            f"SELECT {_ENTRY_COLUMNS} FROM action_item_thread_entries WHERE id = ?",
            (entry_id,),
        ).fetchone()
        entry = _entry_from_row(row, None)
    emit_change(app_handle, _CHANGE_CHANNEL, _event(thread, "appended", entryId=entry.id))
    return entry


async def _set_thread_state(
    body: ActionItemThreadStateArgs,
    app_handle: "AppHandle",
    *,
    state: str,
    change: str,
) -> ActionItemThread:
    thread_id = entity_id(body.thread_id, "thread id")
    with _write_transaction() as conn:
        thread = _require_thread(conn, thread_id)
        if thread.state == state:
            return thread
        conn.execute(
            "UPDATE action_item_threads SET state = ?, closed_at = ? WHERE id = ?",
            (state, time.time() if state == "closed" else None, thread_id),
        )
        thread = _require_thread(conn, thread_id)
    emit_change(app_handle, _CHANGE_CHANNEL, _event(thread, change))
    return thread


async def action_item_thread_close_impl(
    body: ActionItemThreadStateArgs,
    app_handle: "AppHandle",
) -> ActionItemThread:
    """Close a thread (a state change, never a delete). Closing a closed thread is a no-op."""
    return await _set_thread_state(body, app_handle, state="closed", change="closed")


async def action_item_thread_reopen_impl(
    body: ActionItemThreadStateArgs,
    app_handle: "AppHandle",
) -> ActionItemThread:
    """Reopen a closed thread. Reopening an open thread is a no-op."""
    return await _set_thread_state(body, app_handle, state="open", change="reopened")


# ---------------------------------------------------------------------------
# Delivery receipts (relay-side; deliberately not a wire verb)
# ---------------------------------------------------------------------------

def _receipt_target_json(value: Any) -> str:
    if not isinstance(value, dict):
        raise RuntimeError("receipt target must be an object")
    try:
        text = json.dumps(value, separators=(",", ":"), sort_keys=True, allow_nan=False)
    except (TypeError, ValueError) as exc:
        raise RuntimeError("receipt target must be finite JSON") from exc
    if len(text.encode("utf-8")) > _RECEIPT_TARGET_MAX_BYTES:
        raise RuntimeError(f"receipt target exceeds {_RECEIPT_TARGET_MAX_BYTES} bytes")
    return text


async def record_thread_entry_receipt(
    body: ActionItemThreadReceiptArgs,
    app_handle: "AppHandle",
) -> ActionItemThreadEntryReceipt:
    """Append delivery evidence for a local note/ask entry.

    For the future relay path only: it is not registered as a wire verb,
    because only the relay holds the evidence. ``accepted_by_bus`` needs the
    bus's ``provider_id`` and ``message_id``; ``not_sent`` cannot carry a
    message id. An identical receipt (same entry, state, provider and
    message) is returned instead of duplicated. A provider message id that
    already belongs to another entry is refused.
    """
    entry_id = entity_id(body.entry_id, "entry id")
    if body.state not in _RECEIPT_STATES:
        raise RuntimeError(
            "invalid receipt state: must be not_sent, accepted_by_bus, failed or unknown"
        )
    provider_id = body.provider_id
    if provider_id is not None and not _RECEIPT_PROVIDER.fullmatch(provider_id):
        raise RuntimeError("invalid receipt provider_id")
    message_id = (
        None
        if body.message_id is None
        else single_line_text(
            body.message_id, "receipt message_id", max_len=_RECEIPT_MESSAGE_ID_MAX, required=True
        )
    )
    if body.state == "accepted_by_bus" and (provider_id is None or message_id is None):
        raise RuntimeError("accepted_by_bus needs provider_id and message_id")
    if body.state == "not_sent" and message_id is not None:
        raise RuntimeError("not_sent cannot carry a message_id")
    target_json = _receipt_target_json(body.target)
    detail = multiline_text(body.detail, "receipt detail", max_len=_RECEIPT_DETAIL_MAX)
    created = False
    with _write_transaction() as conn:
        entry = conn.execute(
            "SELECT thread_id, kind, source FROM action_item_thread_entries WHERE id = ?",
            (entry_id,),
        ).fetchone()
        if entry is None:
            raise RuntimeError(f"action item thread entry not found: {entry_id}")
        if str(entry[1]) not in _RECEIPT_KINDS or str(entry[2]) != "local_user":
            raise RuntimeError("only note and ask entries have delivery receipts")
        thread = _require_thread(conn, str(entry[0]))
        existing = None
        if message_id is not None:
            owners = conn.execute(
                f"""
                SELECT {_RECEIPT_COLUMNS} FROM action_item_thread_receipts
                WHERE provider_id IS ? AND message_id = ?
                ORDER BY entry_id, number
                """,
                (provider_id, message_id),
            ).fetchall()
            if any(str(row[1]) != entry_id for row in owners):
                raise RuntimeError(f"message {message_id} already belongs to another entry")
            existing = next((row for row in owners if str(row[3]) == body.state), None)
        if existing is not None:
            receipt = _receipt_from_row(existing)
        else:
            (last,) = conn.execute(
                "SELECT MAX(number) FROM action_item_thread_receipts WHERE entry_id = ?",
                (entry_id,),
            ).fetchone()
            receipt_id = uuid.uuid4().hex
            conn.execute(
                f"""
                INSERT INTO action_item_thread_receipts ({_RECEIPT_COLUMNS})
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    receipt_id, entry_id, int(last or 0) + 1, body.state, target_json,
                    provider_id, message_id, detail, time.time(),
                ),
            )
            receipt = _receipt_from_row(
                conn.execute(
                    f"SELECT {_RECEIPT_COLUMNS} FROM action_item_thread_receipts WHERE id = ?",
                    (receipt_id,),
                ).fetchone()
            )
            created = True
    if created:
        emit_change(app_handle, _CHANGE_CHANNEL, _event(thread, "receipt", entryId=entry_id))
    return receipt


# ---------------------------------------------------------------------------
# Task deletion (called inside the item delete transaction)
# ---------------------------------------------------------------------------

def _delete_task_threads(conn: Any, task_id: str, *, delete_threads: bool) -> int:
    """Refuse, or delete the task's threads, entries and receipts. Returns the thread count."""
    (count,) = conn.execute(
        "SELECT COUNT(*) FROM action_item_threads WHERE task_id = ?",
        (task_id,),
    ).fetchone()
    count = int(count)
    if count == 0:
        return 0
    if not delete_threads:
        raise ActionItemHasThreadsError(task_id, count)
    thread_ids = "SELECT id FROM action_item_threads WHERE task_id = ?"
    conn.execute(
        f"""
        DELETE FROM action_item_thread_receipts WHERE entry_id IN (
            SELECT id FROM action_item_thread_entries WHERE thread_id IN ({thread_ids})
        )
        """,
        (task_id,),
    )
    conn.execute(
        f"DELETE FROM action_item_thread_entries WHERE thread_id IN ({thread_ids})",
        (task_id,),
    )
    conn.execute("DELETE FROM action_item_threads WHERE task_id = ?", (task_id,))
    return count

