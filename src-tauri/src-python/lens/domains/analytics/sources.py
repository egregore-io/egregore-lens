"""Bounded, read-only SQLite data readers for Lens unified analytics (T-1631).

Every query reads strictly counts, timestamps, status transitions, and opaque
identifiers — NEVER prompt text, response bodies, message content, or secrets.
"""

from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import OrderedDict
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone as dt_timezone
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import threading
from typing import Any

from lens.domains.analytics.cache import (
    CachedPactBlob,
    read_pact_cache_batch,
    write_pact_cache_batch,
)
from lens.domains.analytics.schemas import UsageSource
from lens.domains.logs.nexus.source import resolve_nexus_logs_db_path
from lens.domains.projects.action_items import _read_connection

MAX_USAGE_EVENTS = 50_000
MAX_PACT_TURNS = 50_000
MAX_PACT_EPISODES = 10_000
MAX_PER_DB_CACHED_TURNS = 5_000
MAX_PER_DB_CACHED_EPISODES = 2_000
MAX_PACT_DELTA_TURNS = 10_000
MAX_PACT_DELTA_EPISODES = 2_000
MAX_PACT_DBS = 128
MAX_PACT_SCAN_DEPTH = 5
MAX_BOARD_TICKETS = 10_000
MAX_PROXY_DELTA_ROWS = 5_000
MAX_PROXY_RAM_CACHE_ENTRIES = 8
MAX_BOARD_RAM_CACHE_ENTRIES = 8

_TICKET_REF_RE = re.compile(r"\bT-[1-9][0-9]{0,7}\b", re.IGNORECASE)
_SOME_INT_RE = re.compile(r"^Some\(\s*(-?\d+)\s*\)$")
_STATUS_ARROW_RE = re.compile(r"(?:→|->)\s*([A-Za-z_ -]+)$")
_CTRL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")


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
    if _CTRL_CHAR_RE.search(s) is not None:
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
    from lens.plugin.data import open_external_sqlite

    conn = open_external_sqlite(
        path,
        caller_plugin="lens.analytics",
        reason="analytics_external_source_read",
        mode="ro",
        timeout=2.0,
    )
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
    source: UsageSource = "proxy"
    agent_name_hint: str | None = None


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
    cache_fp: tuple[Any, ...] | None = None


@dataclass(slots=True)
class _ProxyLogCacheEntry:
    db_m: int
    db_s: int
    wal_m: int
    wal_s: int
    floor_since_ms: int
    max_until_ms: int
    covered_to_tip: bool
    first_log_id: int
    max_log_id: int
    truncated: bool
    events: list[RawUsageEvent]
    ts_list: list[int]


_PROXY_LOG_CACHE_LOCK = threading.Lock()
_PROXY_LOG_CACHE: OrderedDict[str, _ProxyLogCacheEntry] = OrderedDict()


def _parse_proxy_log_row(row: sqlite3.Row) -> RawUsageEvent:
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

    return RawUsageEvent(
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


def _slice_proxy_events(
    events: list[RawUsageEvent],
    ts_list: list[int],
    since_ms: int,
    until_ms: int,
) -> list[RawUsageEvent]:
    lo = bisect_left(ts_list, since_ms)
    hi = bisect_right(ts_list, until_ms)
    return events[lo:hi]


def read_proxy_usage_events(
    *,
    since_ms: int,
    until_ms: int,
    logs_db_path: Path | None = None,
    limit: int = MAX_USAGE_EVENTS,
) -> tuple[list[RawUsageEvent], bool, bool]:
    """Read `proxy.usage.observed` events from Nexus `logs.db`.

    Uses a bounded in-memory append-only tail cache keyed by SQLite file+WAL fingerprint
    and `max_log_id` so steady-state warm refreshes read strictly O(new rows) via PK seek.
    Returns `(events, db_available, truncated)`.
    """
    path = logs_db_path if logs_db_path is not None else resolve_nexus_logs_db_path()
    if path.is_symlink() or not path.is_file():
        return [], False, False

    cap = max(1, min(limit, MAX_USAGE_EVENTS))
    use_cache = cap == MAX_USAGE_EVENTS
    fp = _pact_db_fingerprint(path) if use_cache else None
    cached: _ProxyLogCacheEntry | None = None
    if fp is not None:
        rp, db_m, db_s, wal_m, wal_s, _ = fp
        with _PROXY_LOG_CACHE_LOCK:
            hit = _PROXY_LOG_CACHE.get(rp)
            hit_covers_since = (
                hit is not None
                and hit.floor_since_ms <= since_ms
                and (not hit.truncated or (bool(hit.ts_list) and hit.ts_list[0] <= since_ms))
            )
            if (
                hit is not None
                and hit_covers_since
                and (hit.covered_to_tip or hit.max_until_ms >= until_ms)
                and hit.db_m == db_m
                and hit.db_s == db_s
                and hit.wal_m == wal_m
                and hit.wal_s == wal_s
            ):
                _PROXY_LOG_CACHE.move_to_end(rp)
                return _slice_proxy_events(hit.events, hit.ts_list, since_ms, until_ms), True, hit.truncated
            if (
                hit is not None
                and hit_covers_since
                and hit.covered_to_tip
                and hit.max_log_id > 0
                and db_s >= hit.db_s
            ):
                cached = hit

    try:
        conn = _open_readonly(path)
    except Exception:
        return [], False, False

    try:
        # Append-only WAL delta path: verify earliest & latest cached IDs still exist (catches prune/delete/rotate),
        # then read strictly `id > cached.max_log_id` via INTEGER PRIMARY KEY seek.
        if fp is not None and cached is not None:
            rp, db_m, db_s, wal_m, wal_s, _ = fp
            try:
                can_delta = True
                if cached.first_log_id > 0:
                    f_row = conn.execute(
                        "SELECT id FROM log_events WHERE id = ? AND event = 'proxy.usage.observed'",
                        (cached.first_log_id,),
                    ).fetchone()
                    if f_row is None:
                        can_delta = False
                if can_delta:
                    l_row = conn.execute(
                        "SELECT id FROM log_events WHERE id = ? AND event = 'proxy.usage.observed'",
                        (cached.max_log_id,),
                    ).fetchone()
                    if l_row is None:
                        can_delta = False
                if can_delta:
                    delta_rows = conn.execute(
                        """
                        SELECT id, ts_ms, agent, session_id, duration_ms, data_json
                          FROM log_events
                         WHERE id > ?
                           AND +event = 'proxy.usage.observed'
                           AND ts_ms >= ?
                         ORDER BY id ASC
                         LIMIT ?
                        """,
                        (cached.max_log_id, cached.floor_since_ms, MAX_PROXY_DELTA_ROWS + 1),
                    ).fetchall()
                    if len(delta_rows) <= MAX_PROXY_DELTA_ROWS:
                        last_ts = cached.ts_list[-1] if cached.ts_list else -1
                        monotonic = True
                        new_events: list[RawUsageEvent] = []
                        new_max_id = cached.max_log_id
                        for r in delta_rows:
                            rid = int(r["id"])
                            rts = int(r["ts_ms"])
                            if rts < last_ts:
                                monotonic = False
                            else:
                                last_ts = rts
                            if rid > new_max_id:
                                new_max_id = rid
                            new_events.append(_parse_proxy_log_row(r))
                        merged_events = (
                            cached.events + new_events if new_events else cached.events
                        )
                        if new_events and not monotonic:
                            merged_events.sort(key=lambda e: (e.ts_ms, e.id))
                        merged_trunc = cached.truncated
                        if len(merged_events) > MAX_USAGE_EVENTS:
                            merged_events = merged_events[-MAX_USAGE_EVENTS:]
                            merged_trunc = True
                        if new_events:
                            if monotonic and len(cached.events) + len(new_events) <= MAX_USAGE_EVENTS:
                                merged_ts = cached.ts_list + [e.ts_ms for e in new_events]
                            else:
                                merged_ts = [e.ts_ms for e in merged_events]
                        else:
                            merged_ts = cached.ts_list
                        first_id = cached.first_log_id
                        if merged_events:
                            try:
                                first_id = int(merged_events[0].id.split(":", 1)[1])
                            except Exception:
                                first_id = cached.first_log_id
                        next_floor = (
                            merged_ts[0]
                            if (merged_trunc and merged_ts)
                            else cached.floor_since_ms
                        )
                        updated = _ProxyLogCacheEntry(
                            db_m=db_m,
                            db_s=db_s,
                            wal_m=wal_m,
                            wal_s=wal_s,
                            floor_since_ms=next_floor,
                            max_until_ms=max(until_ms, merged_ts[-1] if merged_ts else until_ms),
                            covered_to_tip=True,
                            first_log_id=first_id,
                            max_log_id=new_max_id,
                            truncated=merged_trunc,
                            events=merged_events,
                            ts_list=merged_ts,
                        )
                        with _PROXY_LOG_CACHE_LOCK:
                            _PROXY_LOG_CACHE[rp] = updated
                            _PROXY_LOG_CACHE.move_to_end(rp)
                            while len(_PROXY_LOG_CACHE) > MAX_PROXY_RAM_CACHE_ENTRIES:
                                _PROXY_LOG_CACHE.popitem(last=False)
                        if not merged_trunc or (bool(merged_ts) and merged_ts[0] <= since_ms):
                            return (
                                _slice_proxy_events(merged_events, merged_ts, since_ms, until_ms),
                                True,
                                merged_trunc,
                            )
            except Exception:
                pass

        # Full newest-first read so if a long window exceeds the per-query raw-event cap,
        # recent days remain intact while older days are served by daily rollups (T-1662).
        floor_since_ms = since_ms - (since_ms % 3_600_000) if (use_cache and since_ms > 0) else since_ms
        query_since = floor_since_ms if use_cache else since_ms
        covered_to_tip = False
        if fp is not None:
            top_row = conn.execute(
                "SELECT ts_ms FROM log_events WHERE event = 'proxy.usage.observed' ORDER BY ts_ms DESC, id DESC LIMIT 1"
            ).fetchone()
            top_ts = int(top_row["ts_ms"]) if top_row is not None else 0
            covered_to_tip = top_ts <= until_ms
        rows = conn.execute(
            """
            SELECT id, ts_ms, agent, session_id, duration_ms, data_json
              FROM log_events
             WHERE event = 'proxy.usage.observed'
               AND ts_ms >= ?
               AND ts_ms <= ?
             ORDER BY ts_ms DESC, id DESC
             LIMIT ?
            """,
            (query_since, until_ms, cap + 1),
        ).fetchall()
    except Exception:
        return [], True, False
    finally:
        conn.close()

    truncated = False
    if len(rows) > cap:
        truncated = True
        rows = rows[:cap]
    rows.reverse()

    events = [_parse_proxy_log_row(row) for row in rows]
    ts_list = [ev.ts_ms for ev in events]

    if fp is not None and covered_to_tip:
        rp, db_m, db_s, wal_m, wal_s, _ = fp
        first_id = int(rows[0]["id"]) if rows else 0
        max_id = max((int(r["id"]) for r in rows), default=0)
        # When truncated at MAX_USAGE_EVENTS, the entry only covers `[ts_list[0] .. tip]`,
        # never `[query_since .. ts_list[0])` — prevents returning `[]` for older historical slices.
        effective_floor = ts_list[0] if (truncated and ts_list) else query_since
        entry = _ProxyLogCacheEntry(
            db_m=db_m,
            db_s=db_s,
            wal_m=wal_m,
            wal_s=wal_s,
            floor_since_ms=effective_floor,
            max_until_ms=max(until_ms, ts_list[-1] if ts_list else until_ms),
            covered_to_tip=True,
            first_log_id=first_id,
            max_log_id=max_id,
            truncated=truncated,
            events=events,
            ts_list=ts_list,
        )
        with _PROXY_LOG_CACHE_LOCK:
            existing = _PROXY_LOG_CACHE.get(rp)
            if (
                existing is None
                or existing.db_m != db_m
                or existing.db_s != db_s
                or existing.wal_m != wal_m
                or existing.wal_s != wal_s
                or entry.floor_since_ms < existing.floor_since_ms
                or (existing.truncated and not entry.truncated)
            ):
                _PROXY_LOG_CACHE[rp] = entry
            _PROXY_LOG_CACHE.move_to_end(rp)
            while len(_PROXY_LOG_CACHE) > MAX_PROXY_RAM_CACHE_ENTRIES:
                _PROXY_LOG_CACHE.popitem(last=False)
        return _slice_proxy_events(events, ts_list, since_ms, until_ms), True, truncated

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


@dataclass(slots=True)
class _PactDbCacheEntry:
    db_m: int
    db_s: int
    wal_m: int
    wal_s: int
    min_ts_ms: int
    last_seq: int
    last_ep_sync_ms: int
    episodes: list[PactEpisodeSpan] | None
    turns: list[PactTurnStamp] | None


_PACT_CACHE_LOCK = threading.Lock()
# Keyed by realpath -> _PactDbCacheEntry supporting exact hits and seq > last_seq WAL delta reads.
_PACT_DB_CACHE: OrderedDict[str, _PactDbCacheEntry] = OrderedDict()
# Merged-output memoization keyed by (target_rp, floor_since_ms, win_lo_hr, win_hi_hr) ->
# (fp_signature, episodes, turns, any_opened) so repeated reads with unchanged DBs skip merging/sorting.
_PACT_MERGED_CACHE: OrderedDict[
    tuple[str, int, int, int],
    tuple[tuple[tuple[str, int, int, int, int, int], ...], list[PactEpisodeSpan], list[PactTurnStamp], bool],
] = OrderedDict()
MAX_PACT_RAM_CACHE_ENTRIES = 64
MAX_PACT_MERGED_CACHE_ENTRIES = 8


def _pact_db_fingerprint(path: Path) -> tuple[str, int, int, int, int, float] | None:
    try:
        rp = os.path.realpath(path)
        st = path.stat()
        db_m = st.st_mtime_ns
        db_s = st.st_size
        latest_mtime = st.st_mtime
        wal_m = 0
        wal_s = 0
        wal = Path(str(path) + "-wal")
        if wal.is_file() and not wal.is_symlink():
            wst = wal.stat()
            wal_m = wst.st_mtime_ns
            wal_s = wst.st_size
            latest_mtime = max(latest_mtime, wst.st_mtime)
        return rp, db_m, db_s, wal_m, wal_s, latest_mtime
    except OSError:
        return None


def _encode_pact_payload(
    episodes: list[PactEpisodeSpan] | None,
    turns: list[PactTurnStamp] | None,
) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if episodes is not None:
        out["e"] = [
            [
                ep.episode_id,
                ep.identity_id,
                sorted(ep.session_ids),
                ep.started_at_ms,
                ep.ended_at_ms,
                ep.turn_count,
                ep.ticket_refs,
                ep.project,
            ]
            for ep in episodes
        ]
    if turns is not None:
        out["t"] = [
            [
                t.session_id,
                t.who_name,
                t.timestamp_ms,
                t.ticket_refs,
                t.project,
                t.model,
            ]
            for t in turns
        ]
    return out


def _decode_pact_payload(
    payload: dict[str, Any],
) -> tuple[list[PactEpisodeSpan] | None, list[PactTurnStamp] | None]:
    episodes: list[PactEpisodeSpan] | None = None
    if isinstance(payload.get("e"), list):
        episodes = []
        for item in payload["e"]:
            if not isinstance(item, list) or len(item) < 8:
                continue
            episodes.append(
                PactEpisodeSpan(
                    episode_id=str(item[0]),
                    identity_id=str(item[1]),
                    session_ids=set(item[2]) if isinstance(item[2], list) else set(),
                    started_at_ms=int(item[3]),
                    ended_at_ms=int(item[4]),
                    turn_count=int(item[5]),
                    ticket_refs=list(item[6]) if isinstance(item[6], list) else [],
                    project=item[7] if isinstance(item[7], str) else None,
                )
            )
    turns: list[PactTurnStamp] | None = None
    if isinstance(payload.get("t"), list):
        turns = []
        for item in payload["t"]:
            if not isinstance(item, list) or len(item) < 6:
                continue
            turns.append(
                PactTurnStamp(
                    session_id=str(item[0]),
                    who_name=str(item[1]),
                    timestamp_ms=int(item[2]),
                    ticket_refs=list(item[3]) if isinstance(item[3], list) else [],
                    project=item[4] if isinstance(item[4], str) else None,
                    model=item[5] if isinstance(item[5], str) else None,
                )
            )
    return episodes, turns


def _utc_days_between(lo_ms: int, hi_ms: int, *, max_days: int = 120) -> list[str] | None:
    d0 = datetime.fromtimestamp(max(0, lo_ms) / 1000.0, dt_timezone.utc).date()
    d1 = datetime.fromtimestamp(max(0, hi_ms) / 1000.0, dt_timezone.utc).date()
    span = (d1 - d0).days + 1
    if span <= 0 or span > max_days:
        return None
    return [(d0 + timedelta(days=i)).strftime("%Y-%m-%d") for i in range(span)]


def _hydrate_episode_rows(
    conn: sqlite3.Connection,
    tables: set[str],
    ep_rows: list[sqlite3.Row],
) -> list[PactEpisodeSpan]:
    if not ep_rows:
        return []
    ep_sessions: dict[str, set[str]] = {}
    if "episode_nodes" in tables and "memory_records" in tables:
        en_cols = {
            str(row[1])
            for row in conn.execute("PRAGMA table_info(episode_nodes)").fetchall()
        }
        has_record_seq = "record_seq" in en_cols
        ep_ids = [str(r["episode_id"]) for r in ep_rows]
        for offset in range(0, len(ep_ids), 400):
            batch = ep_ids[offset : offset + 400]
            marks = ",".join("?" for _ in batch)
            if has_record_seq:
                # Lookup first & last node per episode via idx_episode_nodes_ep
                # instead of joining every node of multi-hundred-turn episodes.
                s_rows = conn.execute(
                    f"""
                    SELECT DISTINCT en.episode_id, mr.session_id
                      FROM (
                          SELECT episode_id, MIN(record_seq) AS s1, MAX(record_seq) AS s2
                            FROM episode_nodes
                           WHERE episode_id IN ({marks})
                           GROUP BY episode_id
                      ) bounds
                      JOIN episode_nodes en
                        ON en.episode_id = bounds.episode_id
                       AND en.record_seq IN (bounds.s1, bounds.s2)
                      JOIN memory_records mr ON mr.node_id = en.node_id
                     WHERE mr.session_id != ''
                    """,
                    batch,
                ).fetchall()
            else:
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

    episodes: list[PactEpisodeSpan] = []
    seen_episodes: set[str] = set()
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
    return episodes


def _read_pact_top_seq(conn: sqlite3.Connection, until_ms: int) -> int:
    """Return `MAX(seq)` if safe as an incremental watermark for `until_ms`, else 0."""
    top_row = conn.execute(
        "SELECT seq, timestamp_ms FROM memory_records ORDER BY seq DESC LIMIT 1"
    ).fetchone()
    if top_row is None:
        return 0
    top_seq = _parse_int(top_row["seq"]) or 0
    top_ts = _parse_int(top_row["timestamp_ms"])
    if top_seq <= 0:
        return 0
    if top_ts is not None and top_ts > until_ms + 3_600_000:
        return 0
    return top_seq


def _read_single_pact_db(
    path: Path,
    *,
    since_ms: int,
    until_ms: int,
    since_day_utc: str,
    until_day_utc: str,
    day_list_utc: list[str] | None,
    max_turns: int,
    max_episodes: int,
) -> tuple[list[PactEpisodeSpan], list[PactTurnStamp], bool, bool, bool, int]:
    """Read one PACT DB newest-first; returns `(episodes, turns, opened, ep_capped, turns_capped, last_seq)`."""
    try:
        conn = _open_readonly(path)
    except Exception:
        return [], [], False, False, False, 0

    episodes: list[PactEpisodeSpan] = []
    turns: list[PactTurnStamp] = []
    ep_capped = False
    turns_capped = False
    last_seq = 0
    try:
        tables = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        if "memory_records" in tables and max_turns > 0:
            rec_cols = {
                str(row[1])
                for row in conn.execute("PRAGMA table_info(memory_records)").fetchall()
            }
            has_seq = "seq" in rec_cols
            if has_seq:
                last_seq = _read_pact_top_seq(conn, until_ms)
            use_day_index = False
            if "day_utc" in rec_cols:
                sample = conn.execute(
                    "SELECT day_utc FROM memory_records LIMIT 1"
                ).fetchone()
                if (
                    sample is not None
                    and isinstance(sample[0], str)
                    and len(sample[0]) == 10
                    and sample[0][4] == "-"
                ):
                    use_day_index = True
            if use_day_index and day_list_utc:
                # Equality IN() on day_utc lets SQLite seek both columns of
                # idx_records_day_utc(day_utc, timestamp_ms DESC) directly;
                # deterministic newest-first ordering guarantees capped windows keep latest turns.
                dmarks = ",".join("?" for _ in day_list_utc)
                rec_rows = conn.execute(
                    f"""
                    SELECT session_id, who_name, timestamp_ms, ticket_refs, project, model
                      FROM memory_records
                     WHERE day_utc IN ({dmarks})
                       AND timestamp_ms IS NOT NULL
                       AND timestamp_ms >= ?
                       AND timestamp_ms <= ?
                     ORDER BY day_utc DESC, timestamp_ms DESC
                     LIMIT ?
                    """,
                    (
                        *day_list_utc,
                        since_ms - 3_600_000,
                        until_ms + 3_600_000,
                        max_turns + 1,
                    ),
                ).fetchall()
            elif use_day_index:
                rec_rows = conn.execute(
                    """
                    SELECT session_id, who_name, timestamp_ms, ticket_refs, project, model
                      FROM memory_records
                     WHERE day_utc >= ?
                       AND day_utc <= ?
                       AND timestamp_ms IS NOT NULL
                       AND timestamp_ms >= ?
                       AND timestamp_ms <= ?
                     ORDER BY day_utc DESC, timestamp_ms DESC
                     LIMIT ?
                    """,
                    (
                        since_day_utc,
                        until_day_utc,
                        since_ms - 3_600_000,
                        until_ms + 3_600_000,
                        max_turns + 1,
                    ),
                ).fetchall()
            else:
                order_clause = "ORDER BY timestamp_ms DESC, seq DESC" if has_seq else "ORDER BY timestamp_ms DESC"
                rec_rows = conn.execute(
                    f"""
                    SELECT session_id, who_name, timestamp_ms, ticket_refs, project, model
                      FROM memory_records
                     WHERE timestamp_ms IS NOT NULL
                       AND timestamp_ms >= ?
                       AND timestamp_ms <= ?
                     {order_clause}
                     LIMIT ?
                    """,
                    (since_ms - 3_600_000, until_ms + 3_600_000, max_turns + 1),
                ).fetchall()
            if len(rec_rows) > max_turns:
                turns_capped = True
                rec_rows = rec_rows[:max_turns]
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

        if "memory_episodes" in tables and max_episodes > 0:
            ep_rows = conn.execute(
                """
                SELECT episode_id, identity_id, started_at_ms, ended_at_ms,
                       turn_count, about_json
                  FROM memory_episodes
                 WHERE started_at_ms IS NOT NULL
                   AND started_at_ms <= ?
                   AND COALESCE(ended_at_ms, started_at_ms) >= ?
                 ORDER BY started_at_ms DESC
                 LIMIT ?
                """,
                (until_ms + 3_600_000, since_ms - 3_600_000, max_episodes + 1),
            ).fetchall()
            if len(ep_rows) > max_episodes:
                ep_capped = True
                ep_rows = ep_rows[:max_episodes]
            episodes = _hydrate_episode_rows(conn, tables, ep_rows)
    except Exception:
        return [], [], True, False, False, 0
    finally:
        conn.close()
    return episodes, turns, True, ep_capped, turns_capped, last_seq


def _read_pact_db_delta(
    path: Path,
    *,
    prior: _PactDbCacheEntry,
    floor_since_ms: int,
    until_ms: int,
) -> tuple[list[PactEpisodeSpan], list[PactTurnStamp], int, int, bool] | None:
    """Incrementally catch up an active PACT DB via `seq > prior.last_seq`.

    Returns `(merged_episodes, merged_turns, next_last_seq, next_ep_sync_ms, changed)` on success,
    or `None` when the DB rotated/reset or exceeded the bounded delta threshold (triggering full read).
    """
    if (
        prior.last_seq <= 0
        or prior.min_ts_ms > floor_since_ms
        or prior.turns is None
        or prior.episodes is None
    ):
        return None

    try:
        conn = _open_readonly(path)
    except Exception:
        return None

    try:
        tables = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        if "memory_records" not in tables:
            return None

        top_row = conn.execute(
            "SELECT seq, timestamp_ms FROM memory_records ORDER BY seq DESC LIMIT 1"
        ).fetchone()
        max_seq = (_parse_int(top_row["seq"]) or 0) if top_row is not None else 0
        top_ts = _parse_int(top_row["timestamp_ms"]) if top_row is not None else None
        if max_seq < prior.last_seq:
            # DB rotated or rebuilt from scratch; fall back to a clean full read.
            return None
        if top_ts is not None and top_ts > until_ms + 3_600_000:
            return None

        changed = False
        if max_seq > prior.last_seq:
            delta_rows = conn.execute(
                """
                SELECT session_id, who_name, timestamp_ms, ticket_refs, project, model
                  FROM memory_records
                 WHERE seq > ?
                   AND timestamp_ms IS NOT NULL
                   AND timestamp_ms >= ?
                 ORDER BY seq ASC
                 LIMIT ?
                """,
                (prior.last_seq, prior.min_ts_ms - 3_600_000, MAX_PACT_DELTA_TURNS + 1),
            ).fetchall()
            if len(delta_rows) > MAX_PACT_DELTA_TURNS:
                return None
            new_turns: list[PactTurnStamp] = []
            for r in delta_rows:
                ts = _parse_int(r["timestamp_ms"])
                if ts is None:
                    continue
                new_turns.append(
                    PactTurnStamp(
                        session_id=_clean_str(r["session_id"]) or "",
                        who_name=_clean_str(r["who_name"]) or "",
                        timestamp_ms=ts,
                        ticket_refs=_extract_ticket_refs(r["ticket_refs"]),
                        project=_clean_str(r["project"]),
                        model=_clean_str(r["model"]),
                    )
                )
            if new_turns:
                changed = True
                merged_turns = list(prior.turns) + new_turns
                if len(merged_turns) > MAX_PER_DB_CACHED_TURNS:
                    merged_turns.sort(key=lambda t: t.timestamp_ms)
                    merged_turns = merged_turns[-MAX_PER_DB_CACHED_TURNS:]
            else:
                merged_turns = prior.turns
                if max_seq != prior.last_seq:
                    changed = True
        else:
            merged_turns = prior.turns

        merged_episodes = prior.episodes
        next_ep_sync_ms = max(until_ms, prior.last_ep_sync_ms)
        if "memory_episodes" in tables:
            ep_lookback_ms = (
                max(prior.min_ts_ms - 3_600_000, prior.last_ep_sync_ms - 300_000)
                if prior.last_ep_sync_ms > 0
                else (prior.min_ts_ms - 3_600_000)
            )
            ep_rows = conn.execute(
                """
                SELECT episode_id, identity_id, started_at_ms, ended_at_ms,
                       turn_count, about_json
                  FROM memory_episodes
                 WHERE started_at_ms IS NOT NULL
                   AND started_at_ms <= ?
                   AND COALESCE(ended_at_ms, started_at_ms) >= ?
                 ORDER BY started_at_ms DESC
                 LIMIT ?
                """,
                (until_ms + 3_600_000, ep_lookback_ms, MAX_PACT_DELTA_EPISODES + 1),
            ).fetchall()
            if len(ep_rows) > MAX_PACT_DELTA_EPISODES:
                return None
            if ep_rows:
                delta_eps = _hydrate_episode_rows(conn, tables, ep_rows)
                if delta_eps:
                    by_id = {ep.episode_id: ep for ep in prior.episodes}
                    ep_mutated = False
                    for ep in delta_eps:
                        old = by_id.get(ep.episode_id)
                        if (
                            old is None
                            or old.ended_at_ms != ep.ended_at_ms
                            or old.turn_count != ep.turn_count
                            or old.ticket_refs != ep.ticket_refs
                            or old.project != ep.project
                            or old.session_ids != ep.session_ids
                        ):
                            by_id[ep.episode_id] = ep
                            ep_mutated = True
                    if ep_mutated:
                        changed = True
                        merged_episodes = list(by_id.values())
                        if len(merged_episodes) > MAX_PER_DB_CACHED_EPISODES:
                            merged_episodes.sort(key=lambda e: e.started_at_ms)
                            merged_episodes = merged_episodes[-MAX_PER_DB_CACHED_EPISODES:]

        return merged_episodes, merged_turns, max_seq, next_ep_sync_ms, changed
    except Exception:
        return None
    finally:
        conn.close()


def read_pact_activity(
    *,
    since_ms: int,
    until_ms: int,
    pact_db_path: Path | None = None,
    cache_db_path: Path | None = None,
) -> tuple[list[PactEpisodeSpan], list[PactTurnStamp], bool]:
    """Read PACT episode spans and turn timestamps (strictly IDs/timestamps/ticket_refs, never text)."""
    target = pact_db_path if pact_db_path is not None else resolve_pact_memory_index_root()
    db_files = _discover_pact_db_files(target)
    if not db_files:
        return [], [], False

    is_short_slice = (until_ms - since_ms) < 3_600_000
    floor_since_ms = since_ms if is_short_slice else (since_ms - (since_ms % 3_600_000) if since_ms > 0 else 0)
    since_day_utc = datetime.fromtimestamp(
        max(0, floor_since_ms - 3_600_000) / 1000.0, dt_timezone.utc
    ).strftime("%Y-%m-%d")
    until_day_utc = datetime.fromtimestamp(
        max(0, until_ms + 3_600_000) / 1000.0, dt_timezone.utc
    ).strftime("%Y-%m-%d")
    day_list_utc = _utc_days_between(floor_since_ms - 3_600_000, until_ms + 3_600_000)
    min_file_mtime = max(0.0, (since_ms / 1000.0) - 3600.0)
    win_lo = since_ms - 3_600_000
    win_hi = until_ms + 3_600_000

    any_opened = False
    active: list[tuple[float, Path, str, int, int, int, int]] = []
    for path in db_files:
        fp = _pact_db_fingerprint(path)
        if fp is None:
            continue
        rp, db_m, db_s, wal_m, wal_s, latest_mtime = fp
        if since_ms > 0 and len(db_files) > 1 and latest_mtime < min_file_mtime:
            any_opened = True
            continue
        active.append((latest_mtime, path, rp, db_m, db_s, wal_m, wal_s))

    if not active:
        return [], [], any_opened

    # Process most recently modified PACT DBs first so active agents are never starved by caps.
    active.sort(key=lambda item: item[0], reverse=True)

    # Fast merged-output hit when every active DB's file+WAL fingerprint is unchanged.
    merged_key: tuple[str, int, int, int] | None = None
    merged_sig: tuple[tuple[str, int, int, int, int, int], ...] | None = None
    if not is_short_slice:
        try:
            target_rp = os.path.realpath(target)
        except OSError:
            target_rp = str(target)
        merged_key = (target_rp, floor_since_ms, win_lo // 60_000, win_hi // 60_000)
        merged_sig = tuple((rp, db_m, db_s, wal_m, wal_s, floor_since_ms) for _, _, rp, db_m, db_s, wal_m, wal_s in active)
        with _PACT_CACHE_LOCK:
            if not _PACT_DB_CACHE:
                _PACT_MERGED_CACHE.clear()
            mhit = _PACT_MERGED_CACHE.get(merged_key)
            if mhit is not None and mhit[0] == merged_sig:
                _PACT_MERGED_CACHE.move_to_end(merged_key)
                return mhit[1], mhit[2], mhit[3]

    # Hydrate RAM cache (exact hits + delta-resume candidates), then batch-read SQLite cache
    # strictly for DBs absent from RAM (avoiding redundant disk decompression on live WAL ticks).
    exact_by_rp: dict[str, _PactDbCacheEntry] = {}
    delta_prior_by_rp: dict[str, _PactDbCacheEntry] = {}
    need_disk: list[tuple[float, Path, str, int, int, int, int]] = []
    with _PACT_CACHE_LOCK:
        for item in active:
            _, _, rp, db_m, db_s, wal_m, wal_s = item
            hit = _PACT_DB_CACHE.get(rp)
            if (
                hit is not None
                and hit.db_m == db_m
                and hit.db_s == db_s
                and hit.wal_m == wal_m
                and hit.wal_s == wal_s
                and hit.min_ts_ms <= floor_since_ms
            ):
                _PACT_DB_CACHE.move_to_end(rp)
                exact_by_rp[rp] = hit
            elif (
                hit is not None
                and hit.last_seq > 0
                and hit.min_ts_ms <= floor_since_ms
                and hit.episodes is not None
                and hit.turns is not None
            ):
                _PACT_DB_CACHE.move_to_end(rp)
                delta_prior_by_rp[rp] = hit
            else:
                need_disk.append(item)

    if need_disk and cache_db_path is not None:
        disk_hits = read_pact_cache_batch(
            [(rp, db_m, db_s, wal_m, wal_s, floor_since_ms) for _, _, rp, db_m, db_s, wal_m, wal_s in need_disk],
            cache_db_path=cache_db_path,
        )
        if disk_hits:
            with _PACT_CACHE_LOCK:
                for _, _, rp, db_m, db_s, wal_m, wal_s in need_disk:
                    blob: CachedPactBlob | None = disk_hits.get(rp)
                    if blob is None:
                        continue
                    d_eps, d_turns = _decode_pact_payload(blob.payload)
                    entry = _PactDbCacheEntry(
                        db_m=blob.db_mtime_ns,
                        db_s=blob.db_size,
                        wal_m=blob.wal_mtime_ns,
                        wal_s=blob.wal_size,
                        min_ts_ms=blob.min_ts_ms,
                        last_seq=blob.last_seq,
                        last_ep_sync_ms=blob.last_ep_sync_ms,
                        episodes=d_eps,
                        turns=d_turns,
                    )
                    if (
                        blob.db_mtime_ns == db_m
                        and blob.db_size == db_s
                        and blob.wal_mtime_ns == wal_m
                        and blob.wal_size == wal_s
                    ):
                        exact_by_rp[rp] = entry
                        _PACT_DB_CACHE[rp] = entry
                        _PACT_DB_CACHE.move_to_end(rp)
                        while len(_PACT_DB_CACHE) > MAX_PACT_RAM_CACHE_ENTRIES:
                            _PACT_DB_CACHE.popitem(last=False)
                    elif entry.last_seq > 0:
                        existing_prior = delta_prior_by_rp.get(rp)
                        if existing_prior is None or entry.last_seq > existing_prior.last_seq:
                            delta_prior_by_rp[rp] = entry

    episodes: list[PactEpisodeSpan] = []
    seen_episodes: set[str] = set()
    turns: list[PactTurnStamp] = []
    to_persist: list[tuple[str, int, int, int, int, int, int, int, dict[str, Any]]] = []

    for _, path, rp, db_m, db_s, wal_m, wal_s in active:
        rem_turns = max(0, MAX_PACT_TURNS - len(turns))
        rem_eps = max(0, MAX_PACT_EPISODES - len(episodes))
        if rem_eps == 0 and rem_turns == 0:
            break

        exact = exact_by_rp.get(rp)
        if (
            exact is not None
            and (rem_eps == 0 or exact.episodes is not None)
            and (rem_turns == 0 or exact.turns is not None)
        ):
            any_opened = True
            db_eps = exact.episodes or []
            db_turns = exact.turns or []
        else:
            delta_res = None
            prior = delta_prior_by_rp.get(rp)
            if prior is not None and not is_short_slice:
                delta_res = _read_pact_db_delta(
                    path,
                    prior=prior,
                    floor_since_ms=floor_since_ms,
                    until_ms=until_ms,
                )

            if delta_res is not None:
                db_eps, db_turns, next_last_seq, next_ep_sync_ms, changed = delta_res
                any_opened = True
                next_entry = _PactDbCacheEntry(
                    db_m=db_m,
                    db_s=db_s,
                    wal_m=wal_m,
                    wal_s=wal_s,
                    min_ts_ms=prior.min_ts_ms if prior is not None else floor_since_ms,
                    last_seq=next_last_seq,
                    last_ep_sync_ms=next_ep_sync_ms,
                    episodes=db_eps,
                    turns=db_turns,
                )
                with _PACT_CACHE_LOCK:
                    _PACT_DB_CACHE[rp] = next_entry
                    _PACT_DB_CACHE.move_to_end(rp)
                    while len(_PACT_DB_CACHE) > MAX_PACT_RAM_CACHE_ENTRIES:
                        _PACT_DB_CACHE.popitem(last=False)
                if changed and cache_db_path is not None:
                    to_persist.append(
                        (
                            rp,
                            db_m,
                            db_s,
                            wal_m,
                            wal_s,
                            next_entry.min_ts_ms,
                            next_entry.last_seq,
                            next_entry.last_ep_sync_ms,
                            _encode_pact_payload(db_eps, db_turns),
                        )
                    )
            else:
                q_turns_limit = MAX_PER_DB_CACHED_TURNS if not is_short_slice else rem_turns
                q_eps_limit = MAX_PER_DB_CACHED_EPISODES if not is_short_slice else rem_eps
                q_eps, q_turns, opened, _ep_capped, _turns_capped, last_seq = _read_single_pact_db(
                    path,
                    since_ms=floor_since_ms,
                    until_ms=until_ms,
                    since_day_utc=since_day_utc,
                    until_day_utc=until_day_utc,
                    day_list_utc=day_list_utc,
                    max_turns=q_turns_limit if rem_turns > 0 else 0,
                    max_episodes=q_eps_limit if rem_eps > 0 else 0,
                )
                if not opened:
                    continue
                any_opened = True
                db_eps = q_eps
                db_turns = q_turns

                if not is_short_slice:
                    cached_eps = q_eps if rem_eps > 0 else (exact.episodes if exact else None)
                    cached_turns = q_turns if rem_turns > 0 else (exact.turns if exact else None)
                    next_entry = _PactDbCacheEntry(
                        db_m=db_m,
                        db_s=db_s,
                        wal_m=wal_m,
                        wal_s=wal_s,
                        min_ts_ms=floor_since_ms,
                        last_seq=last_seq if rem_turns > 0 else 0,
                        last_ep_sync_ms=until_ms,
                        episodes=cached_eps,
                        turns=cached_turns,
                    )
                    with _PACT_CACHE_LOCK:
                        _PACT_DB_CACHE[rp] = next_entry
                        _PACT_DB_CACHE.move_to_end(rp)
                        while len(_PACT_DB_CACHE) > MAX_PACT_RAM_CACHE_ENTRIES:
                            _PACT_DB_CACHE.popitem(last=False)
                    if cache_db_path is not None and (cached_eps is not None or cached_turns is not None):
                        to_persist.append(
                            (
                                rp,
                                db_m,
                                db_s,
                                wal_m,
                                wal_s,
                                floor_since_ms,
                                next_entry.last_seq,
                                until_ms,
                                _encode_pact_payload(cached_eps, cached_turns),
                            )
                        )

        for ep in db_eps:
            if len(episodes) >= MAX_PACT_EPISODES:
                break
            if ep.started_at_ms > win_hi or ep.ended_at_ms < win_lo:
                continue
            if ep.episode_id not in seen_episodes:
                seen_episodes.add(ep.episode_id)
                episodes.append(ep)
        for t in db_turns:
            if len(turns) >= MAX_PACT_TURNS:
                break
            if win_lo <= t.timestamp_ms <= win_hi:
                turns.append(t)

    if to_persist and cache_db_path is not None:
        write_pact_cache_batch(to_persist, cache_db_path=cache_db_path)

    turns.sort(key=lambda t: t.timestamp_ms)
    episodes.sort(key=lambda e: e.started_at_ms)
    if merged_key is not None and merged_sig is not None:
        with _PACT_CACHE_LOCK:
            _PACT_MERGED_CACHE[merged_key] = (merged_sig, episodes, turns, any_opened)
            _PACT_MERGED_CACHE.move_to_end(merged_key)
            while len(_PACT_MERGED_CACHE) > MAX_PACT_MERGED_CACHE_ENTRIES:
                _PACT_MERGED_CACHE.popitem(last=False)
    return episodes, turns, any_opened


@dataclass(slots=True)
class _BoardCacheEntry:
    db_m: int
    db_s: int
    wal_m: int
    wal_s: int
    content_sig: tuple[Any, ...] | None
    ctx: BoardContext
    open_interval_indices: list[int]


_BOARD_CACHE_LOCK = threading.Lock()
_BOARD_CACHE: OrderedDict[str, _BoardCacheEntry] = OrderedDict()


def _compute_board_content_sig(conn: sqlite3.Connection) -> tuple[Any, ...] | None:
    """Compute a lightweight exact content watermark across the 5 board tables read by analytics.

    `ui-cache.sqlite3` is shared with unrelated UI/scaffold caches whose WAL ticks constantly;
    checking this ~3-4ms watermark avoids re-reading 1,800+ tickets and invalidating the
    attributed-event cache when no board/project/agent row actually changed.
    """
    try:
        tables = {
            str(r[0])
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        parts: list[Any] = []
        for tbl, extra_col in (
            ("projects", "updated_at"),
            ("project_runtime_links", "updated_at"),
            ("action_items", "updated_at"),
            ("board_items", "updated_at"),
            ("action_item_updates", "created_at"),
        ):
            if tbl not in tables:
                parts.append(None)
                continue
            cols = {str(r[1]) for r in conn.execute(f"PRAGMA table_info({tbl})").fetchall()}
            if extra_col in cols:
                row = conn.execute(
                    f"SELECT COUNT(*), COALESCE(MAX(rowid), 0), COALESCE(MAX({extra_col}), '') FROM {tbl}"
                ).fetchone()
                parts.append((int(row[0]), int(row[1]), str(row[2])))
            else:
                row = conn.execute(
                    f"SELECT COUNT(*), COALESCE(MAX(rowid), 0) FROM {tbl}"
                ).fetchone()
                parts.append((int(row[0]), int(row[1]), ""))
        return tuple(parts)
    except Exception:
        return None


def _materialize_board_context(entry: _BoardCacheEntry, now_ms: int) -> BoardContext:
    if not entry.open_interval_indices:
        return entry.ctx
    intervals = list(entry.ctx.intervals)
    for idx in entry.open_interval_indices:
        iv = intervals[idx]
        intervals[idx] = replace(iv, end_ms=max(iv.start_ms, now_ms))
    return BoardContext(
        available=entry.ctx.available,
        projects=entry.ctx.projects,
        agents=entry.ctx.agents,
        alias_to_agent_id=entry.ctx.alias_to_agent_id,
        tickets_by_ref=entry.ctx.tickets_by_ref,
        tickets_by_id=entry.ctx.tickets_by_id,
        intervals=intervals,
        cache_fp=entry.ctx.cache_fp,
    )


def read_board_context(
    *,
    now_ms: int,
    board_db_path: Path | None = None,
) -> BoardContext:
    """Read Lens projects, agent links/roles, tickets, active intervals, and review rounds."""
    fp: tuple[str, int, int, int, int, float] | None = None
    if board_db_path is not None:
        if board_db_path.is_symlink() or not board_db_path.is_file():
            return BoardContext(available=False)
        fp = _pact_db_fingerprint(board_db_path)
    else:
        try:
            from lens.stores import scaffold_cache

            default_path = getattr(scaffold_cache, "UI_CACHE_DB_PATH", None)
            if isinstance(default_path, Path) and not default_path.is_symlink() and default_path.is_file():
                fp = _pact_db_fingerprint(default_path)
        except Exception:
            fp = None

    prior_hit: _BoardCacheEntry | None = None
    if fp is not None:
        rp, db_m, db_s, wal_m, wal_s, _ = fp
        with _BOARD_CACHE_LOCK:
            hit = _BOARD_CACHE.get(rp)
            if hit is not None:
                if (
                    hit.db_m == db_m
                    and hit.db_s == db_s
                    and hit.wal_m == wal_m
                    and hit.wal_s == wal_s
                ):
                    _BOARD_CACHE.move_to_end(rp)
                    return _materialize_board_context(hit, now_ms)
                prior_hit = hit

    ctx = BoardContext(available=False)
    open_indices: list[int] = []
    content_sig: tuple[Any, ...] | None = None
    conn: sqlite3.Connection | None = None
    close_direct = False
    try:
        if board_db_path is not None:
            conn = _open_readonly(board_db_path)
            close_direct = True
            content_sig = _compute_board_content_sig(conn)
            if (
                prior_hit is not None
                and content_sig is not None
                and prior_hit.content_sig == content_sig
                and fp is not None
            ):
                rp, db_m, db_s, wal_m, wal_s, _ = fp
                with _BOARD_CACHE_LOCK:
                    prior_hit.db_m = db_m
                    prior_hit.db_s = db_s
                    prior_hit.wal_m = wal_m
                    prior_hit.wal_s = wal_s
                    _BOARD_CACHE.move_to_end(rp)
                return _materialize_board_context(prior_hit, now_ms)
            _populate_board_context(conn, ctx, now_ms, open_indices)
        else:
            with _read_connection() as managed_conn:
                managed_conn.row_factory = sqlite3.Row
                content_sig = _compute_board_content_sig(managed_conn)
                if (
                    prior_hit is not None
                    and content_sig is not None
                    and prior_hit.content_sig == content_sig
                    and fp is not None
                ):
                    rp, db_m, db_s, wal_m, wal_s, _ = fp
                    with _BOARD_CACHE_LOCK:
                        prior_hit.db_m = db_m
                        prior_hit.db_s = db_s
                        prior_hit.wal_m = wal_m
                        prior_hit.wal_s = wal_s
                        _BOARD_CACHE.move_to_end(rp)
                    return _materialize_board_context(prior_hit, now_ms)
                _populate_board_context(managed_conn, ctx, now_ms, open_indices)
        ctx.available = True
    except Exception:
        return ctx
    finally:
        if close_direct and conn is not None:
            conn.close()

    if fp is not None and ctx.available:
        rp, db_m, db_s, wal_m, wal_s, _ = fp
        ctx.cache_fp = (rp, content_sig) if content_sig is not None else (rp, db_m, db_s, wal_m, wal_s)
        with _BOARD_CACHE_LOCK:
            _BOARD_CACHE[rp] = _BoardCacheEntry(
                db_m=db_m,
                db_s=db_s,
                wal_m=wal_m,
                wal_s=wal_s,
                content_sig=content_sig,
                ctx=ctx,
                open_interval_indices=open_indices,
            )
            _BOARD_CACHE.move_to_end(rp)
            while len(_BOARD_CACHE) > MAX_BOARD_RAM_CACHE_ENTRIES:
                _BOARD_CACHE.popitem(last=False)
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


def _populate_board_context(
    conn: sqlite3.Connection,
    ctx: BoardContext,
    now_ms: int,
    open_interval_indices: list[int] | None = None,
) -> None:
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
            is_open = not (ticket.status == "done" and ticket.completed_at_ms)
            end_bound = ticket.completed_at_ms if not is_open and ticket.completed_at_ms else now_ms
            before_len = len(ctx.intervals)
            close_interval(max(active_start, end_bound))
            if is_open and open_interval_indices is not None and len(ctx.intervals) > before_len:
                open_interval_indices.append(before_len)
