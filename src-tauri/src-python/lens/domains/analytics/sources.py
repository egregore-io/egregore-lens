"""Bounded, read-only SQLite data readers for Lens unified analytics (T-1631).

Every query reads strictly counts, timestamps, status transitions, and opaque
identifiers — NEVER prompt text, response bodies, message content, or secrets.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import math
import os
from pathlib import Path
import re
import sqlite3
from typing import Any

from lens.domains.logs.nexus.source import resolve_nexus_logs_db_path
from lens.domains.projects.action_items import _read_connection

MAX_USAGE_EVENTS = 50_000
MAX_PACT_TURNS = 50_000
MAX_PACT_EPISODES = 10_000
MAX_PACT_DBS = 128
MAX_PACT_SCAN_DEPTH = 5
MAX_BOARD_TICKETS = 10_000

_TICKET_REF_RE = re.compile(r"\bT-[1-9][0-9]{0,7}\b", re.IGNORECASE)
_SOME_INT_RE = re.compile(r"^Some\(\s*(-?\d+)\s*\)$")
_STATUS_ARROW_RE = re.compile(r"(?:→|->)\s*([A-Za-z_ -]+)$")


def _to_ms(value: Any) -> int | None:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or value <= 0:
        return None
    return round(value if value >= 1e11 else value * 1000)


def _parse_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and math.isfinite(value):
        return int(value)
    if isinstance(value, str):
        s = value.strip()
        if not s or s == "None":
            return None
        if s.lstrip("-").isdigit():
            return int(s)
        m = _SOME_INT_RE.match(s)
        if m:
            return int(m.group(1))
    return None


def _clean_str(value: Any, max_len: int = 128) -> str | None:
    if not isinstance(value, str):
        return None
    s = value.strip()
    if not s or s == "None" or len(s) > max_len:
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in s):
        return None
    return s


def _normalize_status_label(raw: str | None) -> str | None:
    if not raw:
        return None
    norm = re.sub(r"[\s-]+", "_", raw.strip().lower())
    aliases = {
        "in_progress": "in_progress",
        "inprogress": "in_progress",
        "doing": "in_progress",
        "active": "in_progress",
        "in_review": "in_review",
        "inreview": "in_review",
        "review": "in_review",
        "done": "done",
        "completed": "done",
        "closed": "done",
        "todo": "todo",
        "backlog": "backlog",
        "blocked": "blocked",
        "cancelled": "cancelled",
        "canceled": "cancelled",
    }
    return aliases.get(norm, norm or None)


def _open_readonly(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2.0)
    conn.row_factory = sqlite3.Row
    return conn


def resolve_pact_memory_index_root() -> Path:
    explicit = os.environ.get("NEXUS_MEMORY_INDEX_DIR", "").strip()
    if explicit:
        return Path(explicit).expanduser()
    xdg_state = os.environ.get("XDG_STATE_HOME", "").strip()
    if xdg_state:
        return Path(xdg_state).expanduser() / "nexus" / "pact-memory-index"
    return Path.home() / ".local" / "state" / "nexus" / "pact-memory-index"


def resolve_pact_memory_db_path() -> Path:
    return resolve_pact_memory_index_root() / "memory.sqlite"


def _discover_pact_db_files(target: Path) -> list[Path]:
    """Return bounded list of non-symlink `memory.sqlite` files under `target`.

    Supports both a direct `.sqlite` file path and the live `pact-vector-search`
    nested root layout `<root>/<agent>/<recording>/<space_fingerprint>/memory.sqlite`.
    """
    if target.is_symlink() or not target.exists():
        return []
    if target.is_file():
        return [target]
    if not target.is_dir():
        return []

    found: list[Path] = []
    stack: list[tuple[Path, int]] = [(target, 0)]
    while stack and len(found) < MAX_PACT_DBS:
        cur, depth = stack.pop()
        try:
            entries = sorted(cur.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for entry in entries:
            if len(found) >= MAX_PACT_DBS:
                break
            if entry.is_symlink():
                continue
            if entry.is_file() and entry.name == "memory.sqlite":
                found.append(entry)
            elif entry.is_dir() and depth < MAX_PACT_SCAN_DEPTH:
                stack.append((entry, depth + 1))
    return found


@dataclass(slots=True)
class RawUsageEvent:
    id: str
    ts_ms: int
    agent_id: str
    session_id: str | None
    provider: str | None
    harness: str | None
    account_ref: str | None
    model: str | None
    status: int | None
    latency_ms: int | None
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    cache_creation_tokens: int


@dataclass(slots=True)
class PactEpisodeSpan:
    episode_id: str
    identity_id: str
    session_ids: set[str]
    started_at_ms: int
    ended_at_ms: int
    turn_count: int
    ticket_refs: list[str]
    project: str | None


@dataclass(slots=True)
class PactTurnStamp:
    session_id: str
    who_name: str
    timestamp_ms: int
    ticket_refs: list[str]
    project: str | None
    model: str | None


@dataclass(slots=True)
class TicketInterval:
    ticket_ref: str
    ticket_id: str
    project_id: str | None
    agent_key: str
    start_ms: int
    end_ms: int
    in_review: bool


@dataclass(slots=True)
class TicketReviewRecord:
    ticket_ref: str
    ticket_id: str
    verdict: str  # "passed" | "held" | "in_review"
    author: str
    at_ms: int


@dataclass(slots=True)
class BoardTicketMeta:
    ticket_id: str
    ticket_ref: str
    title: str
    project_id: str | None
    project_name: str | None
    status: str | None
    assignee_id: str | None
    created_at_ms: int | None
    first_started_at_ms: int | None
    completed_at_ms: int | None
    review_events: list[TicketReviewRecord] = field(default_factory=list)


@dataclass(slots=True)
class AgentDirectoryEntry:
    agent_id: str
    display_name: str
    aliases: set[str] = field(default_factory=set)
    role: str | None = None
    project_ids: list[str] = field(default_factory=list)


@dataclass(slots=True)
class BoardContext:
    available: bool
    projects: dict[str, str] = field(default_factory=dict)  # project_id -> name
    agents: dict[str, AgentDirectoryEntry] = field(default_factory=dict)  # canonical_id -> entry
    alias_to_agent_id: dict[str, str] = field(default_factory=dict)  # lower alias -> canonical_id
    tickets_by_ref: dict[str, BoardTicketMeta] = field(default_factory=dict)
    tickets_by_id: dict[str, BoardTicketMeta] = field(default_factory=dict)
    intervals: list[TicketInterval] = field(default_factory=list)


def read_proxy_usage_events(
    *,
    since_ms: int,
    until_ms: int,
    logs_db_path: Path | None = None,
    limit: int = MAX_USAGE_EVENTS,
) -> tuple[list[RawUsageEvent], bool, bool]:
    """Read `proxy.usage.observed` events from Nexus `logs.db`.

    Returns `(events, db_available, truncated)`.
    """
    path = logs_db_path if logs_db_path is not None else resolve_nexus_logs_db_path()
    if path.is_symlink() or not path.is_file():
        return [], False, False

    cap = max(1, min(limit, MAX_USAGE_EVENTS))
    events: list[RawUsageEvent] = []
    truncated = False
    try:
        conn = _open_readonly(path)
    except Exception:
        return [], False, False

    try:
        rows = conn.execute(
            """
            SELECT id, ts_ms, agent, session_id, duration_ms, data_json
              FROM log_events
             WHERE event = 'proxy.usage.observed'
               AND ts_ms >= ?
               AND ts_ms <= ?
             ORDER BY ts_ms ASC, id ASC
             LIMIT ?
            """,
            (since_ms, until_ms, cap + 1),
        ).fetchall()
    except Exception:
        return [], True, False
    finally:
        conn.close()

    if len(rows) > cap:
        truncated = True
        rows = rows[:cap]

    for row in rows:
        data_raw = row["data_json"]
        data: dict[str, Any] = {}
        if isinstance(data_raw, str) and data_raw.strip():
            try:
                parsed = json.loads(data_raw)
                if isinstance(parsed, dict):
                    data = parsed
            except Exception:
                data = {}

        agent_id = (
            _clean_str(row["agent"])
            or _clean_str(data.get("agent_id"))
            or _clean_str(data.get("agentId"))
            or _clean_str(row["session_id"])
            or "unknown"
        )
        session_id = _clean_str(row["session_id"]) or _clean_str(data.get("session_id"))
        latency_ms = _parse_int(row["duration_ms"])
        if latency_ms is None:
            latency_ms = _parse_int(data.get("latency_ms"))
        if latency_ms is not None and latency_ms < 0:
            latency_ms = None

        status = _parse_int(data.get("status"))
        input_tokens = max(0, _parse_int(data.get("input_tokens")) or 0)
        output_tokens = max(0, _parse_int(data.get("output_tokens")) or 0)
        cache_read_tokens = max(0, _parse_int(data.get("cache_read_tokens")) or 0)
        cache_creation_tokens = max(0, _parse_int(data.get("cache_creation_tokens")) or 0)

        events.append(
            RawUsageEvent(
                id=f"nexus-usage:{row['id']}",
                ts_ms=int(row["ts_ms"]),
                agent_id=agent_id,
                session_id=session_id,
                provider=_clean_str(data.get("provider"), 64),
                harness=_clean_str(data.get("harness"), 64),
                account_ref=_clean_str(data.get("account_ref"), 128),
                model=_clean_str(data.get("model"), 128),
                status=status,
                latency_ms=latency_ms,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                cache_read_tokens=cache_read_tokens,
                cache_creation_tokens=cache_creation_tokens,
            )
        )
    return events, True, truncated


def _extract_ticket_refs(raw: str | None) -> list[str]:
    if not raw:
        return []
    seen: list[str] = []
    for match in _TICKET_REF_RE.findall(raw):
        ref = match.upper()
        if ref not in seen:
            seen.append(ref)
    return seen


def read_pact_activity(
    *,
    since_ms: int,
    until_ms: int,
    pact_db_path: Path | None = None,
) -> tuple[list[PactEpisodeSpan], list[PactTurnStamp], bool]:
    """Read PACT episode spans and turn timestamps (strictly IDs/timestamps/ticket_refs, never text)."""
    target = pact_db_path if pact_db_path is not None else resolve_pact_memory_index_root()
    db_files = _discover_pact_db_files(target)
    if not db_files:
        return [], [], False

    episodes: list[PactEpisodeSpan] = []
    seen_episodes: set[str] = set()
    turns: list[PactTurnStamp] = []
    any_opened = False

    for path in db_files:
        if len(episodes) >= MAX_PACT_EPISODES and len(turns) >= MAX_PACT_TURNS:
            break
        try:
            conn = _open_readonly(path)
        except Exception:
            continue
        any_opened = True
        try:
            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            }
            if "memory_records" in tables and len(turns) < MAX_PACT_TURNS:
                remaining_turns = MAX_PACT_TURNS - len(turns)
                rec_rows = conn.execute(
                    """
                    SELECT session_id, who_name, timestamp_ms, ticket_refs, project, model
                      FROM memory_records
                     WHERE timestamp_ms IS NOT NULL
                       AND timestamp_ms >= ?
                       AND timestamp_ms <= ?
                     ORDER BY timestamp_ms ASC, seq ASC
                     LIMIT ?
                    """,
                    (since_ms - 3_600_000, until_ms + 3_600_000, remaining_turns),
                ).fetchall()
                for r in rec_rows:
                    ts = _parse_int(r["timestamp_ms"])
                    if ts is None:
                        continue
                    turns.append(
                        PactTurnStamp(
                            session_id=_clean_str(r["session_id"]) or "",
                            who_name=_clean_str(r["who_name"]) or "",
                            timestamp_ms=ts,
                            ticket_refs=_extract_ticket_refs(r["ticket_refs"]),
                            project=_clean_str(r["project"]),
                            model=_clean_str(r["model"]),
                        )
                    )

            if "memory_episodes" in tables and len(episodes) < MAX_PACT_EPISODES:
                remaining_eps = MAX_PACT_EPISODES - len(episodes)
                ep_rows = conn.execute(
                    """
                    SELECT episode_id, identity_id, started_at_ms, ended_at_ms,
                           turn_count, about_json
                      FROM memory_episodes
                     WHERE started_at_ms IS NOT NULL
                       AND started_at_ms <= ?
                       AND COALESCE(ended_at_ms, started_at_ms) >= ?
                     ORDER BY started_at_ms ASC
                     LIMIT ?
                    """,
                    (until_ms + 3_600_000, since_ms - 3_600_000, remaining_eps),
                ).fetchall()

                ep_sessions: dict[str, set[str]] = {}
                if "episode_nodes" in tables and "memory_records" in tables and ep_rows:
                    ep_ids = [str(r["episode_id"]) for r in ep_rows]
                    for offset in range(0, len(ep_ids), 400):
                        batch = ep_ids[offset : offset + 400]
                        marks = ",".join("?" for _ in batch)
                        s_rows = conn.execute(
                            f"""
                            SELECT DISTINCT en.episode_id, mr.session_id
                              FROM episode_nodes en
                              JOIN memory_records mr ON mr.node_id = en.node_id
                             WHERE en.episode_id IN ({marks})
                               AND mr.session_id != ''
                            """,
                            batch,
                        ).fetchall()
                        for sr in s_rows:
                            ep_sessions.setdefault(str(sr["episode_id"]), set()).add(
                                str(sr["session_id"])
                            )

                for r in ep_rows:
                    ep_id = _clean_str(r["episode_id"])
                    start = _parse_int(r["started_at_ms"])
                    if not ep_id or start is None or ep_id in seen_episodes:
                        continue
                    seen_episodes.add(ep_id)
                    end = _parse_int(r["ended_at_ms"]) or start
                    about_raw = r["about_json"] if isinstance(r["about_json"], str) else "{}"
                    tickets: list[str] = []
                    project: str | None = None
                    try:
                        about = json.loads(about_raw)
                        if isinstance(about, dict):
                            raw_tickets = about.get("ticket_refs") or about.get("tickets") or []
                            if isinstance(raw_tickets, list):
                                for item in raw_tickets:
                                    for ref in _extract_ticket_refs(str(item)):
                                        if ref not in tickets:
                                            tickets.append(ref)
                            elif isinstance(raw_tickets, str):
                                tickets.extend(_extract_ticket_refs(raw_tickets))
                            if not tickets:
                                tickets = _extract_ticket_refs(about_raw)
                            project = _clean_str(about.get("project"))
                    except Exception:
                        tickets = _extract_ticket_refs(about_raw)

                    episodes.append(
                        PactEpisodeSpan(
                            episode_id=ep_id,
                            identity_id=_clean_str(r["identity_id"]) or "",
                            session_ids=ep_sessions.get(ep_id, set()),
                            started_at_ms=start,
                            ended_at_ms=max(start, end),
                            turn_count=max(0, _parse_int(r["turn_count"]) or 0),
                            ticket_refs=tickets,
                            project=project,
                        )
                    )
        except Exception:
            continue
        finally:
            conn.close()

    turns.sort(key=lambda t: t.timestamp_ms)
    episodes.sort(key=lambda e: e.started_at_ms)
    return episodes, turns, any_opened


def read_board_context(
    *,
    now_ms: int,
    board_db_path: Path | None = None,
) -> BoardContext:
    """Read Lens projects, agent links/roles, tickets, active intervals, and review rounds."""
    ctx = BoardContext(available=False)
    conn: sqlite3.Connection | None = None
    close_direct = False
    try:
        if board_db_path is not None:
            if board_db_path.is_symlink() or not board_db_path.is_file():
                return ctx
            conn = _open_readonly(board_db_path)
            close_direct = True
            _populate_board_context(conn, ctx, now_ms)
        else:
            with _read_connection() as managed_conn:
                managed_conn.row_factory = sqlite3.Row
                _populate_board_context(managed_conn, ctx, now_ms)
        ctx.available = True
    except Exception:
        return ctx
    finally:
        if close_direct and conn is not None:
            conn.close()
    return ctx


def _register_agent(
    ctx: BoardContext,
    agent_id: str,
    display_name: str | None = None,
    role: str | None = None,
    project_id: str | None = None,
) -> AgentDirectoryEntry:
    canonical = agent_id.strip()
    entry = ctx.agents.get(canonical)
    if entry is None:
        entry = AgentDirectoryEntry(
            agent_id=canonical,
            display_name=(display_name or canonical).strip(),
        )
        ctx.agents[canonical] = entry
    elif display_name and display_name.strip() and entry.display_name == entry.agent_id:
        entry.display_name = display_name.strip()

    if role and role.strip() and not entry.role:
        entry.role = role.strip()
    if project_id and project_id.strip() and project_id not in entry.project_ids:
        entry.project_ids.append(project_id.strip())

    for alias in (canonical, entry.display_name, display_name or ""):
        key = alias.strip().lower()
        if key:
            entry.aliases.add(key)
            ctx.alias_to_agent_id.setdefault(key, canonical)
    return entry


def _populate_board_context(conn: sqlite3.Connection, ctx: BoardContext, now_ms: int) -> None:
    tables = {
        row[0]
        for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }

    if "projects" in tables:
        for row in conn.execute("SELECT id, name FROM projects").fetchall():
            pid = _clean_str(row["id"])
            pname = _clean_str(row["name"], 200) or pid
            if pid and pname:
                ctx.projects[pid] = pname

    if "project_runtime_links" in tables:
        cols = {
            row[1]
            for row in conn.execute("PRAGMA table_info(project_runtime_links)").fetchall()
        }
        has_role = "role" in cols
        has_meta = "metadata_json" in cols
        role_expr = "role" if has_role else "NULL AS role"
        meta_expr = "metadata_json" if has_meta else "NULL AS metadata_json"
        for row in conn.execute(
            f"SELECT project_id, kind, target_id, {role_expr}, {meta_expr} FROM project_runtime_links"
        ).fetchall():
            kind = str(row["kind"] or "").lower()
            if kind and "agent" not in kind:
                continue
            target_id = _clean_str(row["target_id"])
            if not target_id:
                continue
            label = None
            meta_role = None
            if isinstance(row["metadata_json"], str) and row["metadata_json"].strip():
                try:
                    meta = json.loads(row["metadata_json"])
                    if isinstance(meta, dict):
                        label = (
                            _clean_str(meta.get("label"))
                            or _clean_str(meta.get("name"))
                            or _clean_str(meta.get("handle"))
                        )
                        meta_role = _clean_str(meta.get("jobRole")) or _clean_str(meta.get("role"))
                except Exception:
                    pass
            role = meta_role or _clean_str(row["role"])
            _register_agent(
                ctx,
                target_id,
                display_name=label,
                role=role,
                project_id=_clean_str(row["project_id"]),
            )

    if "action_items" not in tables:
        return

    has_board_items = "board_items" in tables
    if has_board_items:
        ticket_rows = conn.execute(
            """
            SELECT a.id,
                   'T-' || a.ref_number AS ref,
                   a.title,
                   COALESCE(NULLIF(b.project_id, ''), a.project_id) AS project_id,
                   COALESCE(NULLIF(b.status, ''), a.status) AS status,
                   COALESCE(NULLIF(b.owner, ''), json_extract(a.assignee_json, '$.id')) AS assignee_id,
                   a.created_at,
                   a.completed_at
              FROM action_items a
              LEFT JOIN board_items b ON b.id = a.id
             WHERE a.ref_number IS NOT NULL
             ORDER BY a.created_at DESC
             LIMIT ?
            """,
            (MAX_BOARD_TICKETS,),
        ).fetchall()
    else:
        ticket_rows = conn.execute(
            """
            SELECT id,
                   'T-' || ref_number AS ref,
                   title,
                   project_id,
                   status,
                   json_extract(assignee_json, '$.id') AS assignee_id,
                   created_at,
                   completed_at
              FROM action_items
             WHERE ref_number IS NOT NULL
             ORDER BY created_at DESC
             LIMIT ?
            """,
            (MAX_BOARD_TICKETS,),
        ).fetchall()

    for r in ticket_rows:
        tid = _clean_str(r["id"])
        ref = _clean_str(r["ref"])
        if not tid or not ref:
            continue
        ref = ref.upper()
        pid = _clean_str(r["project_id"])
        assignee = _clean_str(r["assignee_id"])
        meta = BoardTicketMeta(
            ticket_id=tid,
            ticket_ref=ref,
            title=str(r["title"] or "")[:240],
            project_id=pid,
            project_name=ctx.projects.get(pid) if pid else None,
            status=_normalize_status_label(_clean_str(r["status"])),
            assignee_id=assignee,
            created_at_ms=_to_ms(r["created_at"]),
            first_started_at_ms=None,
            completed_at_ms=_to_ms(r["completed_at"]),
        )
        ctx.tickets_by_ref[ref] = meta
        ctx.tickets_by_id[tid] = meta

    if "action_item_updates" not in tables or not ctx.tickets_by_id:
        return

    update_rows = conn.execute(
        """
        SELECT item_id, kind, body, author, created_at
          FROM action_item_updates
         ORDER BY created_at ASC, id ASC
        """
    ).fetchall()

    updates_by_item: dict[str, list[sqlite3.Row]] = {}
    for row in update_rows:
        iid = str(row["item_id"] or "")
        if iid in ctx.tickets_by_id:
            updates_by_item.setdefault(iid, []).append(row)

    for iid, rows in updates_by_item.items():
        ticket = ctx.tickets_by_id[iid]
        active_start: int | None = None
        active_agent: str | None = None
        active_in_review = False

        def close_interval(end_ms: int) -> None:
            nonlocal active_start, active_agent, active_in_review
            if active_start is not None and active_agent and end_ms >= active_start:
                ctx.intervals.append(
                    TicketInterval(
                        ticket_ref=ticket.ticket_ref,
                        ticket_id=ticket.ticket_id,
                        project_id=ticket.project_id,
                        agent_key=active_agent,
                        start_ms=active_start,
                        end_ms=end_ms,
                        in_review=active_in_review,
                    )
                )
            active_start = None
            active_agent = None
            active_in_review = False

        for row in rows:
            at = _to_ms(row["created_at"])
            if at is None:
                continue
            kind = str(row["kind"] or "").strip().lower()
            body = str(row["body"] or "").strip()
            author = _clean_str(row["author"]) or ticket.assignee_id or ""

            if kind in ("passed", "held"):
                ticket.review_events.append(
                    TicketReviewRecord(
                        ticket_ref=ticket.ticket_ref,
                        ticket_id=ticket.ticket_id,
                        verdict=kind,
                        author=author or "reviewer",
                        at_ms=at,
                    )
                )
                # Attribute short review window for the reviewer leading up to their verdict
                if author:
                    review_start = active_start if (active_in_review and active_start is not None) else max(0, at - 900_000)
                    ctx.intervals.append(
                        TicketInterval(
                            ticket_ref=ticket.ticket_ref,
                            ticket_id=ticket.ticket_id,
                            project_id=ticket.project_id,
                            agent_key=author,
                            start_ms=review_start,
                            end_ms=at,
                            in_review=True,
                        )
                    )
                # End any open review interval so post-hold rework is not misattributed as review
                close_interval(at)
                continue

            if kind == "sent_to_review":
                ticket.review_events.append(
                    TicketReviewRecord(
                        ticket_ref=ticket.ticket_ref,
                        ticket_id=ticket.ticket_id,
                        verdict="in_review",
                        author=author or ticket.assignee_id or "agent",
                        at_ms=at,
                    )
                )
                close_interval(at)
                active_start = at
                active_agent = ticket.assignee_id or author
                active_in_review = True
                continue

            if kind in ("shipped", "blocked"):
                if kind == "shipped" and ticket.completed_at_ms is None:
                    ticket.completed_at_ms = at
                close_interval(at)
                continue

            if kind == "started":
                if ticket.first_started_at_ms is None or at < ticket.first_started_at_ms:
                    ticket.first_started_at_ms = at
                close_interval(at)
                active_start = at
                active_agent = author or ticket.assignee_id
                active_in_review = False
                continue

            if kind == "status_change":
                match = _STATUS_ARROW_RE.search(body)
                to_status = _normalize_status_label(match.group(1) if match else body)
                if to_status == "in_progress":
                    if ticket.first_started_at_ms is None or at < ticket.first_started_at_ms:
                        ticket.first_started_at_ms = at
                    close_interval(at)
                    active_start = at
                    active_agent = author or ticket.assignee_id
                    active_in_review = False
                elif to_status == "in_review":
                    ticket.review_events.append(
                        TicketReviewRecord(
                            ticket_ref=ticket.ticket_ref,
                            ticket_id=ticket.ticket_id,
                            verdict="in_review",
                            author=author or ticket.assignee_id or "agent",
                            at_ms=at,
                        )
                    )
                    close_interval(at)
                    active_start = at
                    active_agent = ticket.assignee_id or author
                    active_in_review = True
                elif to_status in ("done", "todo", "backlog", "blocked", "cancelled"):
                    if to_status == "done" and ticket.completed_at_ms is None:
                        ticket.completed_at_ms = at
                    close_interval(at)

        if active_start is not None and active_agent:
            end_bound = ticket.completed_at_ms if ticket.status == "done" and ticket.completed_at_ms else now_ms
            close_interval(max(active_start, end_bound))
