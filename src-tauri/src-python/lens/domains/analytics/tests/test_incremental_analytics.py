"""Regression tests for incremental daily analytics rollups & active PACT delta caching."""

from __future__ import annotations

from datetime import datetime, timezone as dt_timezone
import json
import os
from pathlib import Path
import sqlite3
import stat
from typing import Any

import pytest

from lens.domains.analytics import cache, engine, harness_sources, pricing, rollups, sources
from lens.domains.analytics.schemas import AnalyticsConfig, BudgetRule


def _iso(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000.0, dt_timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _day(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000.0, dt_timezone.utc).strftime("%Y-%m-%d")


def _seed_logs_db(logs_db: Path, rows: list[tuple[int, str, str, dict[str, Any]]]) -> None:
    conn = sqlite3.connect(str(logs_db))
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS log_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts_ms INTEGER NOT NULL,
            event TEXT NOT NULL,
            agent TEXT,
            session_id TEXT,
            duration_ms INTEGER,
            data_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_log_events_event ON log_events (event, ts_ms DESC);
        """
    )
    for ts_ms, agent, session_id, data in rows:
        conn.execute(
            "INSERT INTO log_events (ts_ms, event, agent, session_id, duration_ms, data_json) VALUES (?, 'proxy.usage.observed', ?, ?, ?, ?)",
            (ts_ms, agent, session_id, data.get("latency_ms"), json.dumps(data)),
        )
    conn.commit()
    conn.close()


def _seed_gateway_db(gw_db: Path, *, thread_id: str, agent_id: str, session_id: str, agent_name: str, now_ms: int) -> None:
    conn = sqlite3.connect(str(gw_db))
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS runtime_descriptors (
            agent_id TEXT,
            session_id TEXT,
            harness TEXT,
            native_resume_key TEXT,
            updated_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS identities (
            agent_id TEXT PRIMARY KEY,
            name TEXT
        );
        """
    )
    conn.execute(
        "INSERT INTO runtime_descriptors (agent_id, session_id, harness, native_resume_key, updated_at) VALUES (?, ?, 'codex', ?, ?)",
        (agent_id, session_id, thread_id, now_ms),
    )
    conn.execute(
        "INSERT OR REPLACE INTO identities (agent_id, name) VALUES (?, ?)",
        (agent_id, agent_name),
    )
    conn.commit()
    conn.close()


def _write_rollout(
    codex_home: Path,
    rel_dir: str,
    filename: str,
    lines: list[dict[str, Any]],
    *,
    mtime_secs: float,
) -> Path:
    path = codex_home / "sessions" / rel_dir / filename
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        for obj in lines:
            fh.write(json.dumps(obj) + "\n")
    os.utime(path, (mtime_secs, mtime_secs))
    return path


def _tc_event(ts_ms: int, *, last_in: int, last_cached: int, last_out: int, tot_in: int, tot_cached: int, tot_out: int) -> dict[str, Any]:
    return {
        "timestamp": _iso(ts_ms),
        "type": "event_msg",
        "payload": {
            "type": "token_count",
            "info": {
                "last_token_usage": {
                    "input_tokens": last_in,
                    "cached_input_tokens": last_cached,
                    "output_tokens": last_out,
                },
                "total_token_usage": {
                    "input_tokens": tot_in,
                    "cached_input_tokens": tot_cached,
                    "output_tokens": tot_out,
                    "total_tokens": tot_in + tot_out,
                },
            },
        },
    }


def _create_pact_db(pact_db: Path, records: list[tuple[str, str, str, int, str, str]], episodes: list[tuple[str, str, int, int, int, str]]) -> None:
    pact_db.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(pact_db))
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS memory_records (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            node_id TEXT NOT NULL,
            day_utc TEXT NOT NULL,
            session_id TEXT NOT NULL,
            who_name TEXT NOT NULL,
            timestamp_ms INTEGER NOT NULL,
            ticket_refs TEXT,
            project TEXT,
            model TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_records_day_utc ON memory_records (day_utc, timestamp_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_records_node ON memory_records (node_id);

        CREATE TABLE IF NOT EXISTS memory_episodes (
            episode_id TEXT PRIMARY KEY,
            identity_id TEXT,
            started_at_ms INTEGER,
            ended_at_ms INTEGER,
            turn_count INTEGER,
            about_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_episodes_time ON memory_episodes (started_at_ms DESC, ended_at_ms DESC);

        CREATE TABLE IF NOT EXISTS episode_nodes (
            episode_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            record_seq INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_episode_nodes_ep ON episode_nodes (episode_id, record_seq);
        """
    )
    for idx, (node_id, session_id, who_name, ts_ms, ticket_refs, project) in enumerate(records):
        conn.execute(
            "INSERT INTO memory_records (node_id, day_utc, session_id, who_name, timestamp_ms, ticket_refs, project, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (node_id, _day(ts_ms), session_id, who_name, ts_ms, ticket_refs, project, "claude-sonnet-4-6"),
        )
        if episodes:
            conn.execute(
                "INSERT INTO episode_nodes (episode_id, node_id, record_seq) VALUES (?, ?, ?)",
                (episodes[0][0], node_id, idx),
            )
    for ep in episodes:
        conn.execute(
            "INSERT OR REPLACE INTO memory_episodes (episode_id, identity_id, started_at_ms, ended_at_ms, turn_count, about_json) VALUES (?, ?, ?, ?, ?, ?)",
            ep,
        )
    conn.commit()
    conn.close()


def test_pact_active_wal_delta_cursor_resumes_without_full_rescan_and_recovers_on_rotation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Active PACT WAL appends use `seq > last_seq` delta reads (both RAM & disk)
    instead of rescanning the DB, and DB rotation/recreate recovers cleanly."""
    pact_db = tmp_path / "pact" / "memory.sqlite"
    cache_db = tmp_path / "analytics-cache.sqlite3"
    now_ms = 1_797_510_000_000  #
    t1 = now_ms - 120_000
    t2 = now_ms - 30_000

    _create_pact_db(
        pact_db,
        records=[("n-1", "s-1", "validator", t1, "T-1790", "proj-lens")],
        episodes=[("ep-1", "validator", t1 - 5_000, t1 + 5_000, 1, json.dumps({"ticket_refs": ["T-1790"], "project": "proj-lens"}))],
    )

    sources._PACT_DB_CACHE.clear()
    eps1, turns1, avail1 = sources.read_pact_activity(
        since_ms=now_ms - 86_400_000,
        until_ms=now_ms,
        pact_db_path=pact_db,
        cache_db_path=cache_db,
    )
    assert avail1 is True
    assert len(eps1) == 1 and eps1[0].turn_count == 1 and eps1[0].session_ids == {"s-1"}
    assert len(turns1) == 1 and turns1[0].ticket_refs == ["T-1790"]

    # Append a new turn + update active episode in WAL mode.
    conn = sqlite3.connect(str(pact_db))
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute(
        "INSERT INTO memory_records (node_id, day_utc, session_id, who_name, timestamp_ms, ticket_refs, project, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ("n-2", _day(t2), "s-1", "validator", t2, "T-1791", "proj-lens", "claude-sonnet-4-6"),
    )
    conn.execute(
        "UPDATE memory_episodes SET ended_at_ms = ?, turn_count = 2 WHERE episode_id = 'ep-1'",
        (t2 + 5_000,),
    )
    conn.commit()
    conn.close()

    # Clear RAM cache to prove disk-persisted `last_seq` also takes the delta path across restarts.
    sources._PACT_DB_CACHE.clear()
    full_calls = 0
    delta_calls = 0
    orig_full = sources._read_single_pact_db
    orig_delta = sources._read_pact_db_delta

    def _count_full(*args: Any, **kwargs: Any) -> Any:
        nonlocal full_calls
        full_calls += 1
        return orig_full(*args, **kwargs)

    def _count_delta(*args: Any, **kwargs: Any) -> Any:
        nonlocal delta_calls
        delta_calls += 1
        return orig_delta(*args, **kwargs)

    monkeypatch.setattr(sources, "_read_single_pact_db", _count_full)
    monkeypatch.setattr(sources, "_read_pact_db_delta", _count_delta)

    eps2, turns2, _ = sources.read_pact_activity(
        since_ms=now_ms - 86_400_000,
        until_ms=now_ms,
        pact_db_path=pact_db,
        cache_db_path=cache_db,
    )
    assert delta_calls == 1
    assert full_calls == 0
    assert len(turns2) == 2
    assert turns2[1].ticket_refs == ["T-1791"]
    assert len(eps2) == 1 and eps2[0].turn_count == 2 and eps2[0].ended_at_ms == t2 + 5_000

    # Simulate DB rotation/recreate (max_seq drops back to 1 < prior.last_seq=2):
    # delta returns None and falls back cleanly to _read_single_pact_db.
    for suf in ("", "-wal", "-shm"):
        Path(str(pact_db) + suf).unlink(missing_ok=True)
    _create_pact_db(
        pact_db,
        records=[("n-fresh", "s-2", "validator", now_ms - 5_000, "T-1792", "proj-lens")],
        episodes=[("ep-fresh", "validator", now_ms - 10_000, now_ms - 1_000, 1, json.dumps({"ticket_refs": ["T-1792"]}))],
    )
    eps3, turns3, _ = sources.read_pact_activity(
        since_ms=now_ms - 86_400_000,
        until_ms=now_ms,
        pact_db_path=pact_db,
        cache_db_path=cache_db,
    )
    assert full_calls == 1
    assert len(turns3) == 1 and turns3[0].ticket_refs == ["T-1792"]
    assert len(eps3) == 1 and eps3[0].episode_id == "ep-fresh"


def test_pact_capped_read_deterministically_keeps_newest_turns(tmp_path: Path) -> None:
    """Capped PACT reads always order newest-first so latest activity is never dropped."""
    pact_db = tmp_path / "pact" / "memory.sqlite"
    now_ms = 1_797_510_000_000
    records = [
        (f"n-{i}", "s-1", "validator", now_ms - (20 - i) * 60_000, f"T-{1700 + i}", "proj-lens")
        for i in range(10)
    ]
    _create_pact_db(pact_db, records=records, episodes=[])

    _, turns, opened, _, turns_capped, last_seq = sources._read_single_pact_db(
        pact_db,
        since_ms=now_ms - 86_400_000,
        until_ms=now_ms,
        since_day_utc=_day(now_ms - 86_400_000),
        until_day_utc=_day(now_ms),
        day_list_utc=[_day(now_ms - 86_400_000), _day(now_ms)],
        max_turns=3,
        max_episodes=0,
    )
    assert opened is True
    assert turns_capped is True
    assert last_seq == 10
    assert len(turns) == 3
    assert sorted(t.timestamp_ms for t in turns) == [
        now_ms - 13 * 60_000,
        now_ms - 12 * 60_000,
        now_ms - 11 * 60_000,
    ]


def test_incremental_daily_rollups_match_raw_and_skip_historical_scans(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Multi-day proxy + Codex direct-harness totals match raw-only computation,
    include weekly budgets and 7d sparklines, skip historical raw scans on warm refresh,
    and fold only the newly completed day on UTC midnight rollover."""
    day_ms = 86_400_000
    now_ms = 1_797_510_000_000  # ~12:20Z

    logs_db = tmp_path / "logs.db"
    gw_db = tmp_path / "gateway.db"
    codex_home = tmp_path / "codex_home"
    cfg_path = tmp_path / "analytics-config.json"
    rollup_db = tmp_path / "analytics-rollups.sqlite3"
    cache_db = tmp_path / "analytics-cache.sqlite3"
    missing_pact = tmp_path / "missing-pact"
    missing_board = tmp_path / "missing-board.sqlite3"
    missing_nexus = tmp_path / "missing-nexus.db"

    pricing.save_analytics_config(
        AnalyticsConfig(
            budgets=[
                BudgetRule(
                    id="b-weekly",
                    label="Weekly Global",
                    scopeKind="global",
                    scopeId="",
                    period="weekly",
                    limitUsd=10.0,
                    warnAtPct=80.0,
                    enabled=True,
                )
            ]
        ),
        cfg_path,
    )

    # Proxy events across day -20, day -4, day -2 (historical) + today (raw tail).
    proxy_rows = [
        (
            now_ms - 20 * day_ms,
            "a_validator",
            "s_validator_1",
            {"provider": "anthropic", "harness": "claude", "model": "claude-sonnet-4-6", "status": 200, "latency_ms": 500, "input_tokens": 1_000, "output_tokens": 500},
        ),
        (
            now_ms - 4 * day_ms,
            "a_validator",
            "s_validator_2",
            {"provider": "anthropic", "harness": "claude", "model": "claude-sonnet-4-6", "status": 200, "latency_ms": 600, "input_tokens": 2_000, "output_tokens": 1_000},
        ),
        (
            now_ms - 2 * day_ms,
            "a_maintainer",
            "s_maintainer_1",
            {"provider": "anthropic", "harness": "claude", "model": "claude-sonnet-4-6", "status": 500, "latency_ms": 400, "input_tokens": 500, "output_tokens": 200},
        ),
        (
            now_ms - 3_600_000,
            "a_validator",
            "s_validator_3",
            {"provider": "anthropic", "harness": "claude", "model": "claude-sonnet-4-6", "status": 200, "latency_ms": 700, "input_tokens": 3_000, "output_tokens": 1_000},
        ),
    ]
    _seed_logs_db(logs_db, proxy_rows)

    # Codex direct-harness events on day -15, day -3 (historical) + today (raw tail).
    tid_old = "019f0000-0000-7000-8000-000000000010"
    tid_cur = "019f0000-0000-7000-8000-000000000011"
    _seed_gateway_db(gw_db, thread_id=tid_old, agent_id="a_engineer", session_id="s_engineer_1", agent_name="engineer", now_ms=now_ms)
    _seed_gateway_db(gw_db, thread_id=tid_cur, agent_id="a_engineer", session_id="s_engineer_2", agent_name="engineer", now_ms=now_ms)

    _write_rollout(
        codex_home,
        "2026/12/02",
        f"rollout-2026-12-02T00-00-00-{tid_old}.jsonl",
        [
            {"timestamp": _iso(now_ms - 15 * day_ms), "type": "session_meta", "payload": {"id": tid_old, "model_provider": "openai"}},
            {"timestamp": _iso(now_ms - 15 * day_ms), "type": "turn_context", "payload": {"model": "gpt-5.4"}},
            _tc_event(now_ms - 15 * day_ms, last_in=4_000, last_cached=1_000, last_out=500, tot_in=4_000, tot_cached=1_000, tot_out=500),
            _tc_event(now_ms - 3 * day_ms, last_in=2_000, last_cached=0, last_out=400, tot_in=6_000, tot_cached=1_000, tot_out=900),
        ],
        mtime_secs=(now_ms - 3 * day_ms) / 1000.0,
    )
    cur_rollout = _write_rollout(
        codex_home,
        "2026/12/17",
        f"rollout-2026-12-17T08-00-00-{tid_cur}.jsonl",
        [
            {"timestamp": _iso(now_ms - 2 * 3_600_000), "type": "session_meta", "payload": {"id": tid_cur, "model_provider": "openai"}},
            {"timestamp": _iso(now_ms - 2 * 3_600_000), "type": "turn_context", "payload": {"model": "gpt-5.4"}},
            _tc_event(now_ms - 2 * 3_600_000, last_in=1_500, last_cached=500, last_out=300, tot_in=1_500, tot_cached=500, tot_out=300),
        ],
        mtime_secs=(now_ms - 2 * 3_600_000) / 1000.0,
    )

    harness_sources._ROLLOUT_CACHE.clear()
    harness_sources._META_CACHE.clear()

    # Baseline: pure raw computation without rollups (pass config_path=None + custom budget not needed for raw check).
    # Build expected totals directly via engine with rollup_db_path symlinked (fails closed to full raw!).
    symlink_rollup = tmp_path / "symlink-rollup.sqlite3"
    os.symlink(tmp_path / "nonexistent-target", symlink_rollup)

    for win in ("24h", "7d", "30d", "90d"):
        raw_res = engine.compute_analytics_summary(
            window=win,
            timezone="UTC",
            now_ms=now_ms,
            logs_db_path=logs_db,
            pact_db_path=missing_pact,
            board_db_path=missing_board,
            config_path=cfg_path,
            rollup_db_path=symlink_rollup,
            cache_db_path=cache_db,
            codex_homes=[codex_home],
            gateway_db_path=gw_db,
            nexus_db_path=missing_nexus,
        )
        inc_res = engine.compute_analytics_summary(
            window=win,
            timezone="UTC",
            now_ms=now_ms,
            logs_db_path=logs_db,
            pact_db_path=missing_pact,
            board_db_path=missing_board,
            config_path=cfg_path,
            rollup_db_path=rollup_db,
            cache_db_path=cache_db,
            codex_homes=[codex_home],
            gateway_db_path=gw_db,
            nexus_db_path=missing_nexus,
        )
        assert inc_res.totals.requests == raw_res.totals.requests, f"requests mismatch on {win}"
        assert inc_res.totals.error_requests == raw_res.totals.error_requests, f"errors mismatch on {win}"
        assert inc_res.totals.total_tokens == raw_res.totals.total_tokens, f"tokens mismatch on {win}"
        assert inc_res.totals.cost_usd == pytest.approx(raw_res.totals.cost_usd, abs=1e-6), f"cost mismatch on {win}"
        assert inc_res.sources.harness_usage_available is True
        # Weekly budget includes rolled-up historical days (day -4, -3, -2) + today!
        assert len(inc_res.budgets) == 1
        assert inc_res.budgets[0].spent_usd == pytest.approx(raw_res.budgets[0].spent_usd, abs=1e-6)
        # 7d sparklines on by_agent include rolled-up historical days too!
        raw_sparks = {a.agent_id: a.daily_tokens for a in raw_res.by_agent}
        inc_sparks = {a.agent_id: a.daily_tokens for a in inc_res.by_agent}
        assert inc_sparks == raw_sparks, f"7d sparkline mismatch on {win}"

    # Verify rollup DB permissions (0600) and zero response_cache table in analytics-cache.sqlite3.
    assert stat.S_IMODE(rollup_db.stat().st_mode) == 0o600
    c_conn = sqlite3.connect(str(cache_db))
    c_tables = {r[0] for r in c_conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
    c_conn.close()
    assert "response_cache" not in c_tables

    # Agent-scoped incremental query matches raw too.
    builder_raw = engine.compute_agent_usage(
        agent_id="a_engineer",
        window="30d",
        timezone="UTC",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=missing_pact,
        board_db_path=missing_board,
        config_path=cfg_path,
        rollup_db_path=symlink_rollup,
        cache_db_path=cache_db,
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        nexus_db_path=missing_nexus,
    )
    builder_inc = engine.compute_agent_usage(
        agent_id="a_engineer",
        window="30d",
        timezone="UTC",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=missing_pact,
        board_db_path=missing_board,
        config_path=cfg_path,
        rollup_db_path=rollup_db,
        cache_db_path=cache_db,
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        nexus_db_path=missing_nexus,
    )
    assert builder_inc.totals.requests == builder_raw.totals.requests == 3
    assert builder_inc.totals.total_tokens == builder_raw.totals.total_tokens

    # Warm refresh check: append a brand-new turn to today's rollout AND create a brand-new today rollout;
    # neither should trigger historical harness rollup rebuilds or raw scans before raw_tail_start_ms!
    raw_tail_start_ms = rollups.utc_day_start_ms(rollups.utc_day_str(now_ms - day_ms))
    with cur_rollout.open("a", encoding="utf-8") as fh:
        fh.write(
            json.dumps(
                _tc_event(now_ms - 1_800_000, last_in=1_000, last_cached=0, last_out=200, tot_in=2_500, tot_cached=500, tot_out=500)
            )
            + "\n"
        )
    os.utime(cur_rollout, (now_ms / 1000.0, now_ms / 1000.0))

    tid_brand_new = "019f0000-0000-7000-8000-000000000012"
    _seed_gateway_db(gw_db, thread_id=tid_brand_new, agent_id="a_engineer", session_id="s_engineer_3", agent_name="engineer", now_ms=now_ms)
    _write_rollout(
        codex_home,
        "2026/12/17",
        f"rollout-2026-12-17T12-00-00-{tid_brand_new}.jsonl",
        [
            {"timestamp": _iso(now_ms - 600_000), "type": "session_meta", "payload": {"id": tid_brand_new, "model_provider": "openai"}},
            {"timestamp": _iso(now_ms - 600_000), "type": "turn_context", "payload": {"model": "gpt-5.4"}},
            _tc_event(now_ms - 600_000, last_in=500, last_cached=0, last_out=100, tot_in=500, tot_cached=0, tot_out=100),
        ],
        mtime_secs=(now_ms - 600_000) / 1000.0,
    )

    seen_proxy_since: list[int] = []
    seen_harness_rollup_reads: list[tuple[int, int]] = []
    orig_read_proxy = engine.read_proxy_usage_events
    orig_rollup_harness_read = rollups.read_codex_harness_usage_events

    def _spy_proxy(*args: Any, **kwargs: Any) -> Any:
        seen_proxy_since.append(int(kwargs["since_ms"]))
        return orig_read_proxy(*args, **kwargs)

    def _spy_rollup_harness(*args: Any, **kwargs: Any) -> Any:
        seen_harness_rollup_reads.append((int(kwargs["since_ms"]), int(kwargs["until_ms"])))
        return orig_rollup_harness_read(*args, **kwargs)

    monkeypatch.setattr(engine, "read_proxy_usage_events", _spy_proxy)
    monkeypatch.setattr(rollups, "read_codex_harness_usage_events", _spy_rollup_harness)

    warm_90d = engine.compute_analytics_summary(
        window="90d",
        timezone="UTC",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=missing_pact,
        board_db_path=missing_board,
        config_path=cfg_path,
        rollup_db_path=rollup_db,
        cache_db_path=cache_db,
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        nexus_db_path=missing_nexus,
    )
    # 4 proxy + 5 harness (2 old + 2 cur + 1 brand-new) = 9 requests, zero historical rebuilds!
    assert warm_90d.totals.requests == 9
    assert seen_proxy_since == [raw_tail_start_ms]
    assert seen_harness_rollup_reads == []

    # Advance clock past UTC midnight by 2 days -> ONLY the newly completed day(s) are read by harness rollup sync!
    later_now_ms = now_ms + 2 * day_ms
    next_90d = engine.compute_analytics_summary(
        window="90d",
        timezone="UTC",
        now_ms=later_now_ms,
        logs_db_path=logs_db,
        pact_db_path=missing_pact,
        board_db_path=missing_board,
        config_path=cfg_path,
        rollup_db_path=rollup_db,
        cache_db_path=cache_db,
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        nexus_db_path=missing_nexus,
    )
    assert next_90d.totals.requests == 9
    assert len(seen_harness_rollup_reads) == 1
    sync_lo, sync_hi = seen_harness_rollup_reads[0]
    # Rolled incrementally from previous before_day up to new before_day — NOT 95 days!
    assert sync_lo == raw_tail_start_ms
    assert sync_hi == rollups.utc_day_start_ms(rollups.utc_day_str(later_now_ms - day_ms)) - 1


def test_cold_boot_partial_rollup_cap_fails_closed_no_undercount(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bug #1 regression: if sync_daily_rollups hits MAX_SYNC_EVENTS_PER_CALL before
    catching up to max_log_id, engine fails closed to raw reads (zero silent undercount)."""
    day_ms = 86_400_000
    now_ms = 1_797_510_000_000
    logs_db = tmp_path / "logs.db"
    cfg_path = tmp_path / "analytics-config.json"
    rollup_db = tmp_path / "analytics-rollups.sqlite3"
    cache_db = tmp_path / "analytics-cache.sqlite3"

    rows = [
        (
            now_ms - d * day_ms,
            "a_validator",
            f"s_{i}",
            {"provider": "anthropic", "harness": "claude", "model": "claude-sonnet-4-6", "status": 200, "latency_ms": 200, "input_tokens": 100, "output_tokens": 50},
        )
        for i, d in enumerate([10, 9, 8, 7, 6, 5, 4, 3, 2, 0, 0, 0])
    ]
    _seed_logs_db(logs_db, rows)
    sources._PROXY_LOG_CACHE.clear()

    # Cap sync to 4 rows per call so call #1 only ingests 4/12 rows (partial cold backfill).
    monkeypatch.setattr(rollups, "MAX_SYNC_EVENTS_PER_CALL", 4)
    res_partial = engine.compute_analytics_summary(
        window="30d",
        timezone="UTC",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=tmp_path / "no-pact",
        board_db_path=tmp_path / "no-board.sqlite3",
        config_path=cfg_path,
        rollup_db_path=rollup_db,
        cache_db_path=cache_db,
    )
    assert res_partial.totals.requests == 12
    assert res_partial.totals.total_tokens == 12 * 150

    # Once uncapped and caught up, incremental rollups activate and keep exact same 12 requests.
    monkeypatch.setattr(rollups, "MAX_SYNC_EVENTS_PER_CALL", 100_000)
    ok, caught_up = rollups.sync_daily_rollups_with_status(
        logs_db_path=logs_db,
        rollup_db_path=rollup_db,
        now_ms=now_ms,
    )
    assert ok is True and caught_up is True
    res_full = engine.compute_analytics_summary(
        window="30d",
        timezone="UTC",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=tmp_path / "no-pact",
        board_db_path=tmp_path / "no-board.sqlite3",
        config_path=cfg_path,
        rollup_db_path=rollup_db,
        cache_db_path=cache_db,
    )
    assert res_full.totals.requests == 12
    assert res_full.totals.total_tokens == 12 * 150


def test_harness_rollup_dedupe_survives_over_50k_proxy_cap(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bug #2 regression: older proxy-routed Codex events past MAX_USAGE_EVENTS are still
    deduplicated during harness rollup rebuilds (zero 30d/90d double-counting)."""
    day_ms = 86_400_000
    now_ms = 1_797_510_000_000
    old_ts = now_ms - 20 * day_ms

    logs_db = tmp_path / "logs.db"
    gw_db = tmp_path / "gateway.db"
    codex_home = tmp_path / "codex_home"
    cfg_path = tmp_path / "analytics-config.json"
    rollup_db = tmp_path / "analytics-rollups.sqlite3"
    cache_db = tmp_path / "analytics-cache.sqlite3"

    # 1 older proxy-routed Codex event on day -20, buried behind 6 newer Claude proxy events.
    proxy_rows = [
        (
            old_ts,
            "a_engineer",
            "s_engineer_proxy",
            {"provider": "openai", "harness": "codex", "model": "gpt-5.4", "status": 200, "latency_ms": 300, "input_tokens": 1_000, "output_tokens": 200, "cache_read_tokens": 0},
        ),
    ] + [
        (
            now_ms - (6 - i) * 3_600_000,
            "a_validator",
            f"s_validator_{i}",
            {"provider": "anthropic", "harness": "claude", "model": "claude-sonnet-4-6", "status": 200, "latency_ms": 200, "input_tokens": 100, "output_tokens": 50},
        )
        for i in range(6)
    ]
    _seed_logs_db(logs_db, proxy_rows)

    tid_proxy = "019f0000-0000-7000-8000-000000000021"
    tid_direct = "019f0000-0000-7000-8000-000000000022"
    _seed_gateway_db(gw_db, thread_id=tid_proxy, agent_id="a_engineer", session_id="s_engineer_proxy", agent_name="engineer", now_ms=now_ms)
    _seed_gateway_db(gw_db, thread_id=tid_direct, agent_id="a_maintainer", session_id="s_maintainer_direct", agent_name="maintainer", now_ms=now_ms)

    # Matching proxy-routed rollout (MUST be deduped against old_ts proxy row, NOT double-counted)
    _write_rollout(
        codex_home,
        "2026/11/27",
        f"rollout-2026-11-27T00-00-00-{tid_proxy}.jsonl",
        [
            {"timestamp": _iso(old_ts), "type": "session_meta", "payload": {"id": tid_proxy, "model_provider": "nexus_proxy"}},
            {"timestamp": _iso(old_ts), "type": "turn_context", "payload": {"model": "gpt-5.4"}},
            _tc_event(old_ts, last_in=1_000, last_cached=0, last_out=200, tot_in=1_000, tot_cached=0, tot_out=200),
        ],
        mtime_secs=old_ts / 1000.0,
    )
    # Genuine direct-harness rollout on day -20 (MUST be kept in daily_harness_rollups)
    _write_rollout(
        codex_home,
        "2026/11/27",
        f"rollout-2026-11-27T01-00-00-{tid_direct}.jsonl",
        [
            {"timestamp": _iso(old_ts + 3_600_000), "type": "session_meta", "payload": {"id": tid_direct, "model_provider": "openai"}},
            {"timestamp": _iso(old_ts + 3_600_000), "type": "turn_context", "payload": {"model": "gpt-5.4"}},
            _tc_event(old_ts + 3_600_000, last_in=3_000, last_cached=0, last_out=500, tot_in=3_000, tot_cached=0, tot_out=500),
        ],
        mtime_secs=(old_ts + 3_600_000) / 1000.0,
    )

    harness_sources._ROLLOUT_CACHE.clear()
    harness_sources._META_CACHE.clear()
    sources._PROXY_LOG_CACHE.clear()

    # Force a tiny raw proxy cap (3 rows) — would truncate before day -20 if read_proxy_usage_events were used for dedupe!
    monkeypatch.setattr(sources, "MAX_USAGE_EVENTS", 3)
    res = engine.compute_analytics_summary(
        window="30d",
        timezone="UTC",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=tmp_path / "no-pact",
        board_db_path=tmp_path / "no-board.sqlite3",
        config_path=cfg_path,
        rollup_db_path=rollup_db,
        cache_db_path=cache_db,
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        nexus_db_path=tmp_path / "no-nexus.db",
    )
    # Exact total: 1 old Codex proxy (1200) + 1 old direct Codex harness (3500) + 3 newest capped raw tail (or 6 if uncapped).
    # Specifically verify daily_harness_rollups contains ONLY the 1 direct harness row (zero double-counting of tid_proxy)!
    conn = sqlite3.connect(str(rollup_db))
    h_rows = conn.execute("SELECT agent_id, requests, input_tokens, output_tokens FROM daily_harness_rollups").fetchall()
    conn.close()
    assert len(h_rows) == 1
    assert h_rows[0] == ("a_maintainer", 1, 3_000, 500)
    assert res.sources.harness_usage_available is True


def test_mid_list_pact_turn_insertion_invalidates_attribution(tmp_path: Path) -> None:
    """Bug #3 regression: inserting a PACT turn with ts < turn_last_ts (multi-DB merge)
    re-attributes affected events instead of skipping behind turn_last_ts."""
    now_ms = 1_797_510_000_000
    board_db = tmp_path / "board.sqlite3"
    conn = sqlite3.connect(str(board_db))
    conn.executescript("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);")
    conn.execute("INSERT INTO projects VALUES ('p1', 'Lens')")
    conn.commit()
    conn.close()

    sources._BOARD_CACHE.clear()
    engine._ATTR_CACHE.clear()
    board = sources.read_board_context(now_ms=now_ms, board_db_path=board_db)
    assert board.cache_fp is not None
    cfg = AnalyticsConfig()

    e1 = sources.RawUsageEvent(
        id="nexus-usage:1", ts_ms=now_ms - 600_000, agent_id="a_validator", session_id="s_1",
        provider="anthropic", harness="claude", account_ref=None, model="claude-sonnet-4-6",
        status=200, latency_ms=100, input_tokens=100, output_tokens=50, cache_read_tokens=0, cache_creation_tokens=0,
    )
    e2 = sources.RawUsageEvent(
        id="nexus-usage:2", ts_ms=now_ms - 10_000, agent_id="a_validator", session_id="s_2",
        provider="anthropic", harness="claude", account_ref=None, model="claude-sonnet-4-6",
        status=200, latency_ms=100, input_tokens=100, output_tokens=50, cache_read_tokens=0, cache_creation_tokens=0,
    )

    t_early = sources.PactTurnStamp("s_other", "other", now_ms - 900_000, ["T-1000"], "p1", None)
    t_late = sources.PactTurnStamp("s_2", "validator", now_ms - 10_000, ["T-2000"], "p1", None)
    att1 = engine._attribute_events([e1, e2], [], [t_early, t_late], board, cfg)
    assert att1[0].ticket_ref is None
    assert att1[1].ticket_ref == "T-2000"

    # Another agent's PACT DB flushes a mid-list turn at ts = now_ms - 600_000 (< t_late.timestamp_ms)!
    t_mid = sources.PactTurnStamp("s_1", "validator", now_ms - 600_000, ["T-9999"], "p1", None)
    att2 = engine._attribute_events([e1, e2], [], [t_early, t_mid, t_late], board, cfg)
    assert att2[0].ticket_ref == "T-9999"
    assert att2[0].attribution_source == "pact_episode"
    assert att2[1].ticket_ref == "T-2000"


def test_open_board_interval_advances_without_stale_attr_cache(tmp_path: Path) -> None:
    """Bug #4 regression: advancing now_ms (T1 -> T2) without board DB writes refreshes
    open interval end_ms so brand-new events at T2 still match the open board ticket."""
    t0 = 1_797_500_000_000
    t1 = t0 + 60_000
    t2 = t1 + 600_000

    board_db = tmp_path / "board.sqlite3"
    conn = sqlite3.connect(str(board_db))
    conn.executescript(
        """
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE action_items (
            id TEXT PRIMARY KEY, ref_number INTEGER, title TEXT, project_id TEXT,
            status TEXT, assignee_json TEXT, created_at INTEGER, completed_at INTEGER
        );
        CREATE TABLE action_item_updates (
            id TEXT PRIMARY KEY, item_id TEXT, kind TEXT, body TEXT, author TEXT, created_at INTEGER
        );
        """
    )
    conn.execute("INSERT INTO projects VALUES ('p1', 'Lens')")
    conn.execute(
        "INSERT INTO action_items VALUES ('item-1', 8888, 'Open ticket', 'p1', 'in_progress', ?, ?, NULL)",
        (json.dumps({"id": "a_validator"}), t0),
    )
    conn.execute(
        "INSERT INTO action_item_updates VALUES ('u1', 'item-1', 'started', 'started', 'a_validator', ?)",
        (t0,),
    )
    conn.commit()
    conn.close()

    sources._BOARD_CACHE.clear()
    engine._ATTR_CACHE.clear()
    cfg = AnalyticsConfig()

    e1 = sources.RawUsageEvent(
        id="nexus-usage:1", ts_ms=t1, agent_id="a_validator", session_id="s_1",
        provider="anthropic", harness="claude", account_ref=None, model="claude-sonnet-4-6",
        status=200, latency_ms=100, input_tokens=100, output_tokens=50, cache_read_tokens=0, cache_creation_tokens=0,
    )
    e2 = sources.RawUsageEvent(
        id="nexus-usage:2", ts_ms=t2, agent_id="a_validator", session_id="s_1",
        provider="anthropic", harness="claude", account_ref=None, model="claude-sonnet-4-6",
        status=200, latency_ms=100, input_tokens=100, output_tokens=50, cache_read_tokens=0, cache_creation_tokens=0,
    )

    board1 = sources.read_board_context(now_ms=t1, board_db_path=board_db)
    att1 = engine._attribute_events([e1], [], [], board1, cfg)
    assert att1[0].ticket_ref == "T-8888"
    assert att1[0].attribution_source == "board_interval"

    # Advance now_ms to t2 with ZERO writes to board_db (identical board.cache_fp!).
    board2 = sources.read_board_context(now_ms=t2, board_db_path=board_db)
    assert board2.cache_fp == board1.cache_fp
    att2 = engine._attribute_events([e1, e2], [], [], board2, cfg)
    assert att2[0].ticket_ref == "T-8888"
    assert att2[1].ticket_ref == "T-8888"
    assert att2[1].attribution_source == "board_interval"
    assert att2[1].project_id == "p1"


def test_proxy_log_cache_truncated_entry_does_not_blank_older_slice(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bug #5 regression: a truncated _PROXY_LOG_CACHE entry only covers [ts_list[0]..tip]
    and never returns [] for a narrower historical slice older than ts_list[0]."""
    day_ms = 86_400_000
    now_ms = 1_797_510_000_000
    logs_db = tmp_path / "logs.db"

    days = [20, 16, 15, 5, 2, 1]
    _seed_logs_db(
        logs_db,
        [
            (
                now_ms - d * day_ms,
                "a_validator",
                f"s_{d}",
                {"provider": "anthropic", "harness": "claude", "model": "claude-sonnet-4-6", "status": 200, "latency_ms": 100, "input_tokens": 100, "output_tokens": 50},
            )
            for d in days
        ],
    )
    sources._PROXY_LOG_CACHE.clear()
    monkeypatch.setattr(sources, "MAX_USAGE_EVENTS", 3)

    # First read: 30d window hits the 3-row cap -> caches truncated [day -5, -2, -1].
    evs_30d, avail, trunc = sources.read_proxy_usage_events(
        since_ms=now_ms - 30 * day_ms,
        until_ms=now_ms,
        logs_db_path=logs_db,
        limit=3,
    )
    assert avail is True and trunc is True
    assert len(evs_30d) == 3

    # Second read: narrower historical slice [day -17 .. day -14] MUST miss truncated cache
    # and return the 2 real historical rows at day -16 and day -15 (NOT []!).
    evs_hist, avail2, trunc2 = sources.read_proxy_usage_events(
        since_ms=now_ms - 17 * day_ms,
        until_ms=now_ms - 14 * day_ms,
        logs_db_path=logs_db,
        limit=3,
    )
    assert avail2 is True and trunc2 is False
    assert len(evs_hist) == 2
    assert [e.ts_ms for e in evs_hist] == [now_ms - 16 * day_ms, now_ms - 15 * day_ms]
