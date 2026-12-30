"""Nexus unified logs.db SQLite reader & Lens <-> Nexus JSONL log source (D-98)."""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
from typing import Any

from lens.domains.logs.core.records import LogParseContext, ParsedLogLine
from lens.domains.logs.core.registry import LogSourceDefinition
from lens.schemas import (
    LogColumnFilters,
    LogFacetResult,
    LogLineRecord,
    LogSearchResult,
    LogSourceInfo,
)
from lens.trace_context import LENS_NEXUS_CHAT_LOG_FILE, LENS_NEXUS_LOG_FILE

NEXUS_SOURCE_ID = "nexus"
LENS_NEXUS_SOURCE_ID = "lens_nexus"

_LEVEL_RANK = {
    "trace": 5,
    "debug": 10,
    "info": 20,
    "warn": 30,
    "warning": 30,
    "error": 40,
    "err": 40,
}


def resolve_nexus_logs_db_path() -> Path:
    configured = os.environ.get("NEXUS_HOME", "").strip()
    home = Path(configured) if configured else Path.home() / ".nexus"
    return home / "logs" / "logs.db"


def nexus_source_info(db_path: Path | None = None) -> LogSourceInfo:
    path = db_path or resolve_nexus_logs_db_path()
    available = path.is_file()
    return LogSourceInfo(
        id=NEXUS_SOURCE_ID,
        label="Nexus (all services)",
        path=str(path),
        kind="sqlite",
        available=available,
        live=True,
        error=None if available else f"{path} not created yet",
    )


def count_nexus_log_warnings_today(db_path: Path | None = None) -> int | None:
    """Count Nexus warn/error events since local midnight from logs.db (read-only)."""
    path = db_path or resolve_nexus_logs_db_path()
    if path.is_symlink() or not path.is_file():
        return None
    local_now = datetime.now().astimezone()
    midnight = local_now.replace(hour=0, minute=0, second=0, microsecond=0)
    since_ms = int(midnight.timestamp() * 1000)
    try:
        conn = _open_readonly(path)
    except sqlite3.Error:
        return None
    try:
        row = conn.execute(
            "SELECT COUNT(*) FROM log_events WHERE ts_ms >= ? AND LOWER(level) IN ('warn', 'warning', 'error', 'err')",
            (since_ms,),
        ).fetchone()
        return int(row[0]) if row is not None else 0
    except sqlite3.Error:
        return None
    finally:
        conn.close()


def _parse_lens_nexus_line(context: LogParseContext, raw: str) -> ParsedLogLine:
    raw_hash = hashlib.sha256(raw.encode("utf-8", "replace")).hexdigest()[:16]
    line_id = f"{context.source_id}:{context.line_number or 0}:{raw_hash}"
    try:
        obj = json.loads(raw)
    except Exception:
        obj = None
    if not isinstance(obj, dict):
        return ParsedLogLine(
            id=line_id,
            source_id=context.source_id,
            source_path=context.source_path,
            line_number=context.line_number,
            byte_offset=context.byte_offset,
            raw=raw,
            raw_hash=raw_hash,
            content_hash=raw_hash,
            message=raw,
            level="INFO",
            component="lens",
            logger=None,
            session_id=None,
            agent_id=None,
            task_id=None,
            branch_id=None,
            timestamp_text=None,
            timestamp_sort=None,
            sent_at=None,
            seen_at=context.seen_at,
        )

    level = str(obj.get("level") or "info").upper()
    component = str(obj.get("component") or "lens")
    event = str(obj.get("event") or "").strip() or None
    summary = str(obj.get("summary") or raw)
    ts = str(obj.get("ts") or "") or None
    trace_id = str(obj.get("trace_id") or "").strip() or None
    outcome = str(obj.get("outcome") or "").strip() or None
    agent_id = str(obj.get("agent") or "").strip() or None
    session_id = str(obj.get("session_id") or "").strip() or None
    duration_ms = obj.get("duration_ms") if isinstance(obj.get("duration_ms"), int) else None
    display_msg = f"[{event}] {summary}" if event else summary
    return ParsedLogLine(
        id=line_id,
        source_id=context.source_id,
        source_path=context.source_path,
        line_number=context.line_number,
        byte_offset=context.byte_offset,
        raw=raw,
        raw_hash=raw_hash,
        content_hash=raw_hash,
        message=display_msg,
        level=level,
        component=component,
        logger=event,
        session_id=session_id,
        agent_id=agent_id,
        task_id=None,
        branch_id=None,
        timestamp_text=ts,
        timestamp_sort=ts,
        sent_at=ts,
        seen_at=context.seen_at,
        event=event,
        trace_id=trace_id,
        outcome=outcome,
        duration_ms=duration_ms,
    )


def lens_nexus_source(logs_root: Path) -> LogSourceDefinition:
    return LogSourceDefinition(
        id=LENS_NEXUS_SOURCE_ID,
        label="Lens ↔ Nexus bridge",
        kind="file",
        parser=_parse_lens_nexus_line,
        path_factory=lambda: logs_root / LENS_NEXUS_LOG_FILE,
    )


LENS_NEXUS_CHAT_SOURCE_ID = "lens_nexus_chat"


def lens_nexus_chat_source(logs_root: Path) -> LogSourceDefinition:
    return LogSourceDefinition(
        id=LENS_NEXUS_CHAT_SOURCE_ID,
        label="Nexus chat stream",
        kind="file",
        parser=_parse_lens_nexus_line,
        path_factory=lambda: logs_root / LENS_NEXUS_CHAT_LOG_FILE,
    )


def _parse_iso_or_rel_to_ms(raw: str | None) -> int | None:
    if not raw or not raw.strip():
        return None
    s = raw.strip()
    rel = re.fullmatch(r"(\d+)\s*(ms|s|m|h|d|w)", s, re.IGNORECASE)
    if rel:
        amount = int(rel.group(1))
        unit = rel.group(2).lower()
        mult = {
            "ms": 1,
            "s": 1000,
            "m": 60_000,
            "h": 3_600_000,
            "d": 86_400_000,
            "w": 7 * 86_400_000,
        }[unit]
        return int(datetime.now(timezone.utc).timestamp() * 1000) - amount * mult
    if s.isdigit():
        n = int(s)
        return n * 1000 if n < 10_000_000_000 else n
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


def _open_readonly(db_path: Path) -> sqlite3.Connection:
    from lens.plugin.data import open_external_sqlite

    conn = open_external_sqlite(
        db_path,
        caller_plugin="lens.core",
        reason="nexus_logs_db_read",
        mode="ro",
        timeout=2.0,
    )
    conn.row_factory = sqlite3.Row
    return conn


def _load_agent_identity_maps(logs_db_path: Path) -> tuple[dict[str, str], dict[str, set[str]]]:
    """Read-only lookup mapping agent_id <-> display name from sibling gateway.db / nexus.db.

    Never fails queries if the sibling databases are absent, symlinked, or have a different schema.
    """
    id_to_name: dict[str, str] = {}
    lower_name_to_ids: dict[str, set[str]] = {}
    nexus_home = logs_db_path.parent.parent if logs_db_path.parent.name == "logs" else logs_db_path.parent
    candidates = [
        (nexus_home / "gateway.db", "SELECT agent_id, name FROM identities"),
        (nexus_home / "nexus.db", "SELECT agent_id, name FROM agents"),
    ]
    for candidate, query in candidates:
        try:
            if candidate.is_symlink() or not candidate.is_file():
                continue
            conn = _open_readonly(candidate)
            try:
                for row in conn.execute(query).fetchall():
                    aid = str(row[0] or "").strip()
                    name = str(row[1] or "").strip()
                    if not aid or not name:
                        continue
                    id_to_name.setdefault(aid, name)
                    lower_name_to_ids.setdefault(name.lower(), set()).add(aid)
            finally:
                conn.close()
        except (OSError, sqlite3.Error):
            continue
    return id_to_name, lower_name_to_ids


def query_nexus_logs_db(
    *,
    pattern: str = "",
    flags: str = "",
    session_id: str | None = None,
    scope: str = "all",
    since: str | None = None,
    limit: int = 200,
    filters: LogColumnFilters | None = None,
    db_path: Path | None = None,
) -> LogSearchResult:
    path = db_path or resolve_nexus_logs_db_path()
    if not path.is_file():
        return LogSearchResult(lines=[], truncated=False)

    clauses: list[str] = []
    params: list[Any] = []

    if scope == "current_session" and session_id:
        clauses.append("session_id = ?")
        params.append(session_id)

    since_ms = _parse_iso_or_rel_to_ms(since)
    if filters:
        if filters.levels:
            lowered = [lvl.strip().lower() for lvl in filters.levels if lvl.strip()]
            normalized: list[str] = []
            for lvl in lowered:
                normalized.append("warn" if lvl == "warning" else "error" if lvl == "err" else lvl)
            if normalized:
                placeholders = ",".join("?" for _ in normalized)
                clauses.append(f"LOWER(level) IN ({placeholders})")
                params.extend(normalized)
        if filters.components:
            comps = [c.strip() for c in filters.components if c.strip()]
            if comps:
                placeholders = ",".join("?" for _ in comps)
                clauses.append(f"component IN ({placeholders})")
                params.extend(comps)
        if filters.agents:
            agents = [a.strip() for a in filters.agents if a.strip()]
            if agents:
                id_to_name, lower_name_to_ids = _load_agent_identity_maps(path)
                expanded: list[str] = []
                seen_lower: set[str] = set()
                for token in agents:
                    candidates = [token]
                    for mapped_id in sorted(lower_name_to_ids.get(token.lower(), ())):
                        candidates.append(mapped_id)
                    mapped_name = id_to_name.get(token)
                    if mapped_name:
                        candidates.append(mapped_name)
                    for item in candidates:
                        low = item.lower()
                        if low not in seen_lower:
                            seen_lower.add(low)
                            expanded.append(low)
                placeholders = ",".join("?" for _ in expanded)
                clauses.append(f"LOWER(agent) IN ({placeholders})")
                params.extend(expanded)
        if filters.events:
            ev_clauses: list[str] = []
            for ev in filters.events:
                pat = ev.strip()
                if not pat:
                    continue
                if "*" in pat or "?" in pat:
                    ev_clauses.append("event GLOB ?")
                else:
                    ev_clauses.append("event = ?")
                params.append(pat)
            if ev_clauses:
                clauses.append(f"({' OR '.join(ev_clauses)})")
        if filters.trace_id and filters.trace_id.strip():
            clauses.append("trace_id = ?")
            params.append(filters.trace_id.strip())
        if filters.outcomes:
            outcomes = [o.strip().lower() for o in filters.outcomes if o.strip()]
            if outcomes:
                placeholders = ",".join("?" for _ in outcomes)
                clauses.append(f"LOWER(outcome) IN ({placeholders})")
                params.extend(outcomes)
        from_ms = _parse_iso_or_rel_to_ms(filters.time_from)
        if from_ms is not None:
            since_ms = max(since_ms, from_ms) if since_ms is not None else from_ms
        to_ms = _parse_iso_or_rel_to_ms(filters.time_to)
        if to_ms is not None:
            clauses.append("ts_ms <= ?")
            params.append(to_ms)

    if since_ms is not None:
        clauses.append("ts_ms >= ?")
        params.append(since_ms)

    regex: re.Pattern[str] | None = None
    if pattern and pattern.strip():
        re_flags = re.IGNORECASE if ("i" in flags.lower() or not flags) else 0
        try:
            regex = re.compile(pattern, re_flags)
        except re.error as exc:
            return LogSearchResult(lines=[], truncated=False, error=f"Invalid regex: {exc}")

    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    fetch_limit = min(max(1, limit) * (5 if regex else 1) + 1, 5000)
    sql = f"""
        SELECT id, v, ts_ms, ts, level, component, event, summary,
               outcome, trace_id, node, agent, session_id, client_message_id,
               duration_ms, error_json, data_json
        FROM log_events
        {where_sql}
        ORDER BY ts_ms DESC, id DESC
        LIMIT ?
    """
    params.append(fetch_limit)

    try:
        conn = _open_readonly(path)
    except sqlite3.Error as exc:
        return LogSearchResult(lines=[], truncated=False, error=str(exc))

    try:
        rows = conn.execute(sql, params).fetchall()
    except sqlite3.Error as exc:
        return LogSearchResult(lines=[], truncated=False, error=str(exc))
    finally:
        conn.close()

    matched: list[LogLineRecord] = []
    truncated = False
    for row in rows:
        record_dict = {
            "id": row["id"],
            "v": row["v"],
            "ts_ms": row["ts_ms"],
            "ts": row["ts"],
            "level": row["level"],
            "component": row["component"],
            "event": row["event"],
            "summary": row["summary"],
            "outcome": row["outcome"],
            "trace_id": row["trace_id"],
            "node": row["node"],
            "agent": row["agent"],
            "session_id": row["session_id"],
            "client_message_id": row["client_message_id"],
            "duration_ms": row["duration_ms"],
        }
        if row["error_json"]:
            try:
                record_dict["error"] = json.loads(row["error_json"])
            except Exception:
                record_dict["error"] = row["error_json"]
        if row["data_json"]:
            try:
                record_dict["data"] = json.loads(row["data_json"])
            except Exception:
                record_dict["data"] = row["data_json"]
        raw = json.dumps(record_dict, ensure_ascii=False, separators=(",", ":"))
        if regex and not regex.search(raw):
            continue
        if len(matched) >= limit:
            truncated = True
            break
        err_suffix = ""
        if isinstance(record_dict.get("error"), dict):
            err_msg = record_dict["error"].get("message") or ""
            err_code = record_dict["error"].get("code")
            exit_code = record_dict["error"].get("exit_code")
            parts = []
            if err_code:
                parts.append(str(err_code))
            if exit_code is not None:
                parts.append(f"exit={exit_code}")
            if err_msg:
                parts.append(str(err_msg))
            if parts:
                err_suffix = " — " + " · ".join(parts)
        message = f"[{row['event']}] {row['summary']}{err_suffix}"
        raw_hash = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]
        matched.append(
            LogLineRecord(
                id=f"nexus:{row['id']}",
                source_id=NEXUS_SOURCE_ID,
                source_path=str(path),
                line_number=int(row["id"]),
                raw=raw,
                raw_hash=raw_hash,
                content_hash=raw_hash,
                message=message,
                level=str(row["level"] or "info").upper(),
                component=str(row["component"] or "nexus"),
                logger=str(row["event"] or ""),
                session_id=row["session_id"],
                agent_id=row["agent"],
                timestamp_text=row["ts"],
                timestamp_sort=row["ts"],
                seen_at=row["ts"],
                event=row["event"],
                trace_id=row["trace_id"],
                outcome=row["outcome"],
                duration_ms=row["duration_ms"],
            )
        )

    matched.reverse()
    return LogSearchResult(lines=matched, truncated=truncated)


def facets_nexus_logs_db(
    *,
    session_id: str | None = None,
    scope: str = "all",
    db_path: Path | None = None,
) -> LogFacetResult:
    path = db_path or resolve_nexus_logs_db_path()
    if not path.is_file():
        return LogFacetResult(sources=[NEXUS_SOURCE_ID])
    try:
        conn = _open_readonly(path)
    except sqlite3.Error:
        return LogFacetResult(sources=[NEXUS_SOURCE_ID])

    where = "WHERE session_id = ?" if (scope == "current_session" and session_id) else ""
    params = [session_id] if (scope == "current_session" and session_id) else []
    try:
        levels = [
            str(r[0]).upper()
            for r in conn.execute(
                f"SELECT DISTINCT level FROM log_events {where} ORDER BY level", params
            ).fetchall()
            if r[0]
        ]
        components = [
            str(r[0])
            for r in conn.execute(
                f"SELECT DISTINCT component FROM log_events {where} ORDER BY component LIMIT 100",
                params,
            ).fetchall()
            if r[0]
        ]
        raw_agents = [
            str(r[0])
            for r in conn.execute(
                f"SELECT DISTINCT agent FROM log_events {where} ORDER BY agent LIMIT 200",
                params,
            ).fetchall()
            if r[0]
        ]
        id_to_name, _ = _load_agent_identity_maps(path)
        agents_set: list[str] = []
        seen_agents: set[str] = set()
        for raw_agent in raw_agents:
            display = id_to_name.get(raw_agent)
            if display and display not in seen_agents:
                seen_agents.add(display)
                agents_set.append(display)
            if raw_agent not in seen_agents:
                seen_agents.add(raw_agent)
                agents_set.append(raw_agent)
        agents = agents_set
        events = [
            str(r[0])
            for r in conn.execute(
                f"SELECT DISTINCT event FROM log_events {where} ORDER BY event LIMIT 200",
                params,
            ).fetchall()
            if r[0]
        ]
        outcomes = [
            str(r[0])
            for r in conn.execute(
                f"SELECT DISTINCT outcome FROM log_events {where} ORDER BY outcome LIMIT 32",
                params,
            ).fetchall()
            if r[0]
        ]
        bounds = conn.execute(
            f"SELECT MIN(ts), MAX(ts) FROM log_events {where}", params
        ).fetchone()
        return LogFacetResult(
            sources=[NEXUS_SOURCE_ID],
            levels=levels,
            components=components,
            agents=agents,
            events=events,
            outcomes=outcomes,
            min_time=bounds[0] if bounds else None,
            max_time=bounds[1] if bounds else None,
        )
    except sqlite3.Error:
        return LogFacetResult(sources=[NEXUS_SOURCE_ID])
    finally:
        conn.close()
