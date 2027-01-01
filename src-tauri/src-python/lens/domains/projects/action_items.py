"""Action item persistence commands for the projects domain.

Portable — only SQLite + schemas. No runtime/session_manager coupling.

Action items are non-rebuildable product data in the Lens store. An item may
carry an optional ``trackId`` (``item_json``) mirrored in the ``track_id``
column. The task/track/project invariant is checked inside each write
transaction (the store does not enforce foreign keys):

- a track set on an item belongs to the item's project (an item with no
  project cannot have a track);
- moving an item to another project clears its track unless the same write
  names a track of the new project; echoing the old track does not count;
- an unknown (or deleted) track id is refused.
"""
from __future__ import annotations

import json
import logging
import sqlite3
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, TYPE_CHECKING

from lens.domains.projects import board_lane
from lens.domains.projects._agent_identity import is_durable_agent_id as _is_durable_agent_id
from lens.domains.projects.action_board_rules import ID_MAX, has_control_character, single_line_text
from lens.domains.comments import lifecycle
from lens.domains.projects.action_column_rules import ColumnsCache, completion_after, item_scope
from lens.stores.ref_counters import allocate_ref_number
from lens.schemas import (
    ActionItem,
    ActionItemCreateArgs,
    ActionItemDeleteArgs,
    ActionItemLabelArgs,
    ActionItemsGroupIntoStoryArgs,
    ActionItemsGroupIntoStoryResult,
    ActionItemUpdateArgs,
    ActionItemsListResult,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


class ActionItemProjectMismatchError(RuntimeError):
    """An update whose expected project is not the item's project now.

    Raised inside the write transaction, before any mutation or event: the
    item is not written. The message names neither project.
    """

    code = "action_item_project_mismatch"

    def __init__(self, action_id: str) -> None:
        super().__init__(
            f"{self.code}: action item {action_id} is not in the expected project; nothing was written"
        )

_ACTION_PRIORITIES = {"urgent", "high", "medium", "low", "none"}
# One record for every kind of work (ruling 2).
ITEM_KINDS = ("epic", "story", "ticket")
GROUP_TITLE_MAX = 300
GROUP_ITEMS_MAX = 200
_ASSIGNEE_TYPES = {"user", "profile", "squad"}
_ORIGIN_TYPES = {"user", "agent", "plan", "comment", "autopilot"}
_PRIMITIVE_METADATA_TYPES = (str, int, float, bool, type(None))


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

@contextmanager
def _write_transaction() -> Iterator[sqlite3.Connection]:
    """One committed write under the store's write lock (``BEGIN IMMEDIATE``).

    Every Action Board invariant that spans rows (task <-> track <-> project)
    is checked inside this transaction, so a concurrent writer cannot slip in
    between the check and the write. Any error rolls everything back.
    """
    from lens.domains.projects import board_lane

    conn = _connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        yield conn
        conn.commit()
    except BaseException:
        conn.rollback()
        board_lane.discard()
        raise
    finally:
        conn.close()
    # B3: changes staged on lens.action-board/items committed with the data.
    board_lane.committed()


@contextmanager
def _read_connection() -> Iterator[sqlite3.Connection]:
    conn = _connect_ui_cache_db()
    try:
        yield conn
    finally:
        conn.close()


def _json_text(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), sort_keys=True)


def _is_person_assignee_id(raw_id: str) -> bool:
    clean = str(raw_id or "").strip()
    if not clean:
        return False
    low = clean.lower()
    if low in ("you", "me", "operator"):
        return True
    return len(clean) > 2 and clean.startswith("p_") and not any(ch.isspace() for ch in clean)


def _resolve_assignee_in_tx(
    conn: sqlite3.Connection,
    raw_id: str,
    *,
    project_id: str | None,
    snapshot: Any,
) -> tuple[str, str | None]:
    """Resolve an assignee id/name to ``(resolved_id, forced_type_or_None)``.

    Explicit person ids (``you``/``me``/``operator``/``p_*``) stay ``type='user'``.
    Agent ids and unique agent names resolve via ``resolve_stored_agent_id`` (``type='profile'``).
    Unmatched plain names resolve to a unique project person in ``project_people`` (``type='user'``).
    """
    from lens.domains.projects._agent_identity import is_durable_agent_id, resolve_stored_agent_id

    clean = str(raw_id or "").strip()
    if not clean:
        return "", None
    if _is_person_assignee_id(clean):
        if clean.lower() in ("you", "me", "operator"):
            return clean, "user"
        if not project_id:
            raise ValueError(f"Unknown project person: {clean}")
        try:
            row = conn.execute(
                "SELECT person_id FROM project_people WHERE project_id = ? AND person_id = ? LIMIT 1",
                (project_id, clean),
            ).fetchone()
        except sqlite3.OperationalError:
            row = None
        if row is None or not row[0]:
            raise ValueError(f"Person {clean} does not belong to project {project_id}")
        return str(row[0]), "user"
    resolved_id = resolve_stored_agent_id(
        conn,
        clean,
        project_id=project_id,
        snapshot=snapshot,
    )
    if is_durable_agent_id(resolved_id):
        return resolved_id, "profile"
    if project_id:
        try:
            rows = conn.execute(
                "SELECT person_id FROM project_people WHERE project_id = ? AND LOWER(TRIM(name)) = LOWER(?)",
                (project_id, clean),
            ).fetchall()
            if len(rows) == 1 and rows[0][0]:
                return str(rows[0][0]), "user"
        except sqlite3.OperationalError:
            pass
    return resolved_id, None


def _flat_primitive_metadata(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    out: dict[str, Any] = {}
    for key, item in value.items():
        if not isinstance(item, _PRIMITIVE_METADATA_TYPES):
            raise RuntimeError("action item metadata values must be primitive")
        out[str(key)] = item
    return out


def _stored_status(value: Any) -> str:
    """The status exactly as stored: never trimmed, clipped or coerced.

    The scope's columns decide how it reads (``served_item``); only NEW values
    are bounded, by being one of the scope's column ids.
    """
    return value if isinstance(value, str) else str(value or "")



def _normalize_action_item_dict(raw: dict[str, Any]) -> dict[str, Any]:
    now = int(time.time() * 1000)
    item = dict(raw or {})
    item["id"] = str(item.get("id") or uuid.uuid4().hex)
    item["title"] = str(item.get("title") or "Untitled action")
    item["description"] = str(item.get("description") or "")
    item["status"] = _stored_status(item.get("status"))
    # Output only (the served projection); never stored.
    item.pop("statusRaw", None)
    for derived_key in ("blocked", "blockedByCount", "blockedByRefs", "documentCount", "linkCount"):
        item.pop(derived_key, None)
    item.pop("latestUpdate", None)
    item.pop("updateCount", None)
    item.pop("assignedAt", None)
    priority = str(item.get("priority") or "").strip()
    item["priority"] = priority if priority in _ACTION_PRIORITIES else "medium"
    assignee = item.get("assignee")
    if isinstance(assignee, str):
        assignee = {"type": "user", "id": assignee}
    if not isinstance(assignee, dict):
        assignee = {}
    assignee_id = str(assignee.get("id") or "")
    raw_assignee_type = str(assignee.get("type") or "user").strip().lower()
    if raw_assignee_type == "agent":
        raw_assignee_type = "profile"
    if assignee_id and _is_durable_agent_id(assignee_id) and raw_assignee_type in ("", "user", "profile"):
        raw_assignee_type = "profile"
    item["assignee"] = {
        "type": raw_assignee_type if raw_assignee_type in _ASSIGNEE_TYPES else "user",
        "id": assignee_id,
    }
    item["acceptance_criteria"] = str(item.get("acceptance_criteria") or "")
    origin = item.get("origin")
    if not isinstance(origin, dict):
        origin = {}
    origin_type = str(origin.get("type") or "user")
    item["origin"] = {
        "type": origin_type if origin_type in _ORIGIN_TYPES else "user",
        "id": str(origin.get("id") or ""),
    }
    parent_id = item.get("parent_id")
    item["parent_id"] = str(parent_id) if parent_id else None
    # Rows from before the field are tickets; nothing in Ideas.
    kind = item.get("kind")
    item["kind"] = kind if kind in ITEM_KINDS else "ticket"
    item["idea"] = item.get("idea") is True
    item["egregoreProjectId"] = str(item.get("egregoreProjectId") or item.get("project_id") or "")
    track_id = item.get("trackId")
    item["trackId"] = (track_id.strip() or None) if isinstance(track_id, str) else None
    item["repo"] = str(item.get("repo") or "")
    raw_metadata = item.get("metadata")
    if isinstance(raw_metadata, dict) and "jira" in raw_metadata:
        # Output-only Jira sync projection; never stored in action_items.metadata.
        raw_metadata = {k: v for k, v in raw_metadata.items() if k != "jira"}
    item["metadata"] = _flat_primitive_metadata(raw_metadata)
    item["owner"] = str(item.get("owner") or "unassigned")
    item["executionMode"] = str(item.get("executionMode") or "manual")
    item["source"] = str(item.get("source") or "lens")
    item["project"] = str(item.get("project") or "")
    item["labels"] = [str(v) for v in item.get("labels") or [] if str(v).strip()]
    item["linkedSessionIds"] = [
        str(v) for v in item.get("linkedSessionIds") or [] if str(v).strip()
    ]
    for field in (
        "dueDate", "scheduledStart", "scheduledEnd", "repoUrl", "branch",
        "linkedFile", "linkedPullRequest", "linkedIssue", "linearKey",
        "linearUrl", "externalId", "runId", "sessionId",
        "lastAgentStatus", "lastAgentError",
    ):
        item[field] = str(item.get(field) or "")
    estimate = item.get("estimateMinutes")
    item["estimateMinutes"] = estimate if isinstance(estimate, int) else None
    item["lastAgentEventAt"] = (
        item.get("lastAgentEventAt")
        if isinstance(item.get("lastAgentEventAt"), int)
        else None
    )
    item["createdAt"] = item.get("createdAt") if isinstance(item.get("createdAt"), int) else now
    item["updatedAt"] = item.get("updatedAt") if isinstance(item.get("updatedAt"), int) else now
    item["completedAt"] = item.get("completedAt") if isinstance(item.get("completedAt"), int) else None
    # When the item last changed column ("time in status"). Owned by the
    # store: stamped on create and on every write that changes the column
    # (``_status_after_update``, the column rewrites). A row stored before
    # the field existed reads it from its best stored time: when it was done
    # (exact for a finished ticket), else its last write (the latest moment
    # its column could have changed, so its time in status is never
    # overstated). The next write stores that value.
    changed = item.get("statusChangedAt")
    if not isinstance(changed, int) or isinstance(changed, bool):
        changed = item["completedAt"] if item["completedAt"] is not None else item["updatedAt"]
    item["statusChangedAt"] = changed
    # The display alias lives only in the ref_number column, never in item_json.
    item.pop("ref", None)
    # Output-only monotonic lane sequence number from SQLite last_seq columns.
    item.pop("boardSeq", None)
    # (D-112a): non-destructive archive metadata; canonicalItemRef is output-only.
    item.pop("canonicalItemRef", None)
    archived_at = item.get("archivedAt")
    item["archivedAt"] = (
        archived_at
        if isinstance(archived_at, int) and not isinstance(archived_at, bool)
        else None
    )
    item["archivedBy"] = str(item.get("archivedBy") or "")
    item["archiveReason"] = str(item.get("archiveReason") or "")
    canon_id = item.get("canonicalItemId")
    item["canonicalItemId"] = (canon_id.strip() or None) if isinstance(canon_id, str) else None
    return item


def _requested_track_id(value: Any) -> str | None:
    """A ``trackId`` from a caller: ``None``/empty means no track."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise RuntimeError("invalid trackId")
    track_id = value.strip()
    if not track_id:
        return None
    if len(track_id) > ID_MAX or has_control_character(track_id):
        raise RuntimeError("invalid trackId")
    return track_id


def _require_track_of_project(conn: Any, track_id: str, project_id: str) -> None:
    if not project_id:
        raise RuntimeError("an action item needs a project to have a track")
    row = conn.execute(
        "SELECT project_id FROM action_tracks WHERE id = ?",
        (track_id,),
    ).fetchone()
    if row is None:
        raise RuntimeError(f"action track not found: {track_id}")
    if str(row[0]) != project_id:
        raise RuntimeError(f"action track {track_id} belongs to another project")


def _resolve_update_track(
    conn: Any,
    previous: dict[str, Any],
    patch: dict[str, Any],
    project_id: str,
) -> str | None:
    """The item's track after an update, per the module invariant.

    A ``trackId`` equal to the stored one is an echo (the board sends whole
    items as patches), not a request, so it never pins a moved item to the
    old project's track.
    """
    old_track = previous.get("trackId")
    supplied = "trackId" in patch
    requested = _requested_track_id(patch.get("trackId")) if supplied else old_track
    is_request = supplied and requested != old_track
    if is_request and requested is not None:
        _require_track_of_project(conn, requested, project_id)
        return requested
    if project_id != previous.get("egregoreProjectId", ""):
        return None
    return requested


def _requested_parent_id(value: Any) -> str | None:
    """A ``parent_id`` from a caller: ``None``/empty means no parent (standalone)."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise RuntimeError("invalid parent_id")
    parent_id = value.strip()
    if not parent_id:
        return None
    if len(parent_id) > ID_MAX or has_control_character(parent_id):
        raise RuntimeError("invalid parent_id")
    return parent_id


def _subtask_count(conn: Any, item_id: str) -> int:
    (count,) = conn.execute("SELECT COUNT(*) FROM action_items WHERE parent_id = ?", (item_id,)).fetchone()
    return int(count)


def _require_story(conn: Any, item: dict[str, Any], parent_id: str) -> None:
    """Keep parent and child in one project, one work shape and one level."""
    item_id = item["id"]
    project_id = str(item.get("egregoreProjectId") or "")
    if parent_id == item_id:
        raise RuntimeError("a ticket cannot be its own subtask")
    row = conn.execute("SELECT project_id, parent_id, item_json FROM action_items WHERE id = ?", (parent_id,)).fetchone()
    if row is None:
        raise RuntimeError(f"parent ticket not found: {parent_id}")
    if str(row[0] or "") != project_id:
        raise RuntimeError("a subtask belongs to a story of the same project")
    if row[1]:
        raise RuntimeError("subtasks have one level: that ticket is itself a subtask")
    from lens.domains.projects.ticket_rules import require_shape
    parent = _stored_payload((row[2],))
    require_shape(parent, ticket=(item.get("metadata") or {}).get("workShape") != "general")
    if parent.get("idea") is True:
        raise RuntimeError("that ticket is in Ideas: promote it before adding subtasks")
    if _subtask_count(conn, item_id):
        raise RuntimeError("a story that has subtasks cannot become a subtask")


def _parent_after_update(
    conn: Any,
    previous: dict[str, Any],
    patch: dict[str, Any],
    item: dict[str, Any],
) -> dict[str, Any]:
    """Set the item's parent after an update; returns the event additions.

    A ``parent_id`` equal to the stored one is an echo and is never
    re-validated (a stored edge is never rewritten by an unrelated edit). A
    story with subtasks cannot move to another project; a subtask that moves
    is detached unless the same write names a valid parent there.
    """
    old_parent = previous.get("parent_id") or None
    old_project = str(previous.get("egregoreProjectId") or "")
    new_project = str(item.get("egregoreProjectId") or "")
    supplied = "parent_id" in patch
    # The raw stored value echoed back is an echo, before any interpretation
    # (a legacy id with surrounding spaces is never rewritten by an unrelated edit).
    raw_echo = supplied and patch.get("parent_id") == previous.get("parent_id")
    requested = _requested_parent_id(patch.get("parent_id")) if supplied and not raw_echo else old_parent
    is_request = supplied and requested != old_parent
    moved = new_project != old_project
    if moved and _subtask_count(conn, item["id"]):
        raise RuntimeError("a story with subtasks stays in its project: move or detach its subtasks first")
    if is_request and requested is not None:
        _require_story(conn, item, requested)
        parent = requested
    elif is_request:
        parent = None
    elif moved and old_parent is not None:
        parent = None
    else:
        parent = old_parent
    item["parent_id"] = parent
    if parent == old_parent:
        return {}
    change: dict[str, Any] = {"parentId": parent, "previousParentId": old_parent}
    if moved and not is_request:
        change["detached"] = True
    return {"parentChanged": change}


def _require_kind(value: Any) -> str:
    if value not in ITEM_KINDS:
        raise RuntimeError(f"invalid kind {value!r}; choose one of: {', '.join(ITEM_KINDS)}")
    return str(value)


def _ideas_after_update(conn: Any, previous: dict[str, Any], patch: dict[str, Any]) -> None:
    """Moving a record into Ideas (ruling 3): a story with subtasks is refused
    (detach or move them first); a subtask leaves its story in the same write
    unless the write names another parent, which is refused below (an echo of
    the stored parent, as the board sends whole items, is not a request)."""
    if patch.get("idea") is not True or previous.get("idea") is True:
        return
    if _subtask_count(conn, previous["id"]):
        raise RuntimeError("a story with subtasks cannot move to Ideas: detach or move its subtasks first")
    if "parent_id" not in patch or patch.get("parent_id") == previous.get("parent_id"):
        patch["parent_id"] = None


def _clear_track_from_items(conn: Any, track_id: str, now_ms: int) -> int:
    """Make every item of a track track-less, in the caller's transaction."""
    rows = conn.execute(
        "SELECT item_json, id FROM action_items WHERE track_id = ? ORDER BY id",
        (track_id,),
    ).fetchall()
    for row in rows:
        # Only the track and its mirror change; every other stored byte is kept.
        _patch_stored_item(conn, str(row[1]), _stored_payload(row), {"trackId": None, "updatedAt": now_ms})
    return len(rows)


def _track_change_payload(previous_track: str | None, track: str | None) -> dict[str, Any]:
    if previous_track == track:
        return {}
    return {"trackChanged": True, "trackId": track, "previousTrackId": previous_track}


def _action_item_json(item: ActionItem) -> dict[str, Any]:
    dumped = item.model_dump()
    for ephemeral in ("reviewerId", "plannedReviewerId", "plannedReviewerSource"):
        dumped.pop(ephemeral, None)
    return _normalize_action_item_dict(dumped)


def _is_definitively_unreachable(candidate: str, live_snapshot: Any) -> bool:
    """True only when Nexus returned an authoritative live roster and ``candidate`` is absent
    from it or explicitly marked deleted/purged/removed/unreachable."""
    # A connected status can still be followed by a failed members read.
    if live_snapshot is None or live_snapshot.members_read_failed:
        return False
    agents = live_snapshot.agents
    if not live_snapshot.gateway_url and not agents:
        return False
    from lens.domains.projects._agent_identity import match_live_agent

    matched = match_live_agent(candidate, live_snapshot)
    if matched is None:
        return True
    return matched.presence in ("deleted", "purged", "removed", "unreachable")


def _apply_ticket_reviewer(
    conn: Any, item: dict[str, Any], served: ActionItem, asked: str | None, *,
    in_review: bool, entering: bool, actor: str, live_snapshot: Any,
) -> tuple[ActionItem, bool]:
    """A ticket plan persists. An explicit choice during review applies only to that round."""
    from lens.domains.board import hooks, store
    from lens.domains.projects._agent_identity import resolve_stored_agent_id

    item_id = item["id"]
    project = item["egregoreProjectId"] or None
    owner = str((item.get("assignee") or {}).get("id") or "").strip()
    changed = False
    candidate = asked
    if item.get("kind") != "ticket" or item.get("idea"):
        return served, False
    if asked is None and entering:
        candidate = store.resolve_planned_reviewer_conn(
            conn, item_id, project_id=project, owner_id=owner,
        )["reviewerId"]
    if candidate is not None:
        if store.is_person(candidate):
            candidate = "you"
        elif candidate:
            candidate = resolve_stored_agent_id(conn, candidate, project_id=project, snapshot=live_snapshot)
        same = store.same_actor_conn(conn, project, candidate, owner)
        if same and asked is not None:
            raise RuntimeError("The agent that did the work cannot be asked to review it.")
        if not in_review:
            changed = store.set_planned_reviewer_conn(conn, item_id=item_id, reviewer_id=candidate, actor=actor)
        else:
            if same or (candidate and not store.is_person(candidate) and _is_definitively_unreachable(candidate, live_snapshot)):
                hooks.record_reviewer_problem_conn(
                    conn, item_id=item_id, reviewer_id=candidate,
                    problem="same_as_builder" if same else "unreachable",
                    project_id=project, item_ref=served.ref, title=item["title"], now_ms=item["updatedAt"],
                )
                candidate = ""
            store.ask_reviewer_conn(conn, item_id=item_id, reviewer_id=candidate, actor=actor, status=item["status"])

    planned_id, source = store.project_planned_reviewer_conn(conn, item_id, project_id=project, owner_id=owner)
    return served.model_copy(update={
        "activeReview": store.project_active_review_conn(conn, item_id),
        "plannedReviewerId": planned_id,
        "plannedReviewerSource": source,
    }), changed


def task_ref(ref_number: Any) -> str | None:
    return None if ref_number is None else f"T-{int(ref_number)}"


def _action_item_model(item: dict[str, Any], ref_number: Any) -> ActionItem:
    return ActionItem(**item, ref=task_ref(ref_number))


def _action_item_from_row(row: Any) -> ActionItem:
    """``row`` is ``(item_json, ref_number)``. The status is the STORED one."""
    try:
        payload = json.loads(str(row[0] or "{}"))
    except Exception:
        payload = {}
    return _action_item_model(_normalize_action_item_dict(payload), row[1])


def _stored_payload(row: Any) -> dict[str, Any]:
    """``item_json`` exactly as stored (every key, also ones this version does not know)."""
    try:
        payload = json.loads(str(row[0] or "{}"))
    except Exception:
        payload = {}
    return payload if isinstance(payload, dict) else {}


def _stored_item(row: Any) -> dict[str, Any]:
    """The stored item, normalised for a merge, keeping keys this version does not know."""
    return _normalize_action_item_dict(_stored_payload(row))


def _patch_stored_item(conn: Any, row_id: str, payload: dict[str, Any], fields: dict[str, Any]) -> None:
    """Write only `fields` into a stored item and their SQL mirrors; every other byte of
    the item is kept (a bulk write owns its fields, nothing else)."""
    if not isinstance(payload.get("statusChangedAt"), int) and "statusChangedAt" not in fields:
        # A row from before the field: its time in status is fixed from the
        # times it has NOW, before this write moves its last-write time.
        fields = {**fields, "statusChangedAt": _normalize_action_item_dict(payload)["statusChangedAt"]}
    payload = {**payload, **fields}
    mirrors = {
        "status": "status", "completedAt": "completed_at", "updatedAt": "updated_at", "trackId": "track_id",
        "statusChangedAt": "status_changed_at",
        "archivedAt": "archived_at", "archivedBy": "archived_by",
        "archiveReason": "archive_reason", "canonicalItemId": "canonical_item_id",
    }
    sets = ["item_json = ?"]
    values: list[Any] = [_json_text(payload)]
    for key, column in mirrors.items():
        if key not in fields:
            continue
        value = fields[key]
        if key in ("completedAt", "updatedAt", "statusChangedAt", "archivedAt"):
            value = float(value) / 1000 if isinstance(value, int) else None
        sets.append(f"{column} = ?")
        values.append(value)
    conn.execute(f"UPDATE action_items SET {', '.join(sets)} WHERE id = ?", (*values, row_id))


@contextmanager
def _snapshot(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """One read transaction: every read inside sees the same committed state."""
    conn.execute("BEGIN")
    try:
        yield conn
    finally:
        conn.rollback()


def served_item(columns: ColumnsCache, item: ActionItem) -> ActionItem:
    """An item as served: its status read through its scope's columns.

    A stored value that is not a column of the scope (unknown, or a legacy
    alias) reads as its column or the fallback; the stored value is exposed
    as ``statusRaw`` and stays stored.
    """
    stored = item.status
    status = columns.get(item.egregoreProjectId or "").serve(stored)
    return item.model_copy(update={"status": status, "statusRaw": stored if stored != status else None})


def served_item_from_row(conn: Any, row: Any) -> ActionItem:
    return served_item(ColumnsCache(conn), _action_item_from_row(row))


def _upsert_action_item(conn: Any, item: dict[str, Any]) -> int | None:
    """Insert or update one item; returns its ``ref_number``.

    A new row takes the next task number in the caller's transaction. An
    existing row keeps its number: the update never touches the column.
    """
    existing = conn.execute(
        "SELECT ref_number FROM action_items WHERE id = ?",
        (item["id"],),
    ).fetchone()
    if existing is None:
        ref_number: int | None = allocate_ref_number(conn, "task")
    else:
        ref_number = None if existing[0] is None else int(existing[0])
    now_s = float(item["updatedAt"]) / 1000
    created_s = float(item["createdAt"]) / 1000
    completed = item.get("completedAt")
    archived_at = item.get("archivedAt")
    conn.execute(
        """
        INSERT INTO action_items (
            id, title, description, status, priority,
            assignee_json, acceptance_criteria, origin_json, parent_id,
            project_id, repo, metadata_json, item_json,
            created_at, updated_at, completed_at, track_id, ref_number,
            status_changed_at, archived_at, archived_by, archive_reason, canonical_item_id
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            description = excluded.description,
            status = excluded.status,
            priority = excluded.priority,
            assignee_json = excluded.assignee_json,
            acceptance_criteria = excluded.acceptance_criteria,
            origin_json = excluded.origin_json,
            parent_id = excluded.parent_id,
            project_id = excluded.project_id,
            repo = excluded.repo,
            metadata_json = excluded.metadata_json,
            item_json = excluded.item_json,
            updated_at = excluded.updated_at,
            completed_at = excluded.completed_at,
            track_id = excluded.track_id,
            status_changed_at = excluded.status_changed_at,
            archived_at = excluded.archived_at,
            archived_by = excluded.archived_by,
            archive_reason = excluded.archive_reason,
            canonical_item_id = excluded.canonical_item_id
        """,
        (
            item["id"],
            item["title"],
            item["description"],
            item["status"],
            item["priority"],
            _json_text(item["assignee"]),
            item["acceptance_criteria"],
            _json_text(item["origin"]),
            item["parent_id"],
            item["egregoreProjectId"] or None,
            item["repo"],
            _json_text(item["metadata"]),
            _json_text(item),
            created_s,
            now_s,
            float(completed) / 1000 if isinstance(completed, int) else None,
            item["trackId"],
            ref_number,
            float(item["statusChangedAt"]) / 1000,
            float(archived_at) / 1000 if isinstance(archived_at, int) else None,
            item.get("archivedBy") or None,
            item.get("archiveReason") or None,
            item.get("canonicalItemId"),
        ),
    )
    return ref_number


# ---------------------------------------------------------------------------
# Command implementations
# ---------------------------------------------------------------------------

def _action_items_list_sync(*, include_archived: bool = False) -> ActionItemsListResult:
    from lens.domains.projects.action_item_associations import attach_item_association_summaries
    from lens.domains.projects.action_item_updates import (
        batch_latest_assigned_at,
        batch_update_summaries,
        resolve_assigned_at,
    )
    from lens.domains.board.store import (
        batch_project_active_reviews_conn,
        batch_project_planned_reviewers_conn,
    )

    # Items, columns, and update summaries come from one snapshot: a concurrent
    # write between reads can never mix states.
    with _read_connection() as conn, _snapshot(conn):
        cols = {r[1] for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
        has_archived_col = "archived_at" in cols
        where = "" if (include_archived or not has_archived_col) else " WHERE archived_at IS NULL"
        rows = conn.execute(
            f"SELECT item_json, ref_number FROM action_items{where} ORDER BY updated_at DESC, created_at DESC"
        ).fetchall()
        ref_by_id: dict[str, str | None] = {}
        if include_archived:
            ref_by_id = {
                str(r[0]): task_ref(r[1])
                for r in conn.execute("SELECT id, ref_number FROM action_items").fetchall()
            }
        columns = ColumnsCache(conn)
        summaries = batch_update_summaries(conn)
        assigned_map = batch_latest_assigned_at(conn)
        active_reviews = batch_project_active_reviews_conn(conn)
        from lens.domains.projects.project_scope import (
            load_project_scope_maps,
            repair_named_project_ids_in_conn,
        )

        valid_project_ids, project_name_map = load_project_scope_maps(conn)
        needs_project_id_repair = False

        served_rows: list[ActionItem] = []
        planned_meta: dict[str, tuple[str | None, str | None]] = {}
        for row in rows:
            served = served_item(columns, _action_item_from_row(row))
            if not include_archived and served.archivedAt is not None:
                continue
            served_rows.append(served)
            raw_pid = str(served.egregoreProjectId or "").strip()
            eff_pid = raw_pid
            if raw_pid and raw_pid not in valid_project_ids:
                matched_proj = project_name_map.get(raw_pid.lower())
                if matched_proj is not None:
                    eff_pid = matched_proj[0]
            planned_meta[served.id] = (eff_pid or None, str(served.assignee.id or "").strip() or None)
        planned_reviewers = batch_project_planned_reviewers_conn(conn, planned_meta)

        items = []
        for served in served_rows:
            latest, count = summaries.get(served.id, (None, 0))
            active_review = active_reviews.get(served.id)
            planned_pair = planned_reviewers.get(served.id)
            updates: dict[str, Any] = {
                "latestUpdate": latest,
                "updateCount": count,
                "activeReview": active_review,
                "plannedReviewerId": planned_pair[0] if planned_pair else None,
                "plannedReviewerSource": planned_pair[1] if planned_pair else None,
                "assignedAt": resolve_assigned_at(served, assigned_map.get(served.id)),
            }
            raw_pid = str(served.egregoreProjectId or "").strip()
            if raw_pid and raw_pid not in valid_project_ids:
                matched_proj = project_name_map.get(raw_pid.lower())
                if matched_proj is not None:
                    updates["egregoreProjectId"] = matched_proj[0]
                    updates["project"] = matched_proj[1]
                    needs_project_id_repair = True
            if include_archived and served.canonicalItemId:
                updates["canonicalItemRef"] = ref_by_id.get(served.canonicalItemId)
            items.append(served.model_copy(update=updates))
        items = attach_item_association_summaries(conn, columns, items)
        from lens.domains.board.jira_sync import attach_jira_metadata_models_conn

        items = attach_jira_metadata_models_conn(conn, items)
        try:
            head_row = conn.execute(
                "SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?",
                (board_lane.LANE,),
            ).fetchone()
            head_seq = int(head_row[0]) if head_row else 0
        except Exception:
            head_seq = 0
    if needs_project_id_repair:
        try:
            # run repair OUTSIDE BEGIN IMMEDIATE (bounded candidate scans
            # outside lock, short revalidated write batches + board_lane events), while
            # keeping the original snapshot head_seq watermark so concurrent inserts
            # between the snapshot read and repair are never skipped by subscribers.
            with _read_connection() as repair_conn:
                repair_named_project_ids_in_conn(repair_conn)
        except Exception as exc:
            logger.warning("Failed to repair legacy named project_id rows: %s", exc)
    return ActionItemsListResult(items=items, headSeq=head_seq)


async def action_items_list_impl(
    app_handle: "AppHandle",
    *,
    include_archived: bool = False,
) -> ActionItemsListResult:
    from lens.stores.blocking import run_blocking

    return await run_blocking(lambda: _action_items_list_sync(include_archived=include_archived))


async def action_item_create_impl(
    body: ActionItemCreateArgs,
    app_handle: "AppHandle",
    *,
    board_links: list[dict[str, Any]] | None = None,
    ticket: bool | None = None,
) -> ActionItem:
    """Create an item. An existing id is refused: nothing is written or sent
    (a change to an existing item goes through update and its checks).

    A given track must be of its project. A given status must be a column of
    the item's scope (refused otherwise, before any normalisation); none means
    the scope's fallback column.
    """
    from lens.project_document_rules import require_message
    from lens.domains.projects.ticket_rules import create_scope, require_shape, required_type
    if ticket is not None:
        require_shape(body.item, ticket=ticket)
        if not body.item.title.strip():
            raise ValueError("Ticket title is required" if ticket else "Item title is required")
    if body.item.kind == "ticket" and not body.item.idea:
        require_message("ticket", body.item.title)
    track_id = _requested_track_id(body.item.trackId)
    parent_id = _requested_parent_id(body.item.parent_id)
    requested_status = body.item.status
    _require_kind(body.item.kind)
    if body.item.idea and parent_id is not None:
        raise RuntimeError("an idea is not part of a story; promote it first")
    from lens.domains.projects._agent_identity import (
        fetch_live_nexus_agents,
        is_durable_agent_id,
    )

    from lens.domains.projects.action_item_labels import validate_labels_for_write

    item = _action_item_json(body.item)
    item["labels"] = validate_labels_for_write(item.get("labels"))
    item["trackId"] = track_id
    item["parent_id"] = parent_id
    if ticket:
        if body.item.parent_id is not None and parent_id is None:
            raise ValueError("A non-empty parent ticket is required")
        item["metadata"]["ticketType"] = required_type(item["metadata"].get("ticketType"))
        # Scope duplicate detection to the inherited project, then verify again
        # under the write lock to fence concurrent parent moves.
        with _read_connection() as scope_conn:
            create_scope(scope_conn, item, inherit="egregoreProjectId" not in body.item.model_fields_set)
    raw_assignee_id = str((item.get("assignee") or {}).get("id") or "")
    asked_create = body.item.reviewerId
    if asked_create is not None and not isinstance(asked_create, str):
        raise RuntimeError("a reviewer is named by the id of an agent, or you")
    asked_create = asked_create.strip() if asked_create is not None else None
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board.store import is_person

    live_snapshot = None
    needs_live_create = bool(
        (raw_assignee_id and not is_durable_agent_id(raw_assignee_id))
        or (asked_create and not is_person(asked_create) and not is_durable_agent_id(asked_create))
        or str(requested_status or "").strip().lower() in ("in_review", "review")
    )
    if needs_live_create:
        live_snapshot = await fetch_live_nexus_agents(app_handle)

    # (D-111a): run the pre-create semantic + lexical duplicate gate off the
    # asyncio event loop and outside the SQLite write lock so embedding/FTS never
    # blocks concurrent reads/writes or stalls the event loop.
    resolution = body.dedupe_resolution
    if ticket is not False and item["kind"] == "ticket" and not item["idea"] and resolution is None:
        from lens.domains.projects.action_dedupe import (
            ActionItemDuplicateBlockedError,
            check_duplicates_in_conn,
            normalize_tokens,
        )

        # Only run the blocking gate when the ticket has substantive content
        # (>= 2 meaningful tokens or non-empty description) to avoid false blocks
        # on bare 1-word placeholder test fixtures.
        if len(normalize_tokens(item["title"])) >= 2 or bool(item["description"].strip()):
            from lens.stores.blocking import run_blocking

            def _precheck_duplicates():
                with _read_connection() as rconn, _snapshot(rconn):
                    return check_duplicates_in_conn(
                        rconn,
                        title=item["title"],
                        description=item["description"],
                        labels=item["labels"],
                        project_id=item["egregoreProjectId"] or "",
                        exclude_item_id=item["id"],
                        limit=3,
                    )

            dup_check = await run_blocking(_precheck_duplicates)
            if dup_check.blocked:
                raise ActionItemDuplicateBlockedError(dup_check)

    with _write_transaction() as conn:
        if ticket:
            create_scope(conn, item)
        elif item["egregoreProjectId"]:
            from lens.domains.projects.project_scope import resolve_project_scope_detailed
            from lens.trace_context import emit_lens_nexus_event

            raw_pid = item["egregoreProjectId"]
            scope_res = resolve_project_scope_detailed(conn, raw_pid)
            if scope_res.status == "ambiguous":
                raise RuntimeError(
                    f"ambiguous project name {raw_pid!r}; specify canonical project id ({', '.join(scope_res.candidate_ids)})"
                )
            if scope_res.status == "not_found":
                raise RuntimeError(f"project not found: {raw_pid}")
            if scope_res.status == "name" and scope_res.canonical_id:
                item["egregoreProjectId"] = scope_res.canonical_id
                if scope_res.canonical_name:
                    item["project"] = scope_res.canonical_name
                emit_lens_nexus_event(
                    component="lens.projects.action_items",
                    event="action_items.project_id_resolved_from_name",
                    level="warn",
                    outcome="resolved",
                    summary=f"Normalized create egregoreProjectId {raw_pid!r} to {scope_res.canonical_id}",
                    data={
                        "item_id": item["id"],
                        "requested_project_id": raw_pid,
                        "resolved_project_id": scope_res.canonical_id,
                        "project_name": scope_res.canonical_name or "",
                    },
                )
        if raw_assignee_id:
            resolved_id, forced_type = _resolve_assignee_in_tx(
                conn,
                raw_assignee_id,
                project_id=item["egregoreProjectId"] or None,
                snapshot=live_snapshot,
            )
            item["assignee"]["id"] = resolved_id
            if forced_type:
                item["assignee"]["type"] = forced_type
        if conn.execute("SELECT 1 FROM action_items WHERE id = ?", (item["id"],)).fetchone() is not None:
            raise RuntimeError(f"action item already exists: {item['id']}; change it with an update")

        # (D-111a): apply explicit dedupe resolution inside the write transaction.
        dedupe_distinct_reason: str | None = None
        dedupe_link_target: str | None = None
        dedupe_link_kind: str = "relates_to"
        origin_actor = str((item.get("origin") or {}).get("id") or "user").strip() or "user"
        if item["kind"] == "ticket" and not item["idea"] and resolution is not None:
            from lens.domains.projects.action_dedupe import (
                MIN_DISTINCT_REASON_CHARS,
                _append_audit_update_in_tx,
                _resolve_canonical_id_in_tx,
            )

            if resolution.action == "add_update":
                raw_target = str(resolution.target_item_id or "").strip()
                if not raw_target:
                    raise RuntimeError("dedupe_resolution.target_item_id is required for add_update")
                live_target_id, _ = _resolve_canonical_id_in_tx(conn, raw_target)
                target_row = conn.execute(
                    "SELECT item_json, ref_number FROM action_items WHERE id = ?",
                    (live_target_id,),
                ).fetchone()
                if target_row is None:
                    raise RuntimeError(f"target action item not found: {live_target_id}")
                if ticket is not None:
                    require_shape(_stored_item(target_row), ticket=ticket)
                note_parts = [item["title"].strip()]
                if item["description"].strip():
                    note_parts.append(item["description"].strip())
                if resolution.reason.strip():
                    note_parts.append(f"Note: {resolution.reason.strip()}")
                update_body = " — ".join(p for p in note_parts if p)[:500]
                _append_audit_update_in_tx(conn, live_target_id, update_body, origin_actor, source="ui")
                now_ms = int(time.time() * 1000)
                t_payload = _stored_payload(target_row)
                written_at = max(now_ms, _normalize_action_item_dict(t_payload)["updatedAt"] + 1)
                _patch_stored_item(conn, live_target_id, t_payload, {"updatedAt": written_at})
                board_lane.stage(conn, "item", live_target_id, {"id": live_target_id, "dedupeAppended": True})
                return served_item_from_row(conn, (
                    _json_text({**t_payload, "updatedAt": written_at}),
                    target_row[1],
                ))
            if resolution.action == "link_and_create":
                raw_target = str(resolution.target_item_id or "").strip()
                if not raw_target:
                    raise RuntimeError("dedupe_resolution.target_item_id is required for link_and_create")
                live_target_id, _ = _resolve_canonical_id_in_tx(conn, raw_target)
                if ticket is not None:
                    target = conn.execute("SELECT item_json FROM action_items WHERE id=?", (live_target_id,)).fetchone()
                    if target is None:
                        raise ValueError("Dedupe target not found")
                    require_shape(_stored_payload(target), ticket=ticket)
                dedupe_link_target = live_target_id
                dedupe_link_kind = str(resolution.link_kind or "relates_to")
            elif resolution.action == "create_distinct":
                clean_reason = " ".join(str(resolution.reason or "").split())
                if len(clean_reason) < MIN_DISTINCT_REASON_CHARS:
                    raise RuntimeError(
                        f"create_distinct requires a reason of at least {MIN_DISTINCT_REASON_CHARS} characters"
                    )
                dedupe_distinct_reason = clean_reason[:400]
                item["metadata"] = {**item.get("metadata", {}), "dedupeReason": dedupe_distinct_reason}

        if parent_id is not None:
            if body.expected_parent_project_id is not None:
                parent_row = conn.execute(
                    "SELECT COALESCE(project_id, '') FROM action_items WHERE id = ?",
                    (parent_id,),
                ).fetchone()
                if parent_row is None:
                    raise RuntimeError(f"parent action item not found: {parent_id}")
                if str(parent_row[0] or "") != body.expected_parent_project_id:
                    raise ActionItemProjectMismatchError(parent_id)
            _require_story(conn, item, parent_id)
        columns = ColumnsCache(conn)
        scope = columns.get(item_scope(item))
        item["status"] = scope.require(requested_status) if requested_status else scope.fallback_id
        item["completedAt"] = completion_after(
            None, scope.kind_of(item["status"]), None, item.get("completedAt"), item["updatedAt"]
        )
        # Its time in status starts now: a caller's value is never taken.
        item["statusChangedAt"] = item["updatedAt"]
        if track_id is not None:
            _require_track_of_project(conn, track_id, item["egregoreProjectId"])
        if item["kind"] == "ticket" and not item["idea"] and item.get("egregoreProjectId"):
            item_meta = dict(item.get("metadata") or {})
            if not str(item_meta.get("reviewerId") or "").strip():
                from lens.domains.projects.role_policies import resolve_project_default_reviewer_conn

                creator_owner = str((item.get("assignee") or {}).get("id") or "").strip()
                default_rev = resolve_project_default_reviewer_conn(
                    conn,
                    item["egregoreProjectId"],
                    builder_id=creator_owner,
                )
                if default_rev:
                    item_meta["reviewerId"] = default_rev
                    item["metadata"] = item_meta
        ref_number = _upsert_action_item(conn, item)
        if dedupe_link_target is not None:
            from lens.domains.projects.action_item_associations import add_item_link_in_tx
            add_item_link_in_tx(
                conn,
                item["id"],
                dedupe_link_target,
                dedupe_link_kind,
                origin_actor,
                allow_existing=True,
            )
        if dedupe_distinct_reason is not None:
            from lens.domains.projects.action_dedupe import _append_audit_update_in_tx
            _append_audit_update_in_tx(
                conn,
                item["id"],
                f"Created as distinct ticket: {dedupe_distinct_reason}",
                origin_actor,
            )
        from lens.domains.projects.action_item_updates import resolve_assigned_at

        served = served_item(columns, _action_item_model(item, ref_number))
        assigned_at = resolve_assigned_at(served, None)
        if assigned_at is not None:
            served = served.model_copy(update={"assignedAt": assigned_at})
        payload: dict[str, Any] = {"id": item["id"], "created": True}
        if track_id is not None:
            payload["trackId"] = track_id
        board_lane.stage(conn, "item", item["id"], payload)
        from lens.domains.board import store as board_store
        board_store.sync_legacy_action_item(
            conn,
            item,
            ref_number,
            sync_brief_links=not bool(board_links),
        )
        in_review = scope.kind_of(item["status"]) == "review"
        served, notify_planned_created = _apply_ticket_reviewer(
            conn, item, served, asked_create, in_review=in_review, entering=in_review,
            actor=origin_actor, live_snapshot=live_snapshot,
        )
        if board_links:
            now_s = time.time()
            for raw_link in board_links or []:
                if not isinstance(raw_link, dict):
                    raise ValueError("Each link entry must be an object")
                l_kind = str(raw_link.get("kind") or "").strip()
                l_to_type = str(raw_link.get("toType") or raw_link.get("targetType") or raw_link.get("to_type") or "item").strip()
                l_to_ref = str(raw_link.get("toRef") or raw_link.get("targetId") or raw_link.get("to_ref") or "").strip()
                l_to_ver = raw_link.get("toVersion") or raw_link.get("to_version")
                l_meta = dict(raw_link.get("metadata") or {}) if isinstance(raw_link.get("metadata"), dict) else {}
                if "origin" not in l_meta:
                    l_meta["origin"] = str(raw_link.get("origin") or "manual")
                if not l_kind or not l_to_ref:
                    raise ValueError("Each link requires non-empty kind and toRef/targetId")
                board_store._insert_link_conn(
                    conn,
                    from_id=item["id"],
                    kind=l_kind,
                    to_type=l_to_type,
                    to_ref=l_to_ref,
                    to_version=str(l_to_ver) if l_to_ver else None,
                    metadata=l_meta,
                    now=now_s,
                )
            if board_links and str(item.get("description") or "").strip():
                from lens.domains.board.brief_links import sync_brief_links_conn

                alias = f"T-{int(ref_number)}" if ref_number is not None else None
                sync_brief_links_conn(
                    conn,
                    item_id=item["id"],
                    description=str(item.get("description") or ""),
                    ref=alias,
                    actor=origin_actor,
                    now=now_s,
                )
    if notify_planned_created:
        board_hooks._notify_review_state_observers({
            "projectId": item["egregoreProjectId"] or None,
            "itemId": item["id"],
            "eventType": "review.planned",
        })
    return served


def _status_after_update(
    columns: ColumnsCache,
    previous: dict[str, Any],
    patch: dict[str, Any],
    item: dict[str, Any],
    now_ms: int,
) -> dict[str, Any]:
    """Set the item's stored status and completion; returns the event additions.

    A ``status`` equal to the SERVED value (the board sends whole items back)
    is an echo and keeps the stored value byte for byte. Any other value,
    also an unknown or legacy stored value sent explicitly, must be a column
    of the item's (new) scope. Without one, a project move keeps the STORED id
    when it is a column of the new scope, else the column the ticket showed
    when the new scope has it, else the new scope's
    fallback; a move that changes the column, its kind or the stored value is
    reported (``fromRaw`` names a stored value that differed from what was
    shown). Completion follows the kind: entering done stamps, staying keeps,
    leaving clears.
    """
    old_scope = columns.get(item_scope(previous))
    old_served = old_scope.serve(previous["status"])
    old_kind = old_scope.kind_of(old_served)
    new_scope = columns.get(item_scope(item))
    # Omitting the status keeps it; an explicit value (null included) is a
    # request, and one the board does not have refuses the WHOLE write.
    supplied = "status" in patch
    requested = patch.get("status") if supplied else None
    if supplied and requested is None:
        new_scope.require(requested)
    # Only the served value is an echo (the board sends whole items back); the
    # stored value of an unknown or legacy status, sent explicitly, is a request.
    echo = requested is not None and requested == old_served
    if requested is not None and not echo:
        item["status"] = new_scope.require(requested)
    else:
        item["status"] = previous["status"]
        # A move resolves the ACTUAL stored id in the destination: kept when it
        # is a column there; else the column it showed, when the destination
        # has it; else the destination's fallback.
        if new_scope.scope != old_scope.scope and not new_scope.resolves(previous["status"]):
            kept = old_served if new_scope.get(old_served) is not None else new_scope.fallback_id
            item["status"] = kept
    new_served = new_scope.serve(item["status"])
    new_kind = new_scope.kind_of(new_served)
    # Time in status restarts only when the column the ticket shows changes
    # (a move that keeps its column, or any other edit, keeps it).
    item["statusChangedAt"] = now_ms if new_served != old_served else previous["statusChangedAt"]
    item["completedAt"] = completion_after(
        old_kind, new_kind, previous.get("completedAt"), patch.get("completedAt"), now_ms
    )
    moved = new_scope.scope != old_scope.scope
    if moved and ((old_served, old_kind) != (new_served, new_kind) or item["status"] != previous["status"]):
        change: dict[str, Any] = {"from": old_served, "to": new_served, "fromKind": old_kind, "toKind": new_kind}
        if previous["status"] != old_served:
            change["fromRaw"] = previous["status"]
        return {"statusChanged": change}
    return {}


async def action_item_update_impl(
    body: ActionItemUpdateArgs,
    app_handle: "AppHandle",
    *, ticket: bool | None = None,
) -> ActionItem:
    from lens.domains.projects._agent_identity import (
        fetch_live_nexus_agents,
        is_durable_agent_id,
        resolve_agent_display_name,
    )

    action_id = str(body.id or "").strip()
    if not action_id:
        raise RuntimeError("action item id cannot be empty")
    raw_patch = body.patch or {}
    live_snapshot = None
    needs_live_snapshot = is_durable_agent_id(body.update_author)
    if not needs_live_snapshot and "assignee" in raw_patch:
        raw_assignee = raw_patch.get("assignee")
        candidate_id = (
            raw_assignee
            if isinstance(raw_assignee, str)
            else str(raw_assignee.get("id") or "") if isinstance(raw_assignee, dict) else ""
        )
        if candidate_id and not is_durable_agent_id(candidate_id):
            needs_live_snapshot = True
    # Who is asked to review the ticket; "" for nobody, absent: as it was.
    asked = raw_patch.get("reviewerId")
    if asked is not None and not isinstance(asked, str):
        raise RuntimeError("a reviewer is named by the id of an agent, or you")
    asked = asked.strip() if asked is not None else None
    from lens.domains.board import hooks as board_hooks
    from lens.domains.board.store import is_person
    if (asked and not is_person(asked)) or "status" in raw_patch:
        needs_live_snapshot = True
    if needs_live_snapshot:
        live_snapshot = await fetch_live_nexus_agents(app_handle)
    # Change Management review-request confirmation gate: runs outside the write transaction
    # and only for CLI/MCP agent requests when Change Management is active and unconfirmed.
    if (
        body.update_source in ("cli", "mcp")
        and not body.confirm_change_document
        and "status" in raw_patch
        and raw_patch.get("status") is not None
    ):
        from lens.domains.board import hooks as board_hooks

        if board_hooks.has_review_request_gate():
            gate_context: dict[str, Any] | None = None
            gate_served: ActionItem | None = None
            with _read_connection() as rconn:
                rrow = rconn.execute(
                    "SELECT item_json, ref_number FROM action_items WHERE id = ?",
                    (action_id,),
                ).fetchone()
                if rrow is not None:
                    rprev = _stored_item(rrow)
                    rexpected = body.expected_project_id
                    rprev_pid = str(rprev.get("egregoreProjectId") or "")
                    project_ok = rexpected is None or rprev_pid == rexpected
                    if not project_ok:
                        from lens.domains.projects.project_scope import resolve_project_scope_in_conn

                        canon_prev, _, prev_by_name = resolve_project_scope_in_conn(rconn, rprev_pid)
                        project_ok = bool(prev_by_name and canon_prev == rexpected)
                    updated_ok = (
                        body.expected_updated_at is None
                        or rprev["updatedAt"] == body.expected_updated_at
                    )
                    if (
                        project_ok
                        and updated_ok
                        and rprev.get("kind") == "ticket"
                        and not rprev.get("idea")
                        and not rprev.get("archivedAt")
                    ):
                        from lens.domains.projects.ticket_rules import guard_patch

                        try:
                            guard_patch(rconn, rprev, dict(raw_patch), ticket)
                            patch_valid = True
                        except Exception:
                            patch_valid = False
                        rcols = ColumnsCache(rconn)
                        rscope = rcols.get(item_scope(rprev))
                        req_status = str(raw_patch.get("status") or "")
                        cur_owner = str((rprev.get("assignee") or {}).get("id") or "").strip()
                        self_review = bool(asked and cur_owner and asked.strip().lower() == cur_owner.lower())
                        if (
                            patch_valid
                            and not self_review
                            and rscope.kind_of(rprev["status"]) != "review"
                            and rscope.resolves(req_status)
                            and rscope.kind_of(req_status) == "review"
                        ):
                            ref_num = rrow[1]
                            item_ref = f"T-{int(ref_num)}" if ref_num is not None else ""
                            gate_context = {
                                "projectId": rprev_pid,
                                "itemId": action_id,
                                "itemRef": item_ref,
                                "title": str(rprev.get("title") or ""),
                                "actor": str(body.update_author or ""),
                                "reviewerId": asked or "",
                            }
                            gate_served = served_item(rcols, _action_item_model(rprev, ref_num))
            if gate_context is not None and gate_served is not None:
                confirmation = board_hooks.evaluate_review_request_gate(gate_context)
                if confirmation is not None:
                    return gate_served.model_copy(update={"reviewConfirmation": confirmation})
    with _write_transaction() as conn:
        row = conn.execute(
            "SELECT item_json, ref_number FROM action_items WHERE id = ?",
            (action_id,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"action item not found: {action_id}")
        previous = _stored_item(row)
        # The caller's expected project, checked against the item AS STORED,
        # in this transaction: a ticket moved since the caller read it gets no
        # write meant for its old project.
        expected = body.expected_project_id
        prev_project_id = str(previous.get("egregoreProjectId") or "")
        if expected is not None and prev_project_id != expected:
            from lens.domains.projects.project_scope import resolve_project_scope_in_conn

            canon_prev, _, prev_by_name = resolve_project_scope_in_conn(conn, prev_project_id)
            if not (prev_by_name and canon_prev == expected):
                raise ActionItemProjectMismatchError(action_id)
        if body.expected_updated_at is not None and previous["updatedAt"] != body.expected_updated_at:
            raise RuntimeError("This ticket changed. Review its latest version and try again.")
        if body.require_pending_discussion_close and lifecycle.usable(conn):
            scheduled_close = lifecycle.pending_close_at(conn, "task", action_id)
            if scheduled_close is None or time.time() > scheduled_close:
                raise RuntimeError("The Undo window ended. Open the ticket to make changes.")
        from lens.domains.projects.ticket_rules import guard_patch
        patch = dict(body.patch or {})
        guard_patch(conn, previous, patch, ticket)
        if ("title" in patch and patch["title"] != previous["title"]
                and patch.get("kind", previous.get("kind")) == "ticket" and not patch.get("idea", previous.get("idea"))):
            from lens.project_document_rules import require_message
            require_message("ticket", str(patch["title"] or ""))
        if body.expected_parent_project_id is not None and patch.get("parent_id"):
            parent_check_id = str(patch["parent_id"]).strip()
            parent_row = conn.execute(
                "SELECT COALESCE(project_id, '') FROM action_items WHERE id = ?",
                (parent_check_id,),
            ).fetchone()
            if parent_row is None:
                raise RuntimeError(f"parent action item not found: {parent_check_id}")
            if str(parent_row[0] or "") != body.expected_parent_project_id:
                raise ActionItemProjectMismatchError(parent_check_id)
        patch.pop("statusRaw", None)
        patch.pop("reviewerId", None)
        patch.pop("plannedReviewerId", None)
        patch.pop("plannedReviewerSource", None)
        # Owned by the store: a client's echo (it sends whole items) is never a request.
        patch.pop("statusChangedAt", None)
        patch.pop("assignedAt", None)
        for archive_key in ("archivedAt", "archivedBy", "archiveReason", "canonicalItemId", "canonicalItemRef"):
            patch.pop(archive_key, None)
        if "kind" in patch:
            _require_kind(patch["kind"])
        if "labels" in patch:
            from lens.domains.projects.action_item_labels import validate_labels_for_write
            patch["labels"] = validate_labels_for_write(patch["labels"])
        if "idea" in patch and not isinstance(patch["idea"], bool):
            raise RuntimeError("invalid idea flag")
        _ideas_after_update(conn, previous, patch)
        patch["id"] = action_id
        prev_updated = previous.get("updatedAt")
        prev_updated_ms = prev_updated if isinstance(prev_updated, int) and not isinstance(prev_updated, bool) else 0
        patch["updatedAt"] = max(int(time.time() * 1000), prev_updated_ms + 1)
        item = _normalize_action_item_dict({**previous, **patch})
        if item["egregoreProjectId"]:
            from lens.domains.projects.project_scope import resolve_project_scope_detailed
            from lens.trace_context import emit_lens_nexus_event

            raw_pid = item["egregoreProjectId"]
            scope_res = resolve_project_scope_detailed(conn, raw_pid)
            if scope_res.status == "ambiguous":
                raise RuntimeError(
                    f"ambiguous project name {raw_pid!r}; specify canonical project id ({', '.join(scope_res.candidate_ids)})"
                )
            if scope_res.status == "not_found" and "egregoreProjectId" in patch:
                raise RuntimeError(f"project not found: {raw_pid}")
            if scope_res.status == "name" and scope_res.canonical_id:
                item["egregoreProjectId"] = scope_res.canonical_id
                if scope_res.canonical_name:
                    item["project"] = scope_res.canonical_name
                emit_lens_nexus_event(
                    component="lens.projects.action_items",
                    event="action_items.project_id_resolved_from_name",
                    level="warn",
                    outcome="resolved",
                    summary=f"Normalized update egregoreProjectId {raw_pid!r} to {scope_res.canonical_id}",
                    data={
                        "item_id": action_id,
                        "requested_project_id": raw_pid,
                        "resolved_project_id": scope_res.canonical_id,
                        "project_name": scope_res.canonical_name or "",
                    },
                )
        if "assignee" in patch and item["assignee"]["id"]:
            resolved_id, forced_type = _resolve_assignee_in_tx(
                conn,
                item["assignee"]["id"],
                project_id=item["egregoreProjectId"] or None,
                snapshot=live_snapshot,
            )
            item["assignee"]["id"] = resolved_id
            if forced_type:
                item["assignee"]["type"] = forced_type
        columns = ColumnsCache(conn)
        status_report = _status_after_update(columns, previous, patch, item, patch["updatedAt"])
        if item["status"] != previous["status"] and columns.get(item_scope(item)).kind_of(item["status"]) == "done":
            from lens.domains.board.store import require_checked_merge
            require_checked_merge(conn, action_id)
        parent_report = _parent_after_update(conn, previous, patch, item)
        if item["idea"] and item["parent_id"] is not None:
            raise RuntimeError("an idea is not part of a story; promote it first")
        item["trackId"] = _resolve_update_track(conn, previous, patch, item["egregoreProjectId"])
        was_terminal = lifecycle.is_terminal(conn, "task", action_id)
        ref_number = _upsert_action_item(conn, item)
        served = served_item(columns, _action_item_model(item, ref_number))
        from lens.domains.projects.action_item_updates import (
            batch_latest_assigned_at,
            batch_update_summaries,
            insert_update,
            is_redundant_auto_note,
            record_auto_updates,
            resolve_assigned_at,
        )

        prev_scope = columns.get(item_scope(previous))
        next_scope = columns.get(item_scope(item))
        old_served_status = prev_scope.serve(previous["status"])
        old_col = prev_scope.get(old_served_status)
        new_col = next_scope.get(served.status)
        old_assignee_id = str((previous.get("assignee") or {}).get("id") or "")
        new_assignee_id = str((item.get("assignee") or {}).get("id") or "")
        resolved_author = (
            resolve_agent_display_name(
                conn,
                body.update_author,
                project_id=item["egregoreProjectId"] or None,
                snapshot=live_snapshot,
            )
            if body.update_author
            else None
        )
        auto_created = record_auto_updates(
            conn,
            item_id=action_id,
            old_status=old_served_status,
            new_status=served.status,
            old_status_label=old_col.name if old_col else None,
            new_status_label=new_col.name if new_col else None,
            old_assignee_id=old_assignee_id,
            new_assignee_id=new_assignee_id,
            now_s=float(patch["updatedAt"]) / 1000.0,
            author=resolved_author or "system",
        )
        if body.update_note is not None and not is_redundant_auto_note(body.update_note, auto_created):
            insert_update(
                conn,
                item_id=action_id,
                kind="note",
                body=body.update_note,
                author=resolved_author or "user",
                source=body.update_source or "ui",
                now_s=patch["updatedAt"] / 1000.0,
            )
        latest, count = batch_update_summaries(conn, [action_id]).get(action_id, (None, 0))
        assigned_at = resolve_assigned_at(
            served,
            batch_latest_assigned_at(conn, [action_id]).get(action_id),
        )
        served = served.model_copy(
            update={"latestUpdate": latest, "updateCount": count, "assignedAt": assigned_at}
        )
        from lens.domains.projects.action_item_associations import attach_item_association_summaries
        served = attach_item_association_summaries(conn, columns, [served])[0]
        # Done or dropped closes the ticket's open discussions in this write
        # (or schedules a durable deferred close during an Undo grace window).
        closed = lifecycle.Closed()
        lifecycle.close_for_subject(
            conn,
            "task",
            action_id,
            was_terminal,
            closed,
            defer_ms=body.defer_discussion_close_ms,
        )
        board_lane.stage(conn, "item", item["id"], {
            "id": item["id"],
            "updated": True,
            **_track_change_payload(previous.get("trackId"), item["trackId"]),
            **status_report,
            **parent_report,
        })
        from lens.domains.board.store import sync_legacy_action_item
        sync_legacy_action_item(conn, item, ref_number, before_dict=previous, actor=resolved_author or "user")
        project_id_opt = item["egregoreProjectId"] or None
        was_review = prev_scope.kind_of(previous["status"]) == "review"
        now_review = next_scope.kind_of(item["status"]) == "review"
        entered_review = now_review and not was_review
        if now_review and asked is None and new_assignee_id and new_assignee_id != (previous.get("assignee") or {}).get("id"):
            from lens.domains.board.store import _recheck_active_review_for_owner_conn

            _recheck_active_review_for_owner_conn(
                conn, item_id=action_id, project_id=project_id_opt,
                new_owner_id=new_assignee_id, metadata=item.get("metadata"),
                actor=resolved_author or "user", status=item["status"],
            )
        served, notify_planned_changed = _apply_ticket_reviewer(
            conn, item, served, asked, in_review=now_review, entering=entered_review,
            actor=resolved_author or "user", live_snapshot=live_snapshot,
        )
    if notify_planned_changed:
        board_hooks._notify_review_state_observers({
            "projectId": project_id_opt,
            "itemId": action_id,
            "eventType": "review.planned",
        })
    lifecycle.announce(app_handle, closed)
    return served


async def action_item_label_impl(
    body: ActionItemLabelArgs,
    app_handle: "AppHandle",
) -> ActionItem:
    """Add or remove a single label on a ticket with impact:* validation."""
    from lens.domains.projects.action_item_labels import apply_label_change
    from lens.domains.projects.action_item_updates import batch_update_summaries

    action_id = str(body.id or "").strip()
    if not action_id:
        raise RuntimeError("action item id cannot be empty")
    # Validate action + label up front before touching the database.
    apply_label_change([], action=body.action, label=body.label)

    for attempt in range(3):
        with _read_connection() as conn, _snapshot(conn):
            row = conn.execute(
                "SELECT item_json, ref_number FROM action_items WHERE id = ?",
                (action_id,),
            ).fetchone()
            if row is None:
                raise RuntimeError(f"action item not found: {action_id}")
            current = _stored_item(row)
            if (
                body.expected_project_id is not None
                and str(current.get("egregoreProjectId") or "") != body.expected_project_id
            ):
                raise ActionItemProjectMismatchError(action_id)
            if body.expected_updated_at is not None and current["updatedAt"] != body.expected_updated_at:
                raise RuntimeError("This ticket changed. Review its latest version and try again.")
            next_labels, changed = apply_label_change(
                current.get("labels"),
                action=body.action,
                label=body.label,
            )
            if not changed:
                columns = ColumnsCache(conn)
                served = served_item(columns, _action_item_from_row(row))
                latest, count = batch_update_summaries(conn, [action_id]).get(action_id, (None, 0))
                served = served.model_copy(update={"latestUpdate": latest, "updateCount": count})
                from lens.domains.projects.action_item_associations import attach_item_association_summaries
                return attach_item_association_summaries(conn, columns, [served])[0]
            cas_updated_at = current["updatedAt"]

        try:
            return await action_item_update_impl(
                ActionItemUpdateArgs(
                    id=action_id,
                    patch={"labels": next_labels},
                    expected_project_id=body.expected_project_id,
                    expected_updated_at=cas_updated_at,
                    update_author=body.update_author,
                    update_source=body.update_source,
                ),
                app_handle,
            )
        except RuntimeError as err:
            if (
                body.expected_updated_at is None
                and attempt < 2
                and "This ticket changed" in str(err)
            ):
                continue
            raise
    raise RuntimeError("This ticket changed. Review its latest version and try again.")


def _delete_task_threads(conn: Any, task_id: str, delete_threads: bool) -> int:
    """Prove, inside the delete transaction, what the task's comment threads are.

    A revision 2 comment store takes the normal path (refuse, or delete the threads
    with ``delete_threads``). Otherwise "no threads" is never inferred: the
    ``comment_threads`` table must be absent, or individually recognised as
    exact, before its count is trusted; anything else refuses the deletion.
    """
    from lens.domains.comments.availability import CommentStoreUnavailable
    from lens.domains.comments.threads import CommentSubjectHasThreadsError, delete_subject_threads
    from lens.stores.comment_threads_migration import recognise_state, table_state
    from lens.stores.comments_moved import discussions_moved

    # They stay as the record of what was moved.
    if discussions_moved(conn):
        return 0
    label = f"action item {task_id}"
    if recognise_state(conn).state == "v2":
        return delete_subject_threads(conn, "task", task_id, label, delete_threads=delete_threads)
    threads_table = table_state(conn, "comment_threads")
    if threads_table == "absent":
        return 0
    if threads_table != "exact":
        raise CommentStoreUnavailable(
            "comment store unavailable; cannot prove the task has no comment threads"
        )
    (count,) = conn.execute(
        "SELECT COUNT(*) FROM comment_threads WHERE subject_kind = 'task' AND subject_key = ?",
        (task_id,),
    ).fetchone()
    if not count:
        return 0
    if not delete_threads:
        raise CommentSubjectHasThreadsError(label, int(count))
    raise CommentStoreUnavailable(
        "comment store unavailable; the task's comment threads cannot be deleted now"
    )


async def action_item_delete_impl(
    body: ActionItemDeleteArgs,
    app_handle: "AppHandle",
    *,
    ticket: bool = True,
    require_undo: bool = False,
    return_deletion: bool = False,
) -> bool | str:
    """Shared deletion reserves the identity and leaves Nexus discussions intact.

    In legacy mode an item with comment threads needs ``delete_threads=True``.

    Without the flag the delete is refused (``CommentSubjectHasThreadsError``
    carries the thread count) and nothing is deleted. With it, the threads
    about the item and all their rows go in the same transaction. The comment
    invariant is proven inside this transaction (``_delete_task_threads``).
    """
    action_id = str(body.id or "").strip()
    if not action_id:
        raise RuntimeError("action item id cannot be empty")
    with _write_transaction() as conn:
        from lens.domains.projects.ticket_rules import require_shape

        row = conn.execute(
            "SELECT item_json, COALESCE(project_id, '') FROM action_items WHERE id = ?",
            (action_id,),
        ).fetchone()
        if row is not None:
            require_shape(_stored_payload(row), ticket=ticket)
        if body.expected_project_id is not None:
            if row is None:
                raise RuntimeError(f"action item not found: {action_id}")
            if str(row[1] or "") != body.expected_project_id:
                raise ActionItemProjectMismatchError(action_id)
        # No implicit cascade: a story's subtasks are detached or moved first.
        if _subtask_count(conn, action_id):
            raise RuntimeError("a story with subtasks cannot be deleted: detach or move its subtasks first")
        from lens.domains.board.deleted_tickets import remember
        if not row and conn.execute("SELECT 1 FROM board_deleted_tickets WHERE id=?", (action_id,)).fetchone():
            raise RuntimeError("Ticket was already deleted")
        deletion = remember(conn, action_id, legacy=True) if ticket and row else None
        if require_undo and not deletion:
            raise RuntimeError("Undo is unavailable for this ticket")
        threads_deleted = 0 if deletion else _delete_task_threads(conn, action_id, body.delete_threads)
        from lens.domains.projects.action_item_associations import delete_item_associations
        delete_item_associations(conn, action_id)
        conn.execute("DELETE FROM action_item_updates WHERE item_id = ?", (action_id,))
        conn.execute("DELETE FROM action_items WHERE id = ?", (action_id,))
        payload: dict[str, Any] = {"id": action_id, "deleted": True}
        if threads_deleted:
            payload["threadsDeleted"] = threads_deleted
        board_lane.stage(conn, "item", action_id, payload, deleted=True)
        from lens.domains.board.store import delete_legacy_action_item
        delete_legacy_action_item(conn, action_id)
        if threads_deleted:
            board_lane.stage_thread(conn, {
                "threadId": None,
                "subjectKind": "task",
                "subjectKey": action_id,
                "change": "subject_deleted",
                "threadCount": threads_deleted,
            })
    return deletion if return_deletion and deletion else True


async def action_items_group_into_story_impl(
    body: ActionItemsGroupIntoStoryArgs,
    app_handle: "AppHandle",
) -> ActionItemsGroupIntoStoryResult:
    """Create a story and make the picked tickets its subtasks, in one write.

    Every check runs inside the write transaction; any refusal writes nothing
    and sends nothing. The tickets keep their ids, aliases, columns, updates
    and discussions: only their parent (and last-write time) changes.
    """
    title = single_line_text(body.title, "story title", max_len=GROUP_TITLE_MAX, required=True)
    ids = [str(value).strip() for value in body.item_ids]
    if not ids:
        raise RuntimeError("pick at least one ticket to group into a story")
    if len(ids) > GROUP_ITEMS_MAX:
        raise RuntimeError(f"a story groups at most {GROUP_ITEMS_MAX} tickets at once")
    if len(set(ids)) != len(ids) or any(not value for value in ids):
        raise RuntimeError("each ticket is picked once")
    now_ms = int(time.time() * 1000)
    with _write_transaction() as conn:
        project_id = body.project_id
        if project_id and conn.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone() is None:
            raise RuntimeError(f"project not found: {project_id}")
        from lens.domains.projects.ticket_rules import require_shape

        rows: list[tuple[str, dict[str, Any], Any]] = []
        for item_id in ids:
            row = conn.execute(
                "SELECT item_json, ref_number, COALESCE(project_id, '') FROM action_items WHERE id = ?",
                (item_id,),
            ).fetchone()
            if row is None:
                raise RuntimeError(f"ticket not found: {item_id}")
            payload = _stored_payload(row)
            require_shape(payload, ticket=True)
            label = task_ref(row[1]) or item_id
            if str(row[2]) != project_id:
                raise RuntimeError(f"{label} is in another project: a story holds tickets of its own project")
            if payload.get("idea") is True:
                raise RuntimeError(f"{label} is in Ideas: promote it first")
            if payload.get("kind") in ("story", "epic"):
                raise RuntimeError(f"{label} is a {payload['kind']}: only tickets become subtasks")
            if _subtask_count(conn, item_id):
                raise RuntimeError(f"{label} has subtasks of its own: subtasks have one level")
            # Fenced against the snapshot the person picked from: a ticket
            # changed since (a repeat submit included) is refused, and one
            # that already has a story moves only when the write names that
            # story as explicit intent. A repeat never makes a second story.
            stored = _normalize_action_item_dict(payload)
            expected_at = body.expected_updated_at.get(item_id)
            if expected_at is not None and stored["updatedAt"] != expected_at:
                raise RuntimeError(f"{label} changed since you picked it: nothing was grouped. Review it and pick again.")
            current_parent = stored.get("parent_id")
            if current_parent and body.expected_parent_ids.get(item_id) != current_parent:
                raise RuntimeError(f"{label} is already in a story: nothing was grouped")
            rows.append((item_id, payload, row[1]))
        columns = ColumnsCache(conn)
        scope = columns.get(project_id)
        story = _normalize_action_item_dict({
            "id": uuid.uuid4().hex,
            "title": title,
            "kind": "story",
            "egregoreProjectId": project_id,
            "project": str(rows[0][1].get("project") or ""),
            "createdAt": now_ms,
            "updatedAt": now_ms,
        })
        story["status"] = scope.require(body.status) if body.status else scope.fallback_id
        story["completedAt"] = completion_after(None, scope.kind_of(story["status"]), None, None, now_ms)
        story["statusChangedAt"] = now_ms
        story_ref = _upsert_action_item(conn, story)
        from lens.domains.board import store as board_store
        board_store.sync_legacy_action_item(conn, story, story_ref)
        grouped: list[ActionItem] = []
        for item_id, payload, ref_number in rows:
            # Each ticket's write clock only moves forward (as every update: max(now, previous + 1)).
            written_at = max(now_ms, _normalize_action_item_dict(payload)["updatedAt"] + 1)
            _patch_stored_item(conn, item_id, payload, {"parent_id": story["id"], "updatedAt": written_at})
            conn.execute("UPDATE action_items SET parent_id = ? WHERE id = ?", (story["id"], item_id))
            stored = _normalize_action_item_dict({**payload, "parent_id": story["id"], "updatedAt": written_at})
            board_store.sync_legacy_action_item(conn, stored, ref_number, before_dict=payload)
            grouped.append(served_item(columns, _action_item_model(stored, ref_number)))
        served_story = served_item(columns, _action_item_model(story, story_ref))
        board_lane.stage(conn, "item", story["id"],
                         {"id": story["id"], "created": True, "grouped": [item.id for item in grouped]})
        for moved in grouped:          # each grouped ticket's row changed too
            conn.execute("UPDATE action_items SET last_seq = (SELECT last_seq FROM action_items WHERE id = ?) WHERE id = ?",
                         (story["id"], moved.id))
    return ActionItemsGroupIntoStoryResult(story=served_story, items=grouped)
