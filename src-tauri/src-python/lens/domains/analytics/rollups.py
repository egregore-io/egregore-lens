"""Durable, body-free 90-day incremental daily rollup store for Lens analytics (T-1662 / T-1790).

Maintains compact per-day aggregate counts in `<LENS_DATA_HOME>/analytics-rollups.sqlite3`
for both Nexus Proxy (`daily_usage_rollups`) and deduplicated Codex direct-harness sessions
(`daily_harness_rollups`), updated incrementally so 7d/30d/90d analytics queries read
completed historical days from compact daily rollups instead of re-reading raw records.

Strictly stores counts, timestamps, latency sums, active-time estimates, and opaque IDs —
NEVER prompt text, response bodies, tool payloads, or credentials.
"""

from __future__ import annotations

from bisect import bisect_right
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone as dt_timezone
import json
import os
from pathlib import Path
import sqlite3
import threading
import time
from typing import Any, Sequence

from lens.domains.analytics.harness_sources import (
    _discover_codex_rollout_files,
    _is_codex_or_openai_proxy_event,
    _read_rollout_meta,
    merge_proxy_and_harness_events,
    read_codex_harness_usage_events,
    resolve_codex_homes,
)
from lens.domains.analytics.pricing import analytics_config_path
from lens.domains.analytics.schemas import UsageSource
from lens.domains.analytics.sources import (
    BoardContext,
    RawUsageEvent,
    TicketInterval,
    _clean_str,
    _open_readonly,
    _parse_int,
    read_proxy_usage_events,
    resolve_nexus_logs_db_path,
)

ROLLUP_RETENTION_DAYS = 95
SYNC_BATCH_SIZE = 5_000
MAX_SYNC_EVENTS_PER_CALL = 100_000
MAX_ROLLUP_ROWS = 50_000

_ROLLUP_WRITE_LOCK = threading.Lock()

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS rollup_cursor (
    source_key TEXT PRIMARY KEY,
    last_log_id INTEGER NOT NULL,
    last_ts_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_usage_rollups (
    day_utc TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL,
    provider TEXT NOT NULL,
    harness TEXT NOT NULL,
    project_id TEXT NOT NULL,
    role TEXT NOT NULL,
    ticket_ref TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    error_requests INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    latency_sum_ms INTEGER NOT NULL DEFAULT 0,
    latency_count INTEGER NOT NULL DEFAULT 0,
    active_time_ms INTEGER NOT NULL DEFAULT 0,
    first_ts_ms INTEGER NOT NULL,
    last_ts_ms INTEGER NOT NULL,
    PRIMARY KEY (day_utc, agent_id, model, provider, harness, project_id, role, ticket_ref)
);

CREATE INDEX IF NOT EXISTS idx_daily_usage_rollups_day
    ON daily_usage_rollups (day_utc);

CREATE TABLE IF NOT EXISTS daily_harness_rollups (
    day_utc TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL,
    provider TEXT NOT NULL,
    harness TEXT NOT NULL,
    project_id TEXT NOT NULL,
    role TEXT NOT NULL,
    ticket_ref TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    error_requests INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    latency_sum_ms INTEGER NOT NULL DEFAULT 0,
    latency_count INTEGER NOT NULL DEFAULT 0,
    active_time_ms INTEGER NOT NULL DEFAULT 0,
    first_ts_ms INTEGER NOT NULL,
    last_ts_ms INTEGER NOT NULL,
    PRIMARY KEY (day_utc, agent_id, model, provider, harness, project_id, role, ticket_ref)
);

CREATE INDEX IF NOT EXISTS idx_daily_harness_rollups_day
    ON daily_harness_rollups (day_utc);

CREATE TABLE IF NOT EXISTS harness_rollup_meta (
    scope_key TEXT PRIMARY KEY,
    rolled_before_day_utc TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS harness_rollup_files (
    realpath TEXT PRIMARY KEY,
    rolled_before_day_utc TEXT NOT NULL,
    mtime_ns INTEGER NOT NULL,
    size INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
"""


@dataclass(slots=True)
class DailyRollupRow:
    day_utc: str  # YYYY-MM-DD in UTC
    day_start_ms: int
    agent_id: str
    model: str | None
    provider: str | None
    harness: str | None
    project_id: str | None
    role: str | None
    ticket_ref: str | None
    requests: int
    error_requests: int
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    cache_creation_tokens: int
    latency_sum_ms: int
    latency_count: int
    active_time_ms: int
    first_ts_ms: int
    last_ts_ms: int
    source: UsageSource = "proxy"


def default_rollup_db_path(config_path: Path | None = None) -> Path:
    cfg = config_path if config_path is not None else analytics_config_path()
    return cfg.parent / "analytics-rollups.sqlite3"


def utc_day_str(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000.0, dt_timezone.utc).strftime("%Y-%m-%d")


def utc_day_start_ms(day_str: str) -> int:
    dt = datetime.strptime(day_str, "%Y-%m-%d").replace(tzinfo=dt_timezone.utc)
    return int(dt.timestamp() * 1000)


def _is_safe_rollup_path(path: Path) -> bool:
    try:
        if path.is_symlink() or path.parent.is_symlink():
            return False
        if path.exists() and not path.is_file():
            return False
    except OSError:
        return False
    return True


def _ensure_private_rollup_file(path: Path) -> bool:
    if not _is_safe_rollup_path(path):
        return False
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(path.parent, 0o700)
        except OSError:
            pass
        flags = os.O_CREAT | os.O_RDWR
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        fd = os.open(str(path), flags, 0o600)
        os.close(fd)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        return True
    except OSError:
        return False


def _unlink_corrupt_rollup(path: Path) -> None:
    for suffix in ("", "-wal", "-shm"):
        target = Path(str(path) + suffix)
        try:
            if not target.is_symlink():
                target.unlink(missing_ok=True)
        except OSError:
            pass


def _open_rollup_rw(path: Path) -> sqlite3.Connection | None:
    from lens.plugin.data import open_relational_handle

    if not _ensure_private_rollup_file(path):
        return None
    handle = open_relational_handle(
        owner_plugin="lens.analytics",
        slug="rollups",
        tables=("rollup_meta",),
        durability="rebuildable",
        storage_class="cache",
        retention="14d",
        path_override=Path(path),
    )
    for attempt in range(2):
        conn: sqlite3.Connection | None = None
        try:
            conn = handle.open(
                mode="rw",
                timeout=2.0,
                isolation_level="",
                synchronous="NORMAL",
                journal_mode="WAL",
            )
            conn.row_factory = sqlite3.Row
            conn.executescript(_SCHEMA_SQL)
            return conn
        except sqlite3.DatabaseError:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
            if attempt == 0:
                _unlink_corrupt_rollup(path)
                if not _ensure_private_rollup_file(path):
                    return None
                continue
            return None
        except Exception:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
            return None
    return None


def _open_rollup_ro(path: Path) -> sqlite3.Connection | None:
    if not _is_safe_rollup_path(path) or not path.is_file():
        return None
    try:
        return _open_readonly(path)
    except Exception:
        return None


def _merge_proxy_active_ms(spans: list[tuple[int, int]], gap_ms: int) -> int:
    if not spans:
        return 0
    ordered = sorted(spans)
    total = 0
    cur_s, cur_e = ordered[0]
    for s, e in ordered[1:]:
        if s - cur_e <= gap_ms:
            cur_e = max(cur_e, e)
        else:
            total += max(0, cur_e - cur_s)
            cur_s, cur_e = s, e
    total += max(0, cur_e - cur_s)
    return total


def _parse_log_row(row: sqlite3.Row) -> tuple[int, RawUsageEvent]:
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
    ev = RawUsageEvent(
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
        input_tokens=max(0, _parse_int(data.get("input_tokens")) or 0),
        output_tokens=max(0, _parse_int(data.get("output_tokens")) or 0),
        cache_read_tokens=max(0, _parse_int(data.get("cache_read_tokens")) or 0),
        cache_creation_tokens=max(0, _parse_int(data.get("cache_creation_tokens")) or 0),
    )
    return int(row["id"]), ev


def _build_board_interval_index(
    board: BoardContext,
) -> dict[str, tuple[list[TicketInterval], list[int], list[int]]]:
    """Pre-index board intervals by canonical agent ID for O(log M) lookup."""
    by_agent_raw: dict[str, list[TicketInterval]] = defaultdict(list)
    for iv in board.intervals:
        canonical = board.alias_to_agent_id.get(iv.agent_key.strip().lower(), iv.agent_key.strip())
        by_agent_raw[canonical].append(iv)
    indexed: dict[str, tuple[list[TicketInterval], list[int], list[int]]] = {}
    for aid, iv_list in by_agent_raw.items():
        iv_list.sort(key=lambda iv: (iv.start_ms, iv.end_ms))
        starts: list[int] = []
        prefix_max_end: list[int] = []
        running_max = -1
        for iv in iv_list:
            starts.append(iv.start_ms)
            if iv.end_ms > running_max:
                running_max = iv.end_ms
            prefix_max_end.append(running_max)
        indexed[aid] = (iv_list, starts, prefix_max_end)
    return indexed


def _resolve_agent_and_ticket_for_rollup(
    ev: RawUsageEvent,
    board: BoardContext,
    interval_index: dict[str, tuple[list[TicketInterval], list[int], list[int]]] | None = None,
) -> tuple[str, str, str, str]:
    """Return `(canonical_agent_id, role, project_id, ticket_ref)` for a rollup row."""
    key = ev.agent_id.strip().lower()
    canonical_id = board.alias_to_agent_id.get(key, ev.agent_id.strip() or "unknown")
    entry = board.agents.get(canonical_id)
    role = (entry.role or "") if entry else ""
    project_id = entry.project_ids[0] if entry and len(entry.project_ids) == 1 else ""
    ticket_ref = ""

    if interval_index is not None:
        agent_ivs = interval_index.get(canonical_id)
        if agent_ivs is not None:
            iv_list, iv_starts, iv_max_ends = agent_ivs
            hi = bisect_right(iv_starts, ev.ts_ms) - 1
            while hi >= 0 and iv_max_ends[hi] >= ev.ts_ms:
                iv = iv_list[hi]
                if iv.end_ms >= ev.ts_ms:
                    ticket_ref = iv.ticket_ref
                    if iv.project_id:
                        project_id = iv.project_id
                    break
                hi -= 1
    else:
        aliases = {canonical_id.lower()}
        if entry is not None:
            aliases.add(entry.display_name.lower())
            aliases.update(a.lower() for a in entry.aliases)
        for iv in board.intervals:
            if iv.start_ms <= ev.ts_ms <= iv.end_ms:
                iv_key = iv.agent_key.strip().lower()
                iv_canon = board.alias_to_agent_id.get(iv_key, iv_key)
                if iv_key in aliases or iv_canon == canonical_id.lower():
                    ticket_ref = iv.ticket_ref
                    if iv.project_id:
                        project_id = iv.project_id
                    break

    if ticket_ref:
        meta = board.tickets_by_ref.get(ticket_ref)
        if meta is not None and meta.project_id:
            project_id = meta.project_id

    return canonical_id, role, project_id, ticket_ref


def _aggregate_events_into_daily_buckets(
    events: Sequence[RawUsageEvent],
    *,
    board: BoardContext,
    interval_index: dict[str, tuple[list[TicketInterval], list[int], list[int]]],
    cutoff_day: str,
    intra_turn_call_gap_ms: int,
) -> list[tuple[Any, ...]]:
    agg: dict[tuple[str, str, str, str, str, str, str, str], list[Any]] = {}
    spans_by_key: dict[tuple[str, str, str, str, str, str, str, str], list[tuple[int, int]]] = defaultdict(list)

    for ev in events:
        day_str = utc_day_str(ev.ts_ms)
        if day_str < cutoff_day:
            continue
        canon_agent, role, project_id, ticket_ref = _resolve_agent_and_ticket_for_rollup(
            ev, board, interval_index
        )
        key = (
            day_str,
            canon_agent,
            ev.model or "",
            ev.provider or "",
            ev.harness or "",
            project_id,
            role,
            ticket_ref,
        )
        entry = agg.get(key)
        is_err = 1 if (ev.status is not None and ev.status >= 400) else 0
        lat = ev.latency_ms if (ev.latency_ms is not None and ev.latency_ms >= 0) else None
        if entry is None:
            agg[key] = [
                1,
                is_err,
                ev.input_tokens,
                ev.output_tokens,
                ev.cache_read_tokens,
                ev.cache_creation_tokens,
                lat or 0,
                1 if lat is not None else 0,
                ev.ts_ms,
                ev.ts_ms,
            ]
        else:
            entry[0] += 1
            entry[1] += is_err
            entry[2] += ev.input_tokens
            entry[3] += ev.output_tokens
            entry[4] += ev.cache_read_tokens
            entry[5] += ev.cache_creation_tokens
            if lat is not None:
                entry[6] += lat
                entry[7] += 1
            if ev.ts_ms < entry[8]:
                entry[8] = ev.ts_ms
            if ev.ts_ms > entry[9]:
                entry[9] = ev.ts_ms
        dur = max(0, ev.latency_ms or 0)
        spans_by_key[key].append((max(0, ev.ts_ms - dur), ev.ts_ms))

    rows_out: list[tuple[Any, ...]] = []
    for key, vals in agg.items():
        active_ms = _merge_proxy_active_ms(spans_by_key[key], intra_turn_call_gap_ms)
        rows_out.append(
            (
                key[0],
                key[1],
                key[2],
                key[3],
                key[4],
                key[5],
                key[6],
                key[7],
                vals[0],
                vals[1],
                vals[2],
                vals[3],
                vals[4],
                vals[5],
                vals[6],
                vals[7],
                active_ms,
                vals[8],
                vals[9],
            )
        )
    return rows_out


def sync_daily_rollups_with_status(
    *,
    logs_db_path: Path | None = None,
    rollup_db_path: Path | None = None,
    config_path: Path | None = None,
    board: BoardContext | None = None,
    intra_turn_call_gap_ms: int = 60_000,
    now_ms: int | None = None,
    max_events: int = MAX_SYNC_EVENTS_PER_CALL,
) -> tuple[bool, bool]:
    """Incrementally ingest new `proxy.usage.observed` rows into 95-day daily rollups.

    Strictly bounded per call (`max_events`, `SYNC_BATCH_SIZE`) so cold syncs never
    spike CPU or RAM. Returns `(rollup_db_available, caught_up_to_tip)`:
    `caught_up_to_tip` is True only when all in-retention `proxy.usage.observed` rows
    up through `max_log_id` have been ingested (so callers never truncate raw reads
    while a cold backfill is still partial).
    """
    rpath = rollup_db_path if rollup_db_path is not None else default_rollup_db_path(config_path)
    lpath = logs_db_path if logs_db_path is not None else resolve_nexus_logs_db_path()
    if lpath.is_symlink() or not lpath.is_file():
        return (rpath.is_file() and not rpath.is_symlink()), True

    try:
        lconn = _open_readonly(lpath)
    except Exception:
        return (rpath.is_file() and not rpath.is_symlink()), False

    try:
        source_key = str(lpath.resolve())
        try:
            max_row = lconn.execute(
                "SELECT COALESCE(MAX(id), 0) AS max_id FROM log_events WHERE event = 'proxy.usage.observed'"
            ).fetchone()
            max_log_id = int(max_row["max_id"]) if max_row else 0
        except Exception:
            max_log_id = 0

        # Fast read-only cursor check: skip write lock & write transaction when already caught up.
        ro_conn = _open_rollup_ro(rpath)
        if ro_conn is not None:
            try:
                cur_row = ro_conn.execute(
                    "SELECT last_log_id FROM rollup_cursor WHERE source_key = ?",
                    (source_key,),
                ).fetchone()
                if cur_row is not None:
                    ro_last_id = int(cur_row["last_log_id"])
                    if (ro_last_id > 0 and max_log_id == ro_last_id) or max_log_id == 0:
                        return True, True
            except Exception:
                pass
            finally:
                ro_conn.close()

        with _ROLLUP_WRITE_LOCK:
            rconn = _open_rollup_rw(rpath)
            if rconn is None:
                return False, False

            now = now_ms if now_ms is not None else int(time.time() * 1000)
            cutoff_day = (
                datetime.fromtimestamp(now / 1000.0, dt_timezone.utc)
                - timedelta(days=ROLLUP_RETENTION_DAYS)
            ).strftime("%Y-%m-%d")
            min_ts_ms = utc_day_start_ms(cutoff_day)

            try:
                cur_row = rconn.execute(
                    "SELECT last_log_id, last_ts_ms FROM rollup_cursor WHERE source_key = ?",
                    (source_key,),
                ).fetchone()
                last_log_id = int(cur_row["last_log_id"]) if cur_row else 0
                last_ts_ms = int(cur_row["last_ts_ms"]) if cur_row else 0

                rotated = max_log_id < last_log_id
                if rotated:
                    # logs.db was recreated/rotated; resume cleanly from id > 0 strictly after last_ts_ms
                    last_log_id = 0
                elif (last_log_id > 0 and max_log_id <= last_log_id) or max_log_id == 0:
                    return True, True

                effective_board = board if board is not None else BoardContext(available=False)
                interval_index = _build_board_interval_index(effective_board)
                ingested = 0
                drained = False
                cap = max(1, min(max_events, MAX_SYNC_EVENTS_PER_CALL))

                while ingested < cap:
                    batch_limit = min(SYNC_BATCH_SIZE, cap - ingested)
                    try:
                        if rotated and last_ts_ms > 0:
                            rows = lconn.execute(
                                """
                                SELECT id, ts_ms, agent, session_id, duration_ms, data_json
                                  FROM log_events
                                 WHERE event = 'proxy.usage.observed'
                                   AND id > ?
                                   AND ts_ms > ?
                                 ORDER BY id ASC
                                 LIMIT ?
                                """,
                                (last_log_id, max(min_ts_ms - 1, last_ts_ms), batch_limit),
                            ).fetchall()
                        elif last_log_id > 0 and (max_log_id - last_log_id) <= 20_000:
                            # Incremental near-tip seek: scan strictly rowid > last_log_id (O(delta), zero temp B-tree).
                            rows = lconn.execute(
                                """
                                SELECT id, ts_ms, agent, session_id, duration_ms, data_json
                                  FROM log_events
                                 WHERE id > ?
                                   AND +event = 'proxy.usage.observed'
                                   AND ts_ms >= ?
                                 ORDER BY id ASC
                                 LIMIT ?
                                """,
                                (last_log_id, min_ts_ms, batch_limit),
                            ).fetchall()
                        else:
                            rows = lconn.execute(
                                """
                                SELECT id, ts_ms, agent, session_id, duration_ms, data_json
                                  FROM log_events
                                 WHERE event = 'proxy.usage.observed'
                                   AND id > ?
                                   AND ts_ms >= ?
                                 ORDER BY id ASC
                                 LIMIT ?
                                """,
                                (last_log_id, min_ts_ms, batch_limit),
                            ).fetchall()
                    except Exception:
                        break
                    rotated = False
                    if not rows:
                        drained = True
                        break

                    batch_events: list[RawUsageEvent] = []
                    batch_max_id = last_log_id
                    batch_max_ts = last_ts_ms
                    for row in rows:
                        row_id, ev = _parse_log_row(row)
                        if row_id > batch_max_id:
                            batch_max_id = row_id
                        if ev.ts_ms > batch_max_ts:
                            batch_max_ts = ev.ts_ms
                        batch_events.append(ev)

                    agg_rows = _aggregate_events_into_daily_buckets(
                        batch_events,
                        board=effective_board,
                        interval_index=interval_index,
                        cutoff_day=cutoff_day,
                        intra_turn_call_gap_ms=intra_turn_call_gap_ms,
                    )

                    with rconn:
                        if agg_rows:
                            rconn.executemany(
                                """
                                INSERT INTO daily_usage_rollups (
                                    day_utc, agent_id, model, provider, harness, project_id, role, ticket_ref,
                                    requests, error_requests, input_tokens, output_tokens,
                                    cache_read_tokens, cache_creation_tokens,
                                    latency_sum_ms, latency_count, active_time_ms,
                                    first_ts_ms, last_ts_ms
                                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                ON CONFLICT (day_utc, agent_id, model, provider, harness, project_id, role, ticket_ref)
                                DO UPDATE SET
                                    requests = requests + excluded.requests,
                                    error_requests = error_requests + excluded.error_requests,
                                    input_tokens = input_tokens + excluded.input_tokens,
                                    output_tokens = output_tokens + excluded.output_tokens,
                                    cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
                                    cache_creation_tokens = cache_creation_tokens + excluded.cache_creation_tokens,
                                    latency_sum_ms = latency_sum_ms + excluded.latency_sum_ms,
                                    latency_count = latency_count + excluded.latency_count,
                                    active_time_ms = active_time_ms + excluded.active_time_ms,
                                    first_ts_ms = MIN(first_ts_ms, excluded.first_ts_ms),
                                    last_ts_ms = MAX(last_ts_ms, excluded.last_ts_ms)
                                """,
                                agg_rows,
                            )
                        rconn.execute(
                            """
                            INSERT INTO rollup_cursor (source_key, last_log_id, last_ts_ms, updated_at_ms)
                            VALUES (?, ?, ?, ?)
                            ON CONFLICT (source_key) DO UPDATE SET
                                last_log_id = excluded.last_log_id,
                                last_ts_ms = excluded.last_ts_ms,
                                updated_at_ms = excluded.updated_at_ms
                            """,
                            (source_key, batch_max_id, batch_max_ts, now),
                        )

                    last_log_id = batch_max_id
                    last_ts_ms = batch_max_ts
                    ingested += len(rows)
                    if len(rows) < batch_limit:
                        drained = True
                        break

                # Prune rollups older than 95-day retention horizon
                with rconn:
                    rconn.execute(
                        "DELETE FROM daily_usage_rollups WHERE day_utc < ?",
                        (cutoff_day,),
                    )
                caught_up = drained or last_log_id >= max_log_id
                return True, caught_up
            finally:
                rconn.close()
    finally:
        lconn.close()


def sync_daily_rollups(
    *,
    logs_db_path: Path | None = None,
    rollup_db_path: Path | None = None,
    config_path: Path | None = None,
    board: BoardContext | None = None,
    intra_turn_call_gap_ms: int = 60_000,
    now_ms: int | None = None,
    max_events: int = MAX_SYNC_EVENTS_PER_CALL,
) -> bool:
    """Incrementally ingest new `proxy.usage.observed` rows into 95-day daily rollups."""
    ok, _ = sync_daily_rollups_with_status(
        logs_db_path=logs_db_path,
        rollup_db_path=rollup_db_path,
        config_path=config_path,
        board=board,
        intra_turn_call_gap_ms=intra_turn_call_gap_ms,
        now_ms=now_ms,
        max_events=max_events,
    )
    return ok


def _read_codex_proxy_events_for_dedupe(
    *,
    logs_db_path: Path | None,
    since_ms: int,
    until_ms: int,
) -> list[RawUsageEvent]:
    """Read ALL Codex/OpenAI `proxy.usage.observed` rows in `[since_ms, until_ms]` without 50k truncation.

    Used strictly for proxy-vs-Codex deduplication during completed-day harness rollup builds
    so older proxy-routed Codex events past the 50k raw-query cap can never be double-counted.
    """
    lpath = logs_db_path if logs_db_path is not None else resolve_nexus_logs_db_path()
    if lpath.is_symlink() or not lpath.is_file():
        return []
    try:
        conn = _open_readonly(lpath)
    except Exception:
        return []

    out: list[RawUsageEvent] = []
    page_size = 10_000
    cursor_ts = since_ms - 1
    cursor_id = 0
    try:
        while True:
            rows = conn.execute(
                """
                SELECT id, ts_ms, agent, session_id, duration_ms, data_json
                  FROM log_events
                 WHERE event = 'proxy.usage.observed'
                   AND ts_ms >= ?
                   AND ts_ms <= ?
                   AND (ts_ms > ? OR (ts_ms = ? AND id > ?))
                   AND (
                       instr(lower(coalesce(data_json, '')), 'codex') > 0
                       OR instr(lower(coalesce(data_json, '')), 'openai') > 0
                   )
                 ORDER BY ts_ms ASC, id ASC
                 LIMIT ?
                """,
                (since_ms, until_ms, cursor_ts, cursor_ts, cursor_id, page_size),
            ).fetchall()
            if not rows:
                break
            for row in rows:
                row_id, ev = _parse_log_row(row)
                cursor_ts = ev.ts_ms
                cursor_id = row_id
                if _is_codex_or_openai_proxy_event(ev):
                    out.append(ev)
            if len(rows) < page_size:
                break
    except Exception:
        return out
    finally:
        conn.close()
    return out


def _harness_scope_key(
    homes: Sequence[Path],
    logs_db_path: Path | None,
) -> str:
    home_keys = sorted(os.path.realpath(h) for h in homes)
    lpath = logs_db_path if logs_db_path is not None else resolve_nexus_logs_db_path()
    try:
        lkey = os.path.realpath(lpath)
    except OSError:
        lkey = str(lpath)
    return json.dumps({"homes": home_keys, "logs": lkey}, separators=(",", ":"))


def sync_daily_harness_rollups(
    *,
    before_day_utc: str,
    logs_db_path: Path | None = None,
    rollup_db_path: Path | None = None,
    config_path: Path | None = None,
    cache_db_path: Path | None = None,
    board: BoardContext | None = None,
    codex_homes: Sequence[Path] | None = None,
    gateway_db_path: Path | None = None,
    nexus_db_path: Path | None = None,
    intra_turn_call_gap_ms: int = 60_000,
    now_ms: int | None = None,
) -> tuple[bool, bool]:
    """Incrementally maintain completed-day (`day_utc < before_day_utc`) Codex direct-harness rollups.

    Steady-state calls check `harness_rollup_files` read-only and skip all parsing in ~2-3 ms
    even while today's rollout files are actively growing (since append-only Codex sessions
    never retroactively emit events into completed days `< before_day_utc`).
    On UTC midnight rollover, only the newly completed day(s) are ingested and deduplicated.

    Returns `(rollup_db_available, harness_source_available)`.
    """
    rpath = rollup_db_path if rollup_db_path is not None else default_rollup_db_path(config_path)
    homes = list(codex_homes) if codex_homes is not None else resolve_codex_homes()
    if not homes:
        return (rpath.is_file() and not rpath.is_symlink()), False

    # Resolve root homes once so discovered non-symlink descendant paths are already canonical
    # without calling os.path.realpath() (thousands of lstat syscalls) per file on every refresh.
    resolved_homes: list[Path] = []
    for h in homes:
        if h.is_symlink() or not h.is_dir():
            continue
        try:
            resolved_homes.append(Path(os.path.realpath(h)))
        except OSError:
            continue
    if not resolved_homes:
        return (rpath.is_file() and not rpath.is_symlink()), False

    now = now_ms if now_ms is not None else int(time.time() * 1000)
    cutoff_day = (
        datetime.fromtimestamp(now / 1000.0, dt_timezone.utc)
        - timedelta(days=ROLLUP_RETENTION_DAYS)
    ).strftime("%Y-%m-%d")
    cutoff_ms = utc_day_start_ms(cutoff_day)
    before_start_ms = utc_day_start_ms(before_day_utc)

    candidate_files, sessions_avail, _ = _discover_codex_rollout_files(
        resolved_homes,
        min_mtime_secs=max(0.0, (cutoff_ms / 1000.0) - 120.0),
    )
    if not sessions_avail:
        return (rpath.is_file() and not rpath.is_symlink()), False

    scope_key = _harness_scope_key(resolved_homes, logs_db_path)
    current_files: dict[str, tuple[float, int, int, Path]] = {}
    for mtime, mtime_ns, size, path in candidate_files:
        current_files[str(path)] = (mtime, mtime_ns, size, path)

    # Fast read-only freshness check: avoid write lock / DB writes / file reads when clean.
    def _inspect_state(conn: sqlite3.Connection) -> tuple[bool, str | None, bool]:
        """Return `(up_to_date, prev_before_day, needs_full_rebuild)`."""
        tables = {
            str(r[0])
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if "harness_rollup_meta" not in tables or "harness_rollup_files" not in tables:
            return False, None, True
        meta_row = conn.execute(
            "SELECT rolled_before_day_utc FROM harness_rollup_meta WHERE scope_key = ?",
            (scope_key,),
        ).fetchone()
        if meta_row is None:
            return False, None, True
        prev_before = str(meta_row["rolled_before_day_utc"])

        tracked_rows = conn.execute(
            "SELECT realpath, rolled_before_day_utc, mtime_ns, size FROM harness_rollup_files"
        ).fetchall()
        tracked: dict[str, tuple[str, int, int]] = {
            str(r["realpath"]): (str(r["rolled_before_day_utc"]), int(r["mtime_ns"]), int(r["size"]))
            for r in tracked_rows
        }

        if prev_before > before_day_utc:
            return False, prev_before, True

        prev_before_start_ms = utc_day_start_ms(prev_before)

        # Check for deleted or shrunk historical files -> trigger clean full rebuild.
        for rp, (_, _, old_size) in tracked.items():
            cur = current_files.get(rp)
            if cur is None:
                return False, prev_before, True
            if cur[2] < old_size:
                return False, prev_before, True

        # Check for brand-new untracked files that could contain events `< prev_before`
        # (files created `>= prev_before` are automatically covered by incremental rollover).
        for rp, (mtime, mtime_ns, size, path) in current_files.items():
            if rp in tracked:
                continue
            meta = _read_rollout_meta(path, mtime, mtime_ns, size)
            if meta is None:
                continue
            if meta.created_ts_ms is None or meta.created_ts_ms < prev_before_start_ms:
                return False, prev_before, True

        if prev_before == before_day_utc:
            return True, prev_before, False
        return False, prev_before, False

    ro_conn = _open_rollup_ro(rpath)
    if ro_conn is not None:
        try:
            up_to_date, _, _ = _inspect_state(ro_conn)
            if up_to_date:
                return True, True
        except Exception:
            pass
        finally:
            ro_conn.close()

    with _ROLLUP_WRITE_LOCK:
        rconn = _open_rollup_rw(rpath)
        if rconn is None:
            return False, sessions_avail
        try:
            up_to_date, prev_before, needs_full_rebuild = _inspect_state(rconn)
            if up_to_date:
                return True, True

            if needs_full_rebuild or prev_before is None or prev_before < cutoff_day:
                sync_since_day = cutoff_day
                full_reset = True
            else:
                sync_since_day = prev_before
                full_reset = False

            sync_since_ms = utc_day_start_ms(sync_since_day)
            sync_until_ms = before_start_ms - 1
            effective_board = board if board is not None else BoardContext(available=False)
            agg_rows: list[tuple[Any, ...]] = []

            if sync_since_ms <= sync_until_ms:
                # Slice multi-week rebuilds into 7-day chunks and read ALL Codex/OpenAI proxy rows
                # without the 50k raw cap so older proxy-routed Codex sessions are never double-counted.
                slice_span_ms = 7 * 86_400_000
                harness_only_all: list[RawUsageEvent] = []
                cur_lo = sync_since_ms
                while cur_lo <= sync_until_ms:
                    cur_hi = min(sync_until_ms, cur_lo + slice_span_ms - 1)
                    harness_records, _, _ = read_codex_harness_usage_events(
                        since_ms=cur_lo,
                        until_ms=cur_hi,
                        codex_homes=homes,
                        gateway_db_path=gateway_db_path,
                        nexus_db_path=nexus_db_path,
                        cache_db_path=cache_db_path,
                    )
                    if harness_records:
                        proxy_events = _read_codex_proxy_events_for_dedupe(
                            logs_db_path=logs_db_path,
                            since_ms=max(0, cur_lo - 120_000),
                            until_ms=cur_hi + 120_000,
                        )
                        merged = merge_proxy_and_harness_events(
                            proxy_events, harness_records, effective_board
                        )
                        harness_only_all.extend(
                            ev
                            for ev in merged
                            if ev.source == "harness" and cur_lo <= ev.ts_ms <= cur_hi
                        )
                    cur_lo = cur_hi + 1

                if harness_only_all:
                    interval_index = _build_board_interval_index(effective_board)
                    agg_rows = _aggregate_events_into_daily_buckets(
                        harness_only_all,
                        board=effective_board,
                        interval_index=interval_index,
                        cutoff_day=cutoff_day,
                        intra_turn_call_gap_ms=intra_turn_call_gap_ms,
                    )

            with rconn:
                if full_reset:
                    rconn.execute("DELETE FROM daily_harness_rollups")
                else:
                    rconn.execute(
                        """
                        DELETE FROM daily_harness_rollups
                         WHERE day_utc < ?
                            OR (day_utc >= ? AND day_utc < ?)
                        """,
                        (cutoff_day, sync_since_day, before_day_utc),
                    )
                if agg_rows:
                    rconn.executemany(
                        """
                        INSERT INTO daily_harness_rollups (
                            day_utc, agent_id, model, provider, harness, project_id, role, ticket_ref,
                            requests, error_requests, input_tokens, output_tokens,
                            cache_read_tokens, cache_creation_tokens,
                            latency_sum_ms, latency_count, active_time_ms,
                            first_ts_ms, last_ts_ms
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT (day_utc, agent_id, model, provider, harness, project_id, role, ticket_ref)
                        DO UPDATE SET
                            requests = requests + excluded.requests,
                            error_requests = error_requests + excluded.error_requests,
                            input_tokens = input_tokens + excluded.input_tokens,
                            output_tokens = output_tokens + excluded.output_tokens,
                            cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
                            cache_creation_tokens = cache_creation_tokens + excluded.cache_creation_tokens,
                            latency_sum_ms = latency_sum_ms + excluded.latency_sum_ms,
                            latency_count = latency_count + excluded.latency_count,
                            active_time_ms = active_time_ms + excluded.active_time_ms,
                            first_ts_ms = MIN(first_ts_ms, excluded.first_ts_ms),
                            last_ts_ms = MAX(last_ts_ms, excluded.last_ts_ms)
                        """,
                        agg_rows,
                    )
                rconn.execute("DELETE FROM harness_rollup_files")
                if current_files:
                    rconn.executemany(
                        """
                        INSERT INTO harness_rollup_files (
                            realpath, rolled_before_day_utc, mtime_ns, size, updated_at_ms
                        ) VALUES (?, ?, ?, ?, ?)
                        """,
                        [
                            (rp, before_day_utc, mtime_ns, size, now)
                            for rp, (_, mtime_ns, size, _) in current_files.items()
                        ],
                    )
                rconn.execute(
                    """
                    INSERT INTO harness_rollup_meta (scope_key, rolled_before_day_utc, updated_at_ms)
                    VALUES (?, ?, ?)
                    ON CONFLICT (scope_key) DO UPDATE SET
                        rolled_before_day_utc = excluded.rolled_before_day_utc,
                        updated_at_ms = excluded.updated_at_ms
                    """,
                    (scope_key, before_day_utc, now),
                )
            return True, True
        finally:
            rconn.close()


def _rows_to_daily_rollup(
    raw_rows: list[sqlite3.Row],
    *,
    source: UsageSource,
) -> list[DailyRollupRow]:
    out: list[DailyRollupRow] = []
    for r in raw_rows:
        day_str = str(r["day_utc"])
        try:
            day_start_ms = utc_day_start_ms(day_str)
        except Exception:
            continue
        out.append(
            DailyRollupRow(
                day_utc=day_str,
                day_start_ms=day_start_ms,
                agent_id=str(r["agent_id"]),
                model=str(r["model"]) or None,
                provider=str(r["provider"]) or None,
                harness=str(r["harness"]) or None,
                project_id=str(r["project_id"]) or None,
                role=str(r["role"]) or None,
                ticket_ref=str(r["ticket_ref"]) or None,
                requests=int(r["requests"]),
                error_requests=int(r["error_requests"]),
                input_tokens=int(r["input_tokens"]),
                output_tokens=int(r["output_tokens"]),
                cache_read_tokens=int(r["cache_read_tokens"]),
                cache_creation_tokens=int(r["cache_creation_tokens"]),
                latency_sum_ms=int(r["latency_sum_ms"]),
                latency_count=int(r["latency_count"]),
                active_time_ms=int(r["active_time_ms"]),
                first_ts_ms=int(r["first_ts_ms"]),
                last_ts_ms=int(r["last_ts_ms"]),
                source=source,
            )
        )
    return out


def read_daily_rollups(
    *,
    since_day_utc: str,
    before_day_utc: str | None = None,
    rollup_db_path: Path | None = None,
    config_path: Path | None = None,
    include_harness: bool = False,
    limit: int = MAX_ROLLUP_ROWS,
) -> tuple[list[DailyRollupRow], bool]:
    """Read compact daily rollups in `[since_day_utc, before_day_utc)`.

    When `include_harness=True`, merges completed-day rows from both `daily_usage_rollups`
    (proxy) and `daily_harness_rollups` (deduplicated Codex direct-harness).
    Returns `(rows, db_available)`.
    """
    rpath = rollup_db_path if rollup_db_path is not None else default_rollup_db_path(config_path)
    conn = _open_rollup_ro(rpath)
    if conn is None:
        return [], False

    cap = max(1, min(limit, MAX_ROLLUP_ROWS))
    try:
        if before_day_utc is not None:
            proxy_raw = conn.execute(
                """
                SELECT * FROM daily_usage_rollups
                 WHERE day_utc >= ? AND day_utc < ?
                 ORDER BY day_utc ASC
                 LIMIT ?
                """,
                (since_day_utc, before_day_utc, cap),
            ).fetchall()
        else:
            proxy_raw = conn.execute(
                """
                SELECT * FROM daily_usage_rollups
                 WHERE day_utc >= ?
                 ORDER BY day_utc ASC
                 LIMIT ?
                """,
                (since_day_utc, cap),
            ).fetchall()

        harness_raw: list[sqlite3.Row] = []
        if include_harness:
            tables = {
                str(r[0])
                for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            if "daily_harness_rollups" in tables:
                rem = max(0, cap - len(proxy_raw))
                if rem > 0:
                    if before_day_utc is not None:
                        harness_raw = conn.execute(
                            """
                            SELECT * FROM daily_harness_rollups
                             WHERE day_utc >= ? AND day_utc < ?
                             ORDER BY day_utc ASC
                             LIMIT ?
                            """,
                            (since_day_utc, before_day_utc, rem),
                        ).fetchall()
                    else:
                        harness_raw = conn.execute(
                            """
                            SELECT * FROM daily_harness_rollups
                             WHERE day_utc >= ?
                             ORDER BY day_utc ASC
                             LIMIT ?
                            """,
                            (since_day_utc, rem),
                        ).fetchall()
    except Exception:
        return [], True
    finally:
        conn.close()

    out = _rows_to_daily_rollup(proxy_raw, source="proxy")
    if harness_raw:
        out.extend(_rows_to_daily_rollup(harness_raw, source="harness"))
        out.sort(key=lambda r: r.day_utc)
    return out, True
