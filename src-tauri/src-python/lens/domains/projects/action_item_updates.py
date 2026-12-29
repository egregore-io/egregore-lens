"""Action Board ticket updates: append-only progress log apart from Discussion.

Portable — only SQLite + schemas. No runtime/session_manager coupling.
A new entry stages ``update:<id>`` on ``lens.action-board/items`` inside its
own write transaction (B3); the entry and its ticket carry the seq.
"""
from __future__ import annotations

import json
import logging
import re
import sqlite3
import time
import uuid
from collections.abc import Sequence
from typing import TYPE_CHECKING, Any

from lens.domains.projects import board_lane
from lens.domains.projects.action_board_rules import has_control_character
from lens.domains.projects.uncounted_notes import COUNTED_NOTE, is_uncounted_note
from lens.schemas import (
    ActionItemLatestUpdate,
    ActionItemNote,
    ActionItemUpdate,
    ActionItemUpdateAddArgs,
    ActionItemUpdatesListArgs,
    ActionItemUpdatesListResult,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

MANUAL_UPDATE_KINDS: tuple[str, ...] = (
    "started",
    "sent_to_review",
    "held",
    "passed",
    "shipped",
    "blocked",
    "note",
)
AUTO_UPDATE_KINDS: tuple[str, ...] = (
    "status_change",
    "assignee_change",
)
ALL_UPDATE_KINDS: tuple[str, ...] = (*MANUAL_UPDATE_KINDS, *AUTO_UPDATE_KINDS)
UPDATE_SOURCES: tuple[str, ...] = ("ui", "cli", "bus", "auto")

MAX_BODY_CHARS = 500
MAX_FINDINGS = 10
MAX_FINDING_CHARS = 200
MAX_AUTHOR_CHARS = 120
MAX_BUS_MESSAGE_ID_CHARS = 200
MAX_ENVELOPE_BYTES = 65_536
MAX_UPDATES_PER_ITEM = 500
MAX_LIST_UPDATES = 200
TICKET_UPDATES_CHANNEL = "ticket-updates"

_TICKET_REF_RE = re.compile(r"T-([1-9][0-9]*)")


def _clean_single_line(raw: Any, *, field: str, max_chars: int, required: bool = True) -> str:
    if not isinstance(raw, str):
        raise ValueError(f"invalid {field}: expected string")
    text = raw.strip()
    if required and not text:
        raise ValueError(f"{field} cannot be empty")
    if len(text) > max_chars:
        raise ValueError(f"{field} exceeds {max_chars} characters")
    if has_control_character(text):
        raise ValueError(f"{field} must be a single line without control characters")
    try:
        text.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ValueError(f"{field} is not valid UTF-8") from exc
    return text


def validate_manual_kind(kind: Any) -> str:
    if not isinstance(kind, str) or kind not in MANUAL_UPDATE_KINDS:
        allowed = ", ".join(MANUAL_UPDATE_KINDS)
        raise ValueError(f"invalid update kind {kind!r}; expected one of: {allowed}")
    return kind


def validate_findings(kind: str, findings: Any) -> list[str]:
    if findings is None:
        return []
    if not isinstance(findings, list):
        raise ValueError("findings must be a list of strings")
    if not findings:
        return []
    if kind != "held":
        raise ValueError("findings are only allowed for 'held' updates")
    if len(findings) > MAX_FINDINGS:
        raise ValueError(f"findings exceed maximum of {MAX_FINDINGS}")
    cleaned: list[str] = []
    for entry in findings:
        cleaned.append(_clean_single_line(entry, field="finding", max_chars=MAX_FINDING_CHARS))
    return cleaned


def _row_to_update(row: Any) -> ActionItemUpdate:
    findings_raw = row[4]
    findings: list[str] = []
    if findings_raw:
        try:
            parsed = json.loads(str(findings_raw))
            if isinstance(parsed, list):
                findings = [str(v) for v in parsed]
        except Exception:
            findings = []
    return ActionItemUpdate(
        id=str(row[0]),
        itemId=str(row[1]),
        kind=str(row[2]),
        body=str(row[3]),
        findings=findings,
        author=str(row[5]),
        source=str(row[6]),
        auto=bool(row[7]),
        createdAt=int(round(float(row[8]) * 1000)),
        busMessageId=None if row[9] is None else str(row[9]),
    )


def insert_update(
    conn: sqlite3.Connection,
    *,
    item_id: str,
    kind: str,
    body: str,
    author: str,
    source: str,
    auto: bool = False,
    findings: list[str] | None = None,
    bus_message_id: str | None = None,
    now_s: float | None = None,
) -> ActionItemUpdate | None:
    """Insert an update row inside the caller's transaction.

    Returns ``None`` if ``bus_message_id`` was already recorded (idempotent).
    """
    if auto:
        if kind not in AUTO_UPDATE_KINDS:
            raise ValueError(f"invalid auto update kind: {kind!r}")
        if source != "auto":
            raise ValueError("auto updates must use source='auto'")
        cleaned_findings: list[str] = []
    else:
        kind = validate_manual_kind(kind)
        if source not in ("ui", "cli", "bus"):
            raise ValueError(f"invalid update source: {source!r}")
        cleaned_findings = validate_findings(kind, findings)
        from lens.project_document_rules import require_message
        require_message("update", str(body or ""))

    cleaned_body = _clean_single_line(body, field="body", max_chars=MAX_BODY_CHARS)
    cleaned_author = _clean_single_line(author, field="author", max_chars=MAX_AUTHOR_CHARS)
    from lens.domains.projects._agent_identity import is_durable_agent_id, resolve_agent_display_name

    if is_durable_agent_id(cleaned_author):
        item_proj_row = conn.execute(
            "SELECT COALESCE(project_id, '') FROM action_items WHERE id = ?",
            (item_id,),
        ).fetchone()
        item_proj_id = str(item_proj_row[0] or "") if item_proj_row else ""
        cleaned_author = resolve_agent_display_name(
            conn, cleaned_author, project_id=item_proj_id or None
        )
    cleaned_bus_id: str | None = None
    if bus_message_id is not None:
        cleaned_bus_id = _clean_single_line(
            bus_message_id, field="bus_message_id", max_chars=MAX_BUS_MESSAGE_ID_CHARS
        )

    exists = conn.execute("SELECT 1 FROM action_items WHERE id = ?", (item_id,)).fetchone()
    if exists is None:
        raise ValueError(f"action item not found: {item_id}")

    if cleaned_bus_id is not None:
        dup = conn.execute(
            "SELECT 1 FROM action_item_updates WHERE bus_message_id = ?",
            (cleaned_bus_id,),
        ).fetchone()
        if dup is not None:
            return None

    # What was done is no word about the ticket: it neither fills the ticket nor
    # is refused by a full one (whatever waits for it would never start).
    count_row = None if is_uncounted_note(kind, cleaned_body, source, auto) else conn.execute(
        f"SELECT COUNT(*) FROM action_item_updates WHERE item_id = ? AND {COUNTED_NOTE}",
        (item_id,),
    ).fetchone()
    if count_row is not None and int(count_row[0]) >= MAX_UPDATES_PER_ITEM:
        if auto:
            return None
        raise ValueError(f"ticket has reached the maximum of {MAX_UPDATES_PER_ITEM} updates")

    update_id = f"upd_{uuid.uuid4().hex[:12]}"
    ts = time.time() if now_s is None else float(now_s)
    findings_json = json.dumps(cleaned_findings, ensure_ascii=False, separators=(",", ":")) if cleaned_findings else None
    try:
        conn.execute(
            """
            INSERT INTO action_item_updates (
                id, item_id, kind, body, findings_json, author, source, auto, created_at, bus_message_id
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                update_id,
                item_id,
                kind,
                cleaned_body,
                findings_json,
                cleaned_author,
                source,
                1 if auto else 0,
                ts,
                cleaned_bus_id,
            ),
        )
    except sqlite3.IntegrityError:
        if cleaned_bus_id is not None:
            return None
        raise

    return ActionItemUpdate(
        id=update_id,
        itemId=item_id,
        kind=kind,
        body=cleaned_body,
        findings=cleaned_findings,
        author=cleaned_author,
        source=source,
        auto=auto,
        createdAt=int(round(ts * 1000)),
        busMessageId=cleaned_bus_id,
    )


_STATUS_LABELS: dict[str, str] = {
    "backlog": "Backlog",
    "todo": "Todo",
    "in_progress": "In Progress",
    "in_review": "In Review",
    "blocked": "Blocked",
    "done": "Done",
    "cancelled": "Cancelled",
    "dropped": "Dropped",
}

_REDUNDANT_STATUS_NOTE_RE = re.compile(r"^Status:?\s+\S+\s*(?:->|→)\s*\S+$", re.IGNORECASE)
_REDUNDANT_ASSIGN_NOTE_RE = re.compile(
    r"^(?:Assigned\s+\S+\s*(?:->|→)\s*\S+|Assigned to .+|Unassigned)$",
    re.IGNORECASE,
)

# Historical CLI `lens-cmd projects ticket status|assign` wrote a duplicate manual note alongside
# the automatic status_change/assignee_change row. Exclude those exact duplicates from summaries.
_LEGACY_CLI_DUP_FILTER = (
    "NOT (kind = 'note' AND auto = 0 AND source = 'cli' "
    "AND (body GLOB 'Status * -> *' OR body GLOB 'Assigned * -> *'))"
)


def human_status_label(status: str | None, explicit_label: str | None = None) -> str:
    if explicit_label and explicit_label.strip():
        return explicit_label.strip()
    raw = str(status or "").strip()
    if not raw or raw.lower() == "none":
        return ""
    mapped = _STATUS_LABELS.get(raw.lower())
    if mapped:
        return mapped
    return " ".join(part.capitalize() for part in re.split(r"[_-]+", raw) if part) or raw


def is_redundant_auto_note(note: str | None, auto_updates: list[ActionItemUpdate]) -> bool:
    """True when `note` duplicates a status_change or assignee_change already recorded in this write."""
    text = str(note or "").strip()
    if not text or not auto_updates:
        return False
    kinds = {u.kind for u in auto_updates}
    if "status_change" in kinds and _REDUNDANT_STATUS_NOTE_RE.match(text):
        return True
    if "assignee_change" in kinds and _REDUNDANT_ASSIGN_NOTE_RE.match(text):
        return True
    return False


def record_auto_updates(
    conn: sqlite3.Connection,
    *,
    item_id: str,
    old_status: str,
    new_status: str,
    old_status_label: str | None = None,
    new_status_label: str | None = None,
    old_assignee_id: str,
    new_assignee_id: str,
    now_s: float,
    author: str = "system",
) -> list[ActionItemUpdate]:
    """Write automatic status_change / assignee_change rows inside the item update transaction."""
    created: list[ActionItemUpdate] = []
    if old_status != new_status:
        before_label = human_status_label(old_status, old_status_label)
        after_label = human_status_label(new_status, new_status_label) or new_status
        body = f"{before_label} → {after_label}" if before_label else f"Moved to {after_label}"
        row = insert_update(
            conn,
            item_id=item_id,
            kind="status_change",
            body=body,
            author=author,
            source="auto",
            auto=True,
            now_s=now_s,
        )
        if row is not None:
            created.append(row)
    if old_assignee_id != new_assignee_id:
        body = f"Assigned to {new_assignee_id}" if new_assignee_id else "Unassigned"
        row = insert_update(
            conn,
            item_id=item_id,
            kind="assignee_change",
            body=body,
            author=author,
            source="auto",
            auto=True,
            now_s=now_s,
        )
        if row is not None:
            created.append(row)
    return created


def batch_update_summaries_dicts(
    conn: sqlite3.Connection,
    item_ids: list[str] | None = None,
) -> dict[str, tuple[dict[str, Any] | None, int]]:
    """Fetch ``(latestUpdate_dict, updateCount)`` in one unsorted SQLite scan (zero window sort / zero Pydantic)."""
    if item_ids is not None and not item_ids:
        return {}
    if item_ids is None:
        rows = conn.execute(
            f"""
            SELECT item_id, rowid, created_at, id, kind, body, author, auto
            FROM action_item_updates
            WHERE {_LEGACY_CLI_DUP_FILTER}
            """
        ).fetchall()
    else:
        placeholders = ",".join("?" for _ in item_ids)
        rows = conn.execute(
            f"""
            SELECT item_id, rowid, created_at, id, kind, body, author, auto
            FROM action_item_updates
            WHERE item_id IN ({placeholders}) AND {_LEGACY_CLI_DUP_FILTER}
            """,
            item_ids,
        ).fetchall()

    counts: dict[str, int] = {}
    best: dict[str, tuple[float, int, Any, Any, Any, Any, Any]] = {}
    for row in rows:
        iid = str(row[0])
        counts[iid] = counts.get(iid, 0) + 1
        rid = int(row[1])
        ts = float(row[2])
        cur = best.get(iid)
        if cur is None or ts > cur[0] or (ts == cur[0] and rid > cur[1]):
            best[iid] = (ts, rid, row[3], row[4], row[5], row[6], row[7])

    from lens.domains.projects._agent_identity import resolve_agent_display_names_batch

    resolved_authors = resolve_agent_display_names_batch(conn, (str(v[5]) for v in best.values()))
    out: dict[str, tuple[dict[str, Any] | None, int]] = {}
    for iid, (ts, _rid, uid, kind, body, raw_author_val, auto) in best.items():
        raw_author = str(raw_author_val)
        latest_dict = {
            "id": str(uid),
            "kind": str(kind),
            "body": str(body),
            "author": resolved_authors.get(raw_author, raw_author),
            "auto": bool(auto),
            "createdAt": int(round(ts * 1000)),
        }
        out[iid] = (latest_dict, counts[iid])
    return out


def batch_update_summaries(
    conn: sqlite3.Connection,
    item_ids: list[str] | None = None,
) -> dict[str, tuple[ActionItemLatestUpdate | None, int]]:
    """Fetch (latestUpdate, updateCount) for items in O(1) SQL queries (zero N+1)."""
    if item_ids is not None and not item_ids:
        return {}
    if item_ids is None:
        count_rows = conn.execute(
            f"SELECT item_id, COUNT(*) FROM action_item_updates WHERE {_LEGACY_CLI_DUP_FILTER} GROUP BY item_id"
        ).fetchall()
        latest_rows = conn.execute(
            f"""
            SELECT item_id, id, kind, body, author, auto, created_at
            FROM (
                SELECT
                    item_id, id, kind, body, author, auto, created_at,
                    ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY created_at DESC, rowid DESC) AS rn
                FROM action_item_updates
                WHERE {_LEGACY_CLI_DUP_FILTER}
            )
            WHERE rn = 1
            """
        ).fetchall()
    else:
        placeholders = ",".join("?" for _ in item_ids)
        count_rows = conn.execute(
            f"SELECT item_id, COUNT(*) FROM action_item_updates WHERE item_id IN ({placeholders}) AND {_LEGACY_CLI_DUP_FILTER} GROUP BY item_id",
            item_ids,
        ).fetchall()
        latest_rows = conn.execute(
            f"""
            SELECT item_id, id, kind, body, author, auto, created_at
            FROM (
                SELECT
                    item_id, id, kind, body, author, auto, created_at,
                    ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY created_at DESC, rowid DESC) AS rn
                FROM action_item_updates
                WHERE item_id IN ({placeholders}) AND {_LEGACY_CLI_DUP_FILTER}
            )
            WHERE rn = 1
            """,
            item_ids,
        ).fetchall()

    from lens.domains.projects._agent_identity import resolve_agent_display_names_batch

    counts = {str(row[0]): int(row[1]) for row in count_rows}
    resolved_authors = resolve_agent_display_names_batch(conn, (str(row[4]) for row in latest_rows))
    latest_by_id: dict[str, ActionItemLatestUpdate] = {}
    for row in latest_rows:
        raw_author = str(row[4])
        latest_by_id[str(row[0])] = ActionItemLatestUpdate(
            id=str(row[1]),
            kind=str(row[2]),
            body=str(row[3]),
            author=resolved_authors.get(raw_author, raw_author),
            auto=bool(row[5]),
            createdAt=int(round(float(row[6]) * 1000)),
        )
    keys = set(counts) | set(latest_by_id)
    return {item_id: (latest_by_id.get(item_id), counts.get(item_id, 0)) for item_id in keys}


def batch_latest_assigned_at(
    conn: sqlite3.Connection,
    item_ids: list[str] | None = None,
) -> dict[str, int]:
    """Return latest non-unassign ``assignee_change`` timestamp (epoch ms) per item in one SQL query."""
    if item_ids is not None and not item_ids:
        return {}
    if item_ids is None:
        rows = conn.execute(
            """
            SELECT item_id, MAX(created_at)
            FROM action_item_updates
            WHERE kind = 'assignee_change' AND lower(trim(body)) != 'unassigned'
            GROUP BY item_id
            """
        ).fetchall()
    else:
        placeholders = ",".join("?" for _ in item_ids)
        rows = conn.execute(
            f"""
            SELECT item_id, MAX(created_at)
            FROM action_item_updates
            WHERE item_id IN ({placeholders})
              AND kind = 'assignee_change'
              AND lower(trim(body)) != 'unassigned'
            GROUP BY item_id
            """,
            item_ids,
        ).fetchall()
    return {str(row[0]): int(round(float(row[1]) * 1000)) for row in rows if row[1] is not None}


def resolve_assigned_at(
    item: Any,
    latest_assignee_change_ms: int | None,
) -> int | None:
    """Derive ``assignedAt`` (epoch ms) for an ActionItem or item dict.

    Returns ``None`` when the ticket is currently unassigned. When assigned,
    returns the latest non-unassign ``assignee_change`` timestamp if present,
    falling back to ``createdAt`` for tickets created already assigned.
    """
    assignee_obj = item.assignee if hasattr(item, "assignee") else item.get("assignee")
    assignee_id = ""
    if assignee_obj is not None:
        raw_id = (
            assignee_obj.id
            if hasattr(assignee_obj, "id")
            else (assignee_obj.get("id") if isinstance(assignee_obj, dict) else "")
        )
        assignee_id = str(raw_id or "").strip()
    owner = str((item.owner if hasattr(item, "owner") else item.get("owner")) or "").strip()
    is_assigned = bool(assignee_id) or (bool(owner) and owner.lower() != "unassigned")
    if not is_assigned:
        return None
    if latest_assignee_change_ms is not None:
        return latest_assignee_change_ms
    created_at = item.createdAt if hasattr(item, "createdAt") else item.get("createdAt")
    return created_at if isinstance(created_at, int) and not isinstance(created_at, bool) else None


def _stage_update_added(conn: sqlite3.Connection, item_id: str, created: ActionItemUpdate) -> None:
    """Queue the new entry's change in the caller's write transaction; the
    entry and its ticket (whose latest update changed) carry the seq."""
    seq = board_lane.stage(conn, "update", created.id,
                           {"id": item_id, "updated": True, "updateAdded": True, "updateId": created.id})
    if seq is not None:
        conn.execute("UPDATE action_items SET last_seq = ? WHERE id = ?", (seq, item_id))


def list_updates_for_item(
    conn: sqlite3.Connection,
    item_id: str,
    *,
    limit: int | None = None,
    without: Sequence[str] = (),
) -> list[ActionItemUpdate]:
    effective_limit = MAX_LIST_UPDATES if limit is None else max(1, min(int(limit), MAX_LIST_UPDATES))
    rows = conn.execute(
        f"""
        SELECT id, item_id, kind, body, findings_json, author, source, auto, created_at, bus_message_id
        FROM action_item_updates
        WHERE item_id = ? AND {_LEGACY_CLI_DUP_FILTER} {"AND NOT (auto = 0 AND body GLOB ?) " * len(without)}
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
        """,
        (item_id, *without, effective_limit),
    ).fetchall()
    from lens.domains.projects._agent_identity import resolve_agent_display_names_batch

    item_proj_row = conn.execute(
        "SELECT COALESCE(project_id, '') FROM action_items WHERE id = ?",
        (item_id,),
    ).fetchone()
    item_proj_id = str(item_proj_row[0] or "") if item_proj_row else ""
    resolved_authors = resolve_agent_display_names_batch(
        conn, (str(row[5]) for row in rows), project_id=item_proj_id or None
    )
    updates: list[ActionItemUpdate] = []
    for row in rows:
        upd = _row_to_update(row)
        display = resolved_authors.get(upd.author)
        updates.append(upd.model_copy(update={"author": display}) if display else upd)
    return updates


def notes_matching(conn: sqlite3.Connection, forms: Sequence[str], item_id: str | None = None) -> list[ActionItemNote]:
    """Notes of these forms (``*`` is any text), oldest first: what a plugin that
    shows them itself reads. Of one ticket, or of all."""
    where = " OR ".join("body GLOB ?" for _ in forms)
    rows = conn.execute(
        f"SELECT id, item_id, author, body, created_at FROM action_item_updates "
        f"WHERE kind = 'note' AND auto = 0 AND ({where}) {'AND item_id = ? ' if item_id else ''}"
        "ORDER BY created_at, rowid",
        (*forms, *([item_id] if item_id else ())),
    ).fetchall()
    return [ActionItemNote(id=str(row[0]), itemId=str(row[1]), author=str(row[2]), body=str(row[3]),
                           createdAt=int(round(float(row[4]) * 1000))) for row in rows]


async def action_item_updates_list_impl(
    body: ActionItemUpdatesListArgs,
    app_handle: "AppHandle",
) -> ActionItemUpdatesListResult:
    item_id = str(body.item_id or "").strip()
    if not item_id:
        raise RuntimeError("item_id cannot be empty")
    conn = _connect_ui_cache_db()
    try:
        updates = list_updates_for_item(conn, item_id, without=body.without)
        state = None
        if body.include_done_check:
            from lens.domains.projects.done_check import history
            state = history(conn, item_id)
    finally:
        conn.close()
    return ActionItemUpdatesListResult(updates=updates, doneCheck=state)


async def action_item_update_add_impl(
    body: ActionItemUpdateAddArgs,
    app_handle: "AppHandle",
) -> ActionItemUpdate:
    from lens.domains.projects._agent_identity import (
        fetch_live_nexus_agents,
        is_durable_agent_id,
        resolve_agent_display_name,
    )

    from lens.domains.projects.ticket_caller import caller as ticket_caller_var

    item_id = str(body.item_id or "").strip()
    if not item_id:
        raise RuntimeError("item_id cannot be empty")
    peer = ticket_caller_var.get()
    verified_peer_id = peer[0] if isinstance(peer, tuple) and peer[1] == "agent" and peer[0] else ""
    raw_author = verified_peer_id or (body.author or "").strip() or "user"
    author_id = raw_author
    author = raw_author
    source = (body.source or "ui").strip()
    live_snapshot = await fetch_live_nexus_agents(app_handle) if is_durable_agent_id(author) else None
    note_event: dict[str, Any] | None = None
    conn = _connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute(
                "SELECT COALESCE(project_id, ''), COALESCE(assignee_json, '{}'), COALESCE(title, '') FROM action_items WHERE id = ?",
                (item_id,),
            ).fetchone()
            item_project_id = str(row[0] or "") if row is not None else ""
            owner_id = ""
            item_title = ""
            if row is not None:
                try:
                    assignee_obj = json.loads(row[1]) if row[1] else {}
                    if isinstance(assignee_obj, dict):
                        owner_id = str(assignee_obj.get("id") or "").strip()
                except (TypeError, ValueError):
                    owner_id = ""
                item_title = str(row[2] or "").strip()
            if body.expected_project_id is not None:
                from lens.domains.projects.action_items import ActionItemProjectMismatchError

                if row is None:
                    raise RuntimeError(f"action item not found: {item_id}")
                if item_project_id != body.expected_project_id:
                    raise ActionItemProjectMismatchError(item_id)
            if is_durable_agent_id(author):
                author = resolve_agent_display_name(
                    conn,
                    author,
                    project_id=item_project_id or None,
                    snapshot=live_snapshot,
                )
            created = insert_update(
                conn,
                item_id=item_id,
                kind=body.kind,
                body=body.body,
                author=author,
                source=source,
                auto=False,
                findings=body.findings,
                bus_message_id=body.bus_message_id,
            )
            if created is not None:
                _stage_update_added(conn, item_id, created)
                if body.kind == "note":
                    from lens.domains.board import store as board_store

                    board_store.ensure_board_schema(conn)
                    if not owner_id:
                        bi_row = conn.execute(
                            "SELECT owner FROM board_items WHERE id = ? LIMIT 1",
                            (item_id,),
                        ).fetchone()
                        if bi_row and bi_row[0]:
                            owner_id = str(bi_row[0]).strip()
                    note_event = board_store._stage_board_event(
                        conn,
                        event_type="item.note",
                        item_id=item_id,
                        actor=author_id,
                        payload={
                            "itemId": item_id,
                            "projectId": item_project_id or None,
                            "title": item_title,
                            "actor": author,
                            "actorId": author_id,
                            "body": created.body,
                            "auto": False,
                            "after": {"owner": owner_id},
                            "mentions": board_store.extract_mentions(created.body),
                        },
                    )
            conn.commit()
        except ValueError as exc:
            conn.rollback()
            board_lane.discard()
            raise RuntimeError(str(exc)) from exc
        except BaseException:
            conn.rollback()
            board_lane.discard()
            raise
    finally:
        conn.close()
    board_lane.committed()
    if created is None:
        raise RuntimeError("duplicate bus_message_id")
    if note_event is not None:
        from lens.domains.board import hooks as board_hooks
        from lens.stores.blocking import run_blocking

        try:
            await run_blocking(board_hooks.process_event, note_event)
        except Exception:  # noqa: BLE001 - notification staging must never lose a committed note
            pass
    return created


# ---------------------------------------------------------------------------
# Nexus bus envelope parser & ingestion
# ---------------------------------------------------------------------------

def _invalid_constant(value: str) -> None:
    raise ValueError(f"invalid JSON constant: {value}")


def parse_ticket_update_envelope(body: str) -> dict[str, Any] | None:
    """Parse a structured ``ticket-update`` bus envelope, or return ``None`` (fail closed).

    Canonical shape::

        {
            "type": "ticket-update",
            "source": "action-board",
            "v": 1,
            "ticket": "",
            "kind": "sent_to_review",
            "body": "Round 2 sent to maintainer",
            "findings": ["..."]  # optional, only for kind == "held"
        }

    Any ``author``/``who`` inside the JSON body is ignored; callers must stamp
    the proved bus sender identity.
    """
    if not isinstance(body, str) or len(body.encode("utf-8", errors="ignore")) > MAX_ENVELOPE_BYTES:
        return None
    stripped = body.strip()
    if not stripped.startswith("{") or not stripped.endswith("}"):
        return None
    try:
        value = json.loads(stripped, parse_constant=_invalid_constant)
    except (ValueError, RecursionError):
        return None
    if not isinstance(value, dict):
        return None
    if value.get("type") != "ticket-update" or value.get("source") != "action-board":
        return None
    if type(value.get("v")) is not int or value.get("v") != 1:
        return None
    ticket = value.get("ticket")
    if not isinstance(ticket, str) or not _TICKET_REF_RE.fullmatch(ticket):
        return None
    try:
        kind = validate_manual_kind(value.get("kind"))
        cleaned_body = _clean_single_line(value.get("body"), field="body", max_chars=MAX_BODY_CHARS)
        findings = validate_findings(kind, value.get("findings"))
    except ValueError:
        return None
    return {
        "ticket": ticket,
        "ref_number": int(ticket[2:]),
        "kind": kind,
        "body": cleaned_body,
        "findings": findings,
    }


async def file_ticket_update(
    *,
    provider_id: str,
    integration_id: str,
    kind: str,
    source: str,
    sender_id: str,
    message_id: str,
    body: str,
    app_handle: Any,
    channel: str | None = None,
) -> bool:
    """Ingest a ``ticket-update`` bus message with proved sender identity and idempotent dedup.

    Only messages from the dedicated quiet ``ticket-updates`` channel are accepted;
    DMs (``channel=None``) and all other channels fail closed. Also fails closed
    (returns ``False``, logs, never raises) on malformed payloads, missing proved
    identity, unknown ticket, unauthorized sender, or duplicate ``bus_message_id``.
    """
    if channel != TICKET_UPDATES_CHANNEL:
        logger.debug("Ignoring ticket-update bus message outside %s channel (channel=%r)", TICKET_UPDATES_CHANNEL, channel)
        return False
    envelope = parse_ticket_update_envelope(body)
    if envelope is None:
        return False
    if not all((provider_id, integration_id, kind, source)):
        return False
    try:
        proved_author = _clean_single_line(sender_id, field="sender_id", max_chars=MAX_AUTHOR_CHARS)
        bus_msg_id = _clean_single_line(message_id, field="message_id", max_chars=MAX_BUS_MESSAGE_ID_CHARS)
    except ValueError:
        logger.warning("Ignoring ticket-update bus message with invalid sender_id or message_id")
        return False

    conn = _connect_ui_cache_db()
    created: ActionItemUpdate | None = None
    item_id: str | None = None
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute(
                "SELECT id, project_id FROM action_items WHERE ref_number = ?",
                (envelope["ref_number"],),
            ).fetchone()
            if row is None:
                conn.rollback()
                logger.warning("Ignoring ticket-update for unknown ticket %s", envelope["ticket"])
                return False
            item_id = str(row[0])
            project_id = str(row[1] or "").strip()
            if not project_id:
                conn.rollback()
                logger.warning(
                    "Ignoring ticket-update for %s without a project link scope",
                    envelope["ticket"],
                )
                return False
            link = conn.execute(
                """
                SELECT 1 FROM project_runtime_links
                WHERE project_id = ?
                  AND kind = ?
                  AND source = ?
                  AND target_id = ?
                  AND ((provider_id IS NULL AND integration_id IS NULL)
                       OR (provider_id = ? AND integration_id = ?))
                LIMIT 1
                """,
                (project_id, kind, source, proved_author, provider_id, integration_id),
            ).fetchone()
            if link is None:
                conn.rollback()
                logger.warning(
                    "Ignoring ticket-update for %s from unauthorized sender %s (project=%s)",
                    envelope["ticket"],
                    proved_author,
                    project_id,
                )
                return False
            created = insert_update(
                conn,
                item_id=item_id,
                kind=envelope["kind"],
                body=envelope["body"],
                author=proved_author,
                source="bus",
                auto=False,
                findings=envelope["findings"] or None,
                bus_message_id=bus_msg_id,
            )
            if created is not None:
                _stage_update_added(conn, item_id, created)
            conn.commit()
        except ValueError as exc:
            conn.rollback()
            board_lane.discard()
            logger.warning("Ignoring ticket-update for %s: %s", envelope["ticket"], exc)
            return False
        except Exception:
            conn.rollback()
            board_lane.discard()
            logger.exception("Failed to ingest ticket-update for %s", envelope["ticket"])
            return False
        except BaseException:
            conn.rollback()
            board_lane.discard()
            raise
    finally:
        conn.close()
    board_lane.committed()

    if created is None or item_id is None:
        return False
    return True
