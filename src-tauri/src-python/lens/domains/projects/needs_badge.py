"""Event-driven cross-project Projects rail needs-badge count.

Replaces client-side N-project ``ProjectReader`` fan-out in ``ProjectsNeedsBadge``
when Projects Home is closed. Computes the exact cross-project actionable count
(open decisions in active projects + actionable tickets across active projects
and the unscoped board, matching ``src/stores/actionables/actionables.ts``) in
one consistent read-only SQLite snapshot, and pushes ``needs_badge.changed`` on
``lens.core/needs-you`` ONLY when the count actually changes.

No polling: driven strictly by live bus subscriptions on
``lens.action-board/items`` and ``lens.core/projects`` (covering both in-process
writes and out-of-process CLI/MCP nudges).
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
import weakref
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from lens.bus.core_events import publish_core
from lens.domains.projects import board_lane
from lens.domains.projects.action_column_rules import ColumnsCache
from lens.domains.projects.action_items import _read_connection
from lens.domains.projects.project_scope import load_project_scope_maps
from lens.schemas import ProjectsNeedsBadgeCountArgs, ProjectsNeedsBadgeCountResult

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

NEEDS_BADGE_LANE = "lens.core/needs-you"
NEEDS_BADGE_EVENT = "needs_badge.changed"
NEEDS_BADGE_KEY = "projects"
PROJECTS_LANE = "lens.core/projects"

PERSON_ASSIGNEES: frozenset[str] = frozenset(("you", "me", "operator"))
_TERMINAL_KINDS: frozenset[str] = frozenset(("done", "dropped"))
_INSTALL_RE = re.compile(r"\binstall\b", re.IGNORECASE)
_SECTION_HEAD_RE = re.compile(
    r"^\s*(?:---|(?:\*\*|__)?[A-Z][\w ]{0,30}(?:\s*\([^)\n]*\))?\s*:(?:\*\*|__)?)"
)
_NOW_HEADER_RE = re.compile(
    r"^\s*(?:\*\*|__)?now(?:\s*\([^)\n]*\))?\s*:(?:\*\*|__)?\s*(.*)$",
    re.IGNORECASE,
)
_NON_BADGE_BOARD_KINDS: frozenset[str] = frozenset(("track", "document", "link", "update", "thread"))


def _strip_brief_formatting(text: str) -> str:
    return text.replace("**", "").replace("__", "").strip()


def _now_lines(description: str) -> tuple[str, str]:
    """Return ``(full_now, first_now)`` matching ``ticketBrief``/``nowFirstLine`` in actionables.ts."""
    if not description:
        return "", ""
    lines = description.split("\n")
    now_at = -1
    first_now = ""
    for index, line in enumerate(lines):
        match = _NOW_HEADER_RE.match(line)
        if match:
            now_at = index
            first_now = _strip_brief_formatting(match.group(1))
            break
    if now_at < 0:
        return "", ""
    parts: list[str] = []
    if first_now:
        parts.append(first_now)
    for line in lines[now_at + 1 :]:
        if not line.strip() or _SECTION_HEAD_RE.match(line):
            break
        parts.append(_strip_brief_formatting(line))
    return " ".join(parts), first_now


def _is_person_assignee(assignee_id: Any) -> bool:
    if not isinstance(assignee_id, str):
        return False
    return assignee_id.strip().lower() in PERSON_ASSIGNEES


def _ticket_waits_on_person(
    item: dict[str, Any],
    *,
    served_status: str,
    column_kind: str,
    now_ms: int,
) -> bool:
    """Exact parity with ``ticketWaitsOnPerson`` in ``src/stores/actionables/actionables.ts``."""
    if column_kind in _TERMINAL_KINDS or served_status == "ready_for_pm":
        return False
    if served_status in ("ready", "oversight_ready"):
        return True
    assignee = item.get("assignee")
    assignee_id = assignee.get("id") if isinstance(assignee, dict) else None
    if not _is_person_assignee(assignee_id):
        return False

    # Install-window suppression applies only to non-review tickets whose "Now:" asks for an install.
    if column_kind == "review":
        return True
    description = item.get("description") if isinstance(item.get("description"), str) else ""
    full_now, first_now = _now_lines(description)
    if not _INSTALL_RE.search(full_now):
        return True

    metadata = item.get("metadata") if isinstance(item.get("metadata"), dict) else None
    decision = metadata.get("installWindowDecision") if metadata else None
    if not decision:
        return True
    stored_req = metadata.get("installWindowRequest") if metadata else None
    request_matches = stored_req == full_now or (first_now != "" and stored_req == first_now)
    sched_start = item.get("scheduledStart") if isinstance(item.get("scheduledStart"), str) else ""
    sched_end = item.get("scheduledEnd") if isinstance(item.get("scheduledEnd"), str) else ""
    if (
        not request_matches
        or metadata.get("installWindowStart") != sched_start
        or metadata.get("installWindowEnd") != sched_end
    ):
        return True
    if decision == "approved":
        return False
    deferred_until = metadata.get("installWindowDeferredUntil")
    if (
        decision == "deferred"
        and isinstance(deferred_until, (int, float))
        and not isinstance(deferred_until, bool)
        and now_ms < deferred_until
    ):
        return False
    return True


def _table_exists(conn: Any, table_name: str) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            (table_name,),
        ).fetchone()
        is not None
    )


def compute_projects_needs_badge_sync(now_ms: int | None = None) -> tuple[int, int, int]:
    """Return ``(total, decisions, tickets)`` from one read-only SQLite snapshot."""
    ts_ms = int(time.time() * 1000) if now_ms is None else int(now_ms)
    with _read_connection() as conn:
        conn.execute("BEGIN")
        try:
            has_projects = _table_exists(conn, "projects")
            active_project_ids: set[str] = set()
            if has_projects:
                for (pid,) in conn.execute(
                    "SELECT id FROM projects WHERE COALESCE(status, 'active') != 'archived'"
                ).fetchall():
                    if isinstance(pid, str) and pid:
                        active_project_ids.add(pid)

            decisions_count = 0
            if _table_exists(conn, "action_decisions") and has_projects:
                row = conn.execute(
                    """
                    SELECT COUNT(*)
                    FROM action_decisions d
                    JOIN projects p ON p.id = d.project_id
                    WHERE d.state = 'open'
                      AND COALESCE(p.status, 'active') != 'archived'
                    """
                ).fetchone()
                decisions_count = int(row[0]) if row and row[0] is not None else 0

            tickets_count = 0
            if _table_exists(conn, "action_items"):
                cols = {str(r[1]) for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
                where = " WHERE archived_at IS NULL" if "archived_at" in cols else ""
                columns_cache = ColumnsCache(conn)
                valid_project_ids, project_name_map = (
                    load_project_scope_maps(conn) if has_projects else (set(), {})
                )
                rows = conn.execute(
                    f"SELECT item_json, project_id FROM action_items{where}"
                ).fetchall()
                for raw_json, col_project_id in rows:
                    try:
                        item = json.loads(raw_json) if isinstance(raw_json, str) else None
                    except ValueError:
                        continue
                    if not isinstance(item, dict):
                        continue
                    if item.get("archivedAt") is not None:
                        continue
                    raw_pid = str(item.get("egregoreProjectId") or col_project_id or "").strip()
                    if raw_pid and raw_pid not in valid_project_ids:
                        matched = project_name_map.get(raw_pid.lower())
                        if matched is not None:
                            raw_pid = matched[0]
                    # Unscoped tickets (scope == "") always belong to Action Board;
                    # project-scoped tickets count only for active (non-archived) projects.
                    if raw_pid and raw_pid not in active_project_ids:
                        continue
                    scope_cols = columns_cache.get(raw_pid)
                    served_status = scope_cols.serve(item.get("status"))
                    column_kind = scope_cols.kind_of(served_status)
                    if _ticket_waits_on_person(
                        item,
                        served_status=served_status,
                        column_kind=column_kind,
                        now_ms=ts_ms,
                    ):
                        tickets_count += 1
        finally:
            conn.rollback()

    return (decisions_count + tickets_count, decisions_count, tickets_count)


@dataclass
class _BusBadgeState:
    last_counts: tuple[int, int, int] | None = None
    revision: int = 0
    projects_watched: bool = False
    board_watched: bool = False
    unsub_projects: Any = None
    unsub_board: Any = None
    publish_lock: threading.Lock = field(default_factory=threading.Lock)


_STATE_LOCK = threading.RLock()
_BUS_STATES: "weakref.WeakKeyDictionary[Any, _BusBadgeState]" = weakref.WeakKeyDictionary()


def _state_for(bus: Any) -> _BusBadgeState:
    state = _BUS_STATES.get(bus)
    if state is None:
        state = _BusBadgeState()
        _BUS_STATES[bus] = state
    return state


def reset_needs_badge_state_for_tests() -> None:
    """Clear tracked per-bus state (test isolation when resetting default_bus)."""
    with _STATE_LOCK:
        for state in list(_BUS_STATES.values()):
            for unsub in (state.unsub_projects, state.unsub_board):
                if callable(unsub):
                    try:
                        unsub()
                    except Exception:
                        pass
        _BUS_STATES.clear()


def _resolve_bus(bus: Any = None) -> Any:
    if bus is not None:
        return bus
    from lens.bus import default_bus

    return default_bus()


def projects_needs_badge_count_sync(
    bus: Any = None,
    *,
    now_ms: int | None = None,
) -> ProjectsNeedsBadgeCountResult:
    """Authoritative single-shot read for mount and reconnect gap resync."""
    target_bus = _resolve_bus(bus)
    with _STATE_LOCK:
        state = _state_for(target_bus)
    with state.publish_lock:
        counts = compute_projects_needs_badge_sync(now_ms=now_ms)
        with _STATE_LOCK:
            if state.last_counts != counts:
                state.last_counts = counts
                state.revision += 1
            revision = state.revision
    total, decisions, tickets = counts
    return ProjectsNeedsBadgeCountResult(
        count=total,
        decisions=decisions,
        tickets=tickets,
        revision=revision,
    )


async def projects_needs_badge_count_impl(
    _body: ProjectsNeedsBadgeCountArgs,
    _app_handle: "AppHandle",
) -> ProjectsNeedsBadgeCountResult:
    from lens.stores.blocking import run_blocking

    return await run_blocking(projects_needs_badge_count_sync)


def publish_needs_badge_if_changed(
    bus: Any = None,
    *,
    now_ms: int | None = None,
) -> bool:
    """Recompute the badge count and publish ``needs_badge.changed`` ONLY if changed."""
    target_bus = _resolve_bus(bus)
    with _STATE_LOCK:
        state = _state_for(target_bus)
    with state.publish_lock:
        counts = compute_projects_needs_badge_sync(now_ms=now_ms)
        with _STATE_LOCK:
            if state.last_counts == counts:
                return False
            state.last_counts = counts
            state.revision += 1
            revision = state.revision
        total, decisions, tickets = counts
        publish_core(
            NEEDS_BADGE_LANE,
            NEEDS_BADGE_EVENT,
            {
                "id": NEEDS_BADGE_KEY,
                "count": total,
                "decisions": decisions,
                "tickets": tickets,
                "revision": revision,
            },
            by="lens.projects",
            lane_bus=target_bus,
        )
        return True


def _board_event_affects_badge(envelope: Any) -> bool:
    ev_type = getattr(envelope, "type", "")
    if ev_type == board_lane.THREAD_CHANGED:
        return False
    if ev_type == board_lane.BOARD_CHANGED:
        key = getattr(envelope, "key", "")
        if isinstance(key, str) and key.startswith("jira:"):
            return False
        payload = getattr(envelope, "payload", None)
        if isinstance(payload, dict):
            if payload.get("jira") is True:
                return False
            if payload.get("kind") in _NON_BADGE_BOARD_KINDS or payload.get("kind") == "jira":
                return False
    return True


def _project_event_affects_badge(envelope: Any) -> bool:
    return getattr(envelope, "type", "") == "project.changed"


def install_needs_badge_board_watcher(bus: Any = None) -> bool:
    """Subscribe to ``lens.action-board/items`` (idempotent per bus) to push count changes."""
    target_bus = _resolve_bus(bus)
    with _STATE_LOCK:
        state = _state_for(target_bus)
        if state.board_watched:
            return True
        if target_bus.registry.lane(board_lane.LANE) is None:
            return False

    def _on_board_event(envelope: Any) -> None:
        if not _board_event_affects_badge(envelope):
            return
        try:
            publish_needs_badge_if_changed(bus=target_bus)
        except Exception:
            logger.debug("needs_badge board watcher refresh failed", exc_info=True)

    try:
        unsub, _ack = target_bus.subscribe(
            "lens.core",
            board_lane.LANE,
            _on_board_event,
            live_only=True,
        )
    except Exception:
        logger.debug("needs_badge board watcher subscribe failed", exc_info=True)
        return False

    with _STATE_LOCK:
        state = _state_for(target_bus)
        if state.board_watched:
            try:
                unsub()
            except Exception:
                pass
            return True
        state.board_watched = True
        state.unsub_board = unsub
    return True


def install_needs_badge_publisher(bus: Any = None) -> None:
    """Attach event-driven watchers on ``lens.core/projects`` and ``lens.action-board/items``."""
    target_bus = _resolve_bus(bus)
    should_watch_projects = False
    with _STATE_LOCK:
        state = _state_for(target_bus)
        if not state.projects_watched and target_bus.registry.lane(PROJECTS_LANE) is not None:
            should_watch_projects = True

    if should_watch_projects:
        def _on_project_event(envelope: Any) -> None:
            if not _project_event_affects_badge(envelope):
                return
            try:
                publish_needs_badge_if_changed(bus=target_bus)
            except Exception:
                logger.debug("needs_badge projects watcher refresh failed", exc_info=True)

        try:
            unsub, _ack = target_bus.subscribe(
                "lens.core",
                PROJECTS_LANE,
                _on_project_event,
                live_only=True,
            )
            with _STATE_LOCK:
                state = _state_for(target_bus)
                if state.projects_watched:
                    try:
                        unsub()
                    except Exception:
                        pass
                else:
                    state.projects_watched = True
                    state.unsub_projects = unsub
        except Exception:
            logger.debug("needs_badge projects watcher subscribe failed", exc_info=True)

    install_needs_badge_board_watcher(target_bus)
