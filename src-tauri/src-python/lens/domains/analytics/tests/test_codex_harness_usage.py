"""Regression tests for read-only Codex harness usage source & proxy dedupe."""

from __future__ import annotations

from datetime import datetime, timezone as dt_timezone
import json
import os
from pathlib import Path
import sqlite3

from lens.domains.analytics.engine import (
    compute_agent_usage,
    compute_analytics_summary,
    compute_request_log,
)
from lens.domains.analytics.harness_sources import (
    merge_proxy_and_harness_events,
    read_codex_harness_usage_events,
)
from lens.domains.analytics.rollups import sync_daily_rollups
from lens.domains.analytics.sources import BoardContext, RawUsageEvent


def _iso(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000.0, dt_timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _create_logs_db(path: Path, rows: list[tuple]) -> None:
    conn = sqlite3.connect(str(path))
    conn.execute(
        """
        CREATE TABLE log_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts_ms INTEGER NOT NULL,
            level TEXT NOT NULL DEFAULT 'info',
            component TEXT NOT NULL DEFAULT 'daemon',
            event TEXT NOT NULL,
            summary TEXT NOT NULL DEFAULT '',
            agent TEXT,
            session_id TEXT,
            duration_ms INTEGER,
            data_json TEXT
        )
        """
    )
    conn.executemany(
        """
        INSERT INTO log_events (ts_ms, event, agent, session_id, duration_ms, data_json)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        rows,
    )
    conn.commit()
    conn.close()


def _create_gateway_db(
    path: Path,
    *,
    descriptors: list[tuple],
    identities: list[tuple],
) -> None:
    conn = sqlite3.connect(str(path))
    conn.execute(
        """
        CREATE TABLE runtime_descriptors (
            runtime_id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            session_id TEXT,
            harness TEXT,
            mode TEXT,
            cwd TEXT,
            native_resume_key TEXT,
            status TEXT,
            updated_at INTEGER NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE identities (
            agent_id TEXT PRIMARY KEY,
            name TEXT NOT NULL
        )
        """
    )
    conn.executemany(
        """
        INSERT INTO runtime_descriptors
            (runtime_id, agent_id, session_id, harness, mode, cwd, native_resume_key, status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        descriptors,
    )
    conn.executemany("INSERT INTO identities (agent_id, name) VALUES (?, ?)", identities)
    conn.commit()
    conn.close()


def _create_nexus_db(
    path: Path,
    *,
    bindings: list[tuple],
    agents: list[tuple],
) -> None:
    conn = sqlite3.connect(str(path))
    conn.execute(
        """
        CREATE TABLE native_thread_bindings (
            provider TEXT NOT NULL,
            native_thread_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            first_runtime_id TEXT,
            last_runtime_id TEXT,
            updated_at INTEGER NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE agents (
            agent_id TEXT PRIMARY KEY,
            name TEXT NOT NULL
        )
        """
    )
    conn.executemany(
        """
        INSERT INTO native_thread_bindings
            (provider, native_thread_id, agent_id, first_runtime_id, last_runtime_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        bindings,
    )
    conn.executemany("INSERT INTO agents (agent_id, name) VALUES (?, ?)", agents)
    conn.commit()
    conn.close()


def _write_rollout(
    codex_home: Path,
    rel_dir: str,
    filename: str,
    lines: list[dict | str],
    *,
    mtime_secs: float,
) -> Path:
    target = codex_home / "sessions" / rel_dir / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("w", encoding="utf-8") as fh:
        for item in lines:
            fh.write(item if isinstance(item, str) else json.dumps(item))
            fh.write("\n")
    os.utime(target, (mtime_secs, mtime_secs))
    return target


def _tc_event(
    ts_ms: int,
    *,
    last_in: int,
    last_cached: int,
    last_out: int,
    tot_in: int,
    tot_cached: int,
    tot_out: int,
    last_cache_write: int = 0,
    tot_cache_write: int = 0,
) -> dict:
    return {
        "timestamp": _iso(ts_ms),
        "type": "event_msg",
        "payload": {
            "type": "token_count",
            "info": {
                "last_token_usage": {
                    "input_tokens": last_in,
                    "cached_input_tokens": last_cached,
                    "cache_write_input_tokens": last_cache_write,
                    "output_tokens": last_out,
                    "reasoning_output_tokens": 0,
                    "total_tokens": last_in + last_out,
                },
                "total_token_usage": {
                    "input_tokens": tot_in,
                    "cached_input_tokens": tot_cached,
                    "cache_write_input_tokens": tot_cache_write,
                    "output_tokens": tot_out,
                    "reasoning_output_tokens": 0,
                    "total_tokens": tot_in + tot_out,
                },
            },
        },
    }


def test_pinned_codex_rollout_attributed_and_deduped_for_repeated_token_counts(tmp_path: Path) -> None:
    now_ms = 1_797_500_000_000
    t1 = now_ms - 120_000
    t2 = now_ms - 60_000
    t3 = now_ms - 30_000

    gw_db = tmp_path / "gateway.db"
    _create_gateway_db(
        gw_db,
        descriptors=[
            (
                "rt_tester",
                "a_s_tester",
                "s_tester",
                "codex",
                "headless",
                "/tmp/work",
                "01a273a1-f10c-7be0-a26e-474f5f489454",
                "busy",
                now_ms,
            )
        ],
        identities=[("a_s_tester", "Tester")],
    )

    logs_db = tmp_path / "logs.db"
    _create_logs_db(
        logs_db,
        [
            (
                now_ms - 90_000,
                "proxy.usage.observed",
                "a_s_engineer",
                "s_engineer",
                1200,
                json.dumps(
                    {
                        "provider": "anthropic",
                        "harness": "claude",
                        "model": "claude-sonnet-4-6",
                        "status": 200,
                        "input_tokens": 1000,
                        "output_tokens": 500,
                        "cache_read_tokens": 0,
                        "cache_creation_tokens": 0,
                    }
                ),
            )
        ],
    )

    codex_home = tmp_path / "codex_home"
    # Rollout created days earlier in an older date directory, updated today.
    _write_rollout(
        codex_home,
        "2026/12/14",
        "rollout-2026-12-14T16-18-42-01a273a1-f10c-7be0-a26e-474f5f489454.jsonl",
        [
            {
                "timestamp": _iso(now_ms - 3 * 86_400_000),
                "type": "session_meta",
                "payload": {
                    "id": "01a273a1-f10c-7be0-a26e-474f5f489454",
                    "model_provider": "openai",
                },
            },
            {
                "timestamp": _iso(now_ms - 2 * 86_400_000),
                "type": "turn_context",
                "payload": {"model": "gpt-5.3-codex"},
            },
            # Secret user prompt line must be skipped without deserializing or retaining text.
            {
                "timestamp": _iso(t1),
                "type": "response_item",
                "payload": {"type": "message", "role": "user", "text": "TOP_SECRET_PROMPT_BODY"},
            },
            # Null info snapshot (before first reply) -> skipped.
            {
                "timestamp": _iso(t1),
                "type": "event_msg",
                "payload": {"type": "token_count", "info": None},
            },
            # Zero last_token_usage resume snapshot -> skipped.
            _tc_event(
                t1,
                last_in=0,
                last_cached=0,
                last_out=0,
                tot_in=500_000,
                tot_cached=400_000,
                tot_out=10_000,
            ),
            # Real turn 1: input_tokens=10_000 includes cached_input_tokens=8_000 -> uncached=2_000.
            _tc_event(
                t1 + 1000,
                last_in=10_000,
                last_cached=8_000,
                last_out=300,
                tot_in=510_000,
                tot_cached=408_000,
                tot_out=10_300,
            ),
            # Duplicate rate-limit heartbeat with identical total_token_usage -> skipped.
            _tc_event(
                t1 + 2000,
                last_in=10_000,
                last_cached=8_000,
                last_out=300,
                tot_in=510_000,
                tot_cached=408_000,
                tot_out=10_300,
            ),
            # Corrupt line -> ignored cleanly.
            "{not-valid-json",
            # Real turn 2 with new model.
            {
                "timestamp": _iso(t2),
                "type": "turn_context",
                "payload": {"model": "gpt-6.3-astra"},
            },
            _tc_event(
                t3,
                last_in=20_000,
                last_cached=18_000,
                last_out=400,
                tot_in=530_000,
                tot_cached=426_000,
                tot_out=10_700,
            ),
        ],
        mtime_secs=now_ms / 1000.0,
    )

    # Unbound standalone CLI rollout -> must NOT be attributed or included.
    _write_rollout(
        codex_home,
        "2026/12/17",
        "rollout-2026-12-17T09-00-00-99999999-aaaa-7bbb-8ccc-dddddddddddd.jsonl",
        [
            {
                "timestamp": _iso(t2),
                "type": "session_meta",
                "payload": {"id": "99999999-aaaa-7bbb-8ccc-dddddddddddd", "model_provider": "openai"},
            },
            _tc_event(
                t2,
                last_in=99_000,
                last_cached=0,
                last_out=9_000,
                tot_in=99_000,
                tot_cached=0,
                tot_out=9_000,
            ),
        ],
        mtime_secs=now_ms / 1000.0,
    )

    summary = compute_analytics_summary(
        window="24h",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=tmp_path / "missing_pact.db",
        board_db_path=tmp_path / "missing_board.db",
        config_path=tmp_path / "analytics-config.json",
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        nexus_db_path=tmp_path / "missing_nexus.db",
    )

    assert summary.sources.nexus_logs_db_available is True
    assert summary.sources.harness_usage_available is True
    assert summary.totals.requests == 3  # 1 Claude proxy + 2 Codex harness

    by_model = {row.model: row for row in summary.by_model}
    assert set(by_model.keys()) == {"claude-sonnet-4-6", "gpt-5.3-codex", "gpt-6.3-astra"}

    # Check OpenAI uncached input split: 2000 input + 8000 cache_read + 300 output = 10300 total.
    m53 = by_model["gpt-5.3-codex"]
    assert m53.providers == ["openai"]
    assert m53.harnesses == ["codex"]
    assert m53.totals.requests == 1
    assert m53.totals.input_tokens == 2_000
    assert m53.totals.cache_read_tokens == 8_000
    assert m53.totals.output_tokens == 300
    assert m53.totals.total_tokens == 10_300
    # Builtin gpt-5.3-codex: 2000*2.0 + 8000*0.2 + 300*10.0 = 8600 / 1e6 = 0.0086 USD
    assert m53.totals.cost_usd == 0.0086

    m63 = by_model["gpt-6.3-astra"]
    assert m63.totals.requests == 1
    assert m63.totals.input_tokens == 2_000
    assert m63.totals.cache_read_tokens == 18_000
    assert m63.totals.output_tokens == 400
    assert m63.totals.total_tokens == 20_400
    assert m63.totals.cost_usd is None
    assert m63.price_source == "unpriced"

    by_agent = {row.agent_id: row for row in summary.by_agent}
    assert "a_s_tester" in by_agent
    codex_row = by_agent["a_s_tester"]
    assert codex_row.agent_name == "Tester"
    assert codex_row.harnesses == ["codex"]
    assert codex_row.models == ["gpt-5.3-codex", "gpt-6.3-astra"]
    assert codex_row.totals.requests == 2
    assert codex_row.totals.total_tokens == 30_700

    # Agent usage lookup by friendly name works even without Action Board DB.
    agent_res = compute_agent_usage(
        agent_name="Tester",
        window="24h",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=tmp_path / "missing_pact.db",
        board_db_path=tmp_path / "missing_board.db",
        config_path=tmp_path / "analytics-config.json",
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        nexus_db_path=tmp_path / "missing_nexus.db",
    )
    assert agent_res.agent_id == "a_s_tester"
    assert agent_res.agent_name == "Tester"
    assert agent_res.totals.requests == 2

    # Request log exposes `source="harness"` vs `source="proxy"` and never leaks prompt body.
    req_log = compute_request_log(
        window="24h",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=tmp_path / "missing_pact.db",
        board_db_path=tmp_path / "missing_board.db",
        config_path=tmp_path / "analytics-config.json",
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        nexus_db_path=tmp_path / "missing_nexus.db",
    )
    assert req_log.total_count == 3
    sources_by_harness = {(r.harness, r.source) for r in req_log.rows}
    assert sources_by_harness == {("claude", "proxy"), ("codex", "harness")}
    assert "TOP_SECRET_PROMPT_BODY" not in req_log.model_dump_json()


def test_codex_subagent_chain_and_nexus_db_fallback(tmp_path: Path) -> None:
    now_ms = 1_797_500_000_000
    t1 = now_ms - 50_000
    t2 = now_ms - 25_000

    # No gateway.db; rely on nexus.db `native_thread_bindings`.
    nx_db = tmp_path / "nexus.db"
    _create_nexus_db(
        nx_db,
        bindings=[
            ("codex", "root-thread-1", "a_s_tester", "s_tester_1", "s_tester_2", now_ms),
        ],
        agents=[("a_s_tester", "Tester")],
    )

    codex_home = tmp_path / "codex_home"
    # Depth-1 subagent spawning depth-2 subagent.
    _write_rollout(
        codex_home,
        "2026/12/17",
        "rollout-2026-12-17T10-00-00-sub-thread-1.jsonl",
        [
            {
                "timestamp": _iso(t1),
                "type": "session_meta",
                "payload": {
                    "id": "sub-thread-1",
                    "model_provider": "openai",
                    "source": {"subagent": {"thread_spawn": {"parent_thread_id": "root-thread-1", "depth": 1}}},
                },
            },
            {"timestamp": _iso(t1), "type": "turn_context", "payload": {"model": "gpt-6.3-astra"}},
            _tc_event(t1, last_in=5_000, last_cached=4_000, last_out=200, tot_in=5_000, tot_cached=4_000, tot_out=200),
        ],
        mtime_secs=now_ms / 1000.0,
    )
    _write_rollout(
        codex_home,
        "2026/12/17",
        "rollout-2026-12-17T10-00-10-sub-thread-2.jsonl",
        [
            {
                "timestamp": _iso(t2),
                "type": "session_meta",
                "payload": {
                    "id": "sub-thread-2",
                    "model_provider": "openai",
                    "source": {"subagent": {"thread_spawn": {"parent_thread_id": "sub-thread-1", "depth": 2}}},
                },
            },
            {"timestamp": _iso(t2), "type": "turn_context", "payload": {"model": "gpt-6.3-astra"}},
            _tc_event(t2, last_in=3_000, last_cached=2_000, last_out=100, tot_in=3_000, tot_cached=2_000, tot_out=100),
        ],
        mtime_secs=now_ms / 1000.0,
    )

    records, avail, truncated = read_codex_harness_usage_events(
        since_ms=now_ms - 3_600_000,
        until_ms=now_ms,
        codex_homes=[codex_home],
        gateway_db_path=tmp_path / "missing_gateway.db",
        nexus_db_path=nx_db,
    )
    assert avail is True
    assert truncated is False
    assert len(records) == 2
    assert all(r.event.agent_id == "a_s_tester" for r in records)
    assert all(r.event.session_id == "s_tester_2" for r in records)
    assert all(r.event.agent_name_hint == "Tester" for r in records)
    assert sum(r.event.input_tokens + r.event.cache_read_tokens + r.event.output_tokens for r in records) == 8_300


def test_dedupes_proxy_routed_and_overlapping_codex_events(tmp_path: Path) -> None:
    now_ms = 1_797_500_000_000
    t_proxy = now_ms - 40_000
    t_direct = now_ms - 10_000

    gw_db = tmp_path / "gateway.db"
    _create_gateway_db(
        gw_db,
        descriptors=[
            ("rt_proxied", "a_s_codex_new", "s_codex_new", "codex", "headless", "/tmp", "thr-proxied", "online", now_ms),
            ("rt_mixed", "a_s_tester", "s_tester", "codex", "headless", "/tmp", "thr-mixed", "busy", now_ms),
        ],
        identities=[("a_s_codex_new", "CodexNew"), ("a_s_tester", "Tester")],
    )

    codex_home = tmp_path / "codex_home"
    # Thread 1: routed through nexus_proxy -> already in logs.db, must be skipped completely.
    _write_rollout(
        codex_home,
        "2026/12/17",
        "rollout-2026-12-17T10-00-00-thr-proxied.jsonl",
        [
            {"timestamp": _iso(t_proxy), "type": "session_meta", "payload": {"id": "thr-proxied", "model_provider": "nexus_proxy"}},
            {"timestamp": _iso(t_proxy), "type": "turn_context", "payload": {"model": "gpt-5.3-codex"}},
            _tc_event(t_proxy + 1500, last_in=12_000, last_cached=10_000, last_out=250, tot_in=12_000, tot_cached=10_000, tot_out=250),
        ],
        mtime_secs=now_ms / 1000.0,
    )
    # Thread 2: model_provider=openai, 1 event overlaps proxy within 3s (raw input_tokens form), 1 event is direct-only.
    _write_rollout(
        codex_home,
        "2026/12/17",
        "rollout-2026-12-17T10-00-01-thr-mixed.jsonl",
        [
            {"timestamp": _iso(t_proxy), "type": "session_meta", "payload": {"id": "thr-mixed", "model_provider": "openai"}},
            {"timestamp": _iso(t_proxy), "type": "turn_context", "payload": {"model": "gpt-6.3-astra"}},
            _tc_event(t_proxy + 3_000, last_in=15_000, last_cached=12_000, last_out=150, tot_in=15_000, tot_cached=12_000, tot_out=150),
            _tc_event(t_direct, last_in=16_000, last_cached=14_000, last_out=180, tot_in=31_000, tot_cached=26_000, tot_out=330),
        ],
        mtime_secs=now_ms / 1000.0,
    )

    records, _, _ = read_codex_harness_usage_events(
        since_ms=now_ms - 3_600_000,
        until_ms=now_ms,
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        nexus_db_path=tmp_path / "missing_nexus.db",
    )
    assert len(records) == 3

    proxy_events = [
        RawUsageEvent(
            id="nexus-usage:1",
            ts_ms=t_proxy,
            agent_id="a_s_codex_new",
            session_id="s_codex_new",
            provider="openai",
            harness="codex",
            account_ref="acc_1",
            model="gpt-5.3-codex",
            status=200,
            latency_ms=800,
            input_tokens=12_000,
            output_tokens=250,
            cache_read_tokens=10_000,
            cache_creation_tokens=0,
            source="proxy",
        ),
        RawUsageEvent(
            id="nexus-usage:2",
            ts_ms=t_proxy,
            agent_id="a_s_tester",
            session_id="s_tester",
            provider="openai",
            harness="codex",
            account_ref="acc_1",
            model="gpt-6.3-astra",
            status=200,
            latency_ms=900,
            input_tokens=15_000,  # Raw unsubtracted OpenAI form from nexus-proxy
            output_tokens=150,
            cache_read_tokens=12_000,
            cache_creation_tokens=0,
            source="proxy",
        ),
    ]

    merged = merge_proxy_and_harness_events(proxy_events, records, BoardContext(available=False))
    # Exactly 2 proxy events + 1 non-overlapping direct harness event = 3 total (zero double-counts).
    assert len(merged) == 3
    assert [e.source for e in merged] == ["proxy", "proxy", "harness"]
    assert merged[2].agent_id == "a_s_tester"
    assert merged[2].ts_ms == t_direct
    assert merged[2].input_tokens == 2_000
    assert merged[2].cache_read_tokens == 14_000


def test_refuses_symlinks_and_preserves_historical_rollups_and_isolation(tmp_path: Path) -> None:
    now_ms = 1_797_500_000_000
    old_day_ms = now_ms - 12 * 86_400_000
    recent_ms = now_ms - 3_600_000

    # Symlink refusal check
    gw_db = tmp_path / "gateway.db"
    _create_gateway_db(
        gw_db,
        descriptors=[("rt_tester", "a_s_tester", "s_tester", "codex", "headless", "/tmp", "thr-sym", "busy", now_ms)],
        identities=[("a_s_tester", "Tester")],
    )
    outside = tmp_path / "outside.jsonl"
    outside.write_text(
        json.dumps({"timestamp": _iso(recent_ms), "type": "session_meta", "payload": {"id": "thr-sym", "model_provider": "openai"}})
        + "\n"
        + json.dumps(_tc_event(recent_ms, last_in=5000, last_cached=0, last_out=100, tot_in=5000, tot_cached=0, tot_out=100))
        + "\n",
        encoding="utf-8",
    )
    codex_home = tmp_path / "codex_home"
    sym_dir = codex_home / "sessions" / "2026" / "12" / "17"
    sym_dir.mkdir(parents=True, exist_ok=True)
    os.symlink(outside, sym_dir / "rollout-2026-12-17T00-00-00-thr-sym.jsonl")

    records, avail, _ = read_codex_harness_usage_events(
        since_ms=now_ms - 86_400_000,
        until_ms=now_ms,
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        nexus_db_path=tmp_path / "missing_nexus.db",
    )
    assert avail is True
    assert records == []

    # Rollup non-regression check: older Codex harness event must NOT suppress older proxy daily rollups.
    logs_db = tmp_path / "logs.db"
    _create_logs_db(
        logs_db,
        [
            (
                old_day_ms,
                "proxy.usage.observed",
                "a_s_engineer",
                "s_engineer",
                500,
                json.dumps(
                    {
                        "provider": "anthropic",
                        "harness": "claude",
                        "model": "claude-sonnet-4-6",
                        "status": 200,
                        "input_tokens": 4_000,
                        "output_tokens": 1_000,
                        "cache_read_tokens": 0,
                        "cache_creation_tokens": 0,
                    }
                ),
            )
        ],
    )
    rollup_db = tmp_path / "rollups.sqlite3"
    assert sync_daily_rollups(logs_db_path=logs_db, rollup_db_path=rollup_db, now_ms=now_ms) is True

    # Simulate logs.db pruned so only recent proxy event remains, while Codex rollout has an older event.
    logs_pruned = tmp_path / "logs_pruned.db"
    _create_logs_db(
        logs_pruned,
        [
            (
                recent_ms,
                "proxy.usage.observed",
                "a_s_engineer",
                "s_engineer",
                500,
                json.dumps(
                    {
                        "provider": "anthropic",
                        "harness": "claude",
                        "model": "claude-sonnet-4-6",
                        "status": 200,
                        "input_tokens": 1_000,
                        "output_tokens": 200,
                        "cache_read_tokens": 0,
                        "cache_creation_tokens": 0,
                    }
                ),
            )
        ],
    )
    codex_home_2 = tmp_path / "codex_home_2"
    _write_rollout(
        codex_home_2,
        "2026/12/01",
        "rollout-2026-12-01T00-00-00-thr-sym.jsonl",
        [
            {"timestamp": _iso(old_day_ms - 86_400_000), "type": "session_meta", "payload": {"id": "thr-sym", "model_provider": "openai"}},
            {"timestamp": _iso(old_day_ms - 86_400_000), "type": "turn_context", "payload": {"model": "gpt-6.3-astra"}},
            _tc_event(old_day_ms - 86_400_000, last_in=2_000, last_cached=0, last_out=100, tot_in=2_000, tot_cached=0, tot_out=100),
        ],
        mtime_secs=now_ms / 1000.0,
    )

    summary = compute_analytics_summary(
        window="30d",
        now_ms=now_ms,
        logs_db_path=logs_pruned,
        pact_db_path=tmp_path / "missing_pact.db",
        board_db_path=tmp_path / "missing_board.db",
        config_path=tmp_path / "analytics-config.json",
        rollup_db_path=rollup_db,
        codex_homes=[codex_home_2],
        gateway_db_path=gw_db,
        nexus_db_path=tmp_path / "missing_nexus.db",
    )
    # 1 historical rollup (5000 tok) + 1 recent proxy (1200 tok) + 1 harness (2100 tok) = 3 requests, 8300 tokens.
    assert summary.totals.requests == 3
    assert summary.totals.total_tokens == 8_300

    # Isolation check: overriding logs_db_path without harness paths never touches live user ~/.codex.
    isolated = compute_analytics_summary(
        window="24h",
        now_ms=now_ms,
        logs_db_path=logs_pruned,
        pact_db_path=tmp_path / "missing_pact.db",
        board_db_path=tmp_path / "missing_board.db",
        config_path=tmp_path / "analytics-config.json",
    )
    assert isolated.sources.harness_usage_available is False
    assert isolated.totals.requests == 1


def test_forked_subagent_drops_copied_parent_history_and_keeps_own_turns(tmp_path: Path) -> None:
    now_ms = 1_797_500_000_000
    fork_ms = now_ms - 60_000

    gw_db = tmp_path / "gateway.db"
    _create_gateway_db(
        gw_db,
        descriptors=[("rt_tester", "a_s_tester", "s_tester", "codex", "headless", "/tmp", "root-thr", "busy", now_ms)],
        identities=[("a_s_tester", "Tester")],
    )

    codex_home = tmp_path / "codex_home"
    # Root rollout already has the original parent turns.
    _write_rollout(
        codex_home,
        "2026/12/14",
        "rollout-2026-12-14T16-00-00-root-thr.jsonl",
        [
            {"timestamp": _iso(fork_ms - 3_600_000), "type": "session_meta", "payload": {"id": "root-thr", "model_provider": "openai"}},
            {"timestamp": _iso(fork_ms - 3_600_000), "type": "turn_context", "payload": {"model": "gpt-6.3-astra"}},
            _tc_event(fork_ms - 30_000, last_in=10_000, last_cached=9_000, last_out=200, tot_in=1_000_000, tot_cached=900_000, tot_out=20_000),
        ],
        mtime_secs=now_ms / 1000.0,
    )

    # Forked subagent copies parent history in a burst, then emits its own turn 6s later.
    _write_rollout(
        codex_home,
        "2026/12/17",
        "rollout-2026-12-17T10-00-00-forked-sub.jsonl",
        [
            {
                "timestamp": _iso(fork_ms),
                "type": "session_meta",
                "payload": {
                    "id": "forked-sub",
                    "model_provider": "openai",
                    "source": {"subagent": {"thread_spawn": {"parent_thread_id": "root-thr", "depth": 1}}},
                },
            },
            {"timestamp": _iso(fork_ms + 100), "type": "turn_context", "payload": {"model": "gpt-6.3-astra"}},
            _tc_event(fork_ms + 200, last_in=10_000, last_cached=9_000, last_out=200, tot_in=1_000_000, tot_cached=900_000, tot_out=20_000),
            _tc_event(fork_ms + 250, last_in=12_000, last_cached=11_000, last_out=150, tot_in=1_012_000, tot_cached=911_000, tot_out=20_150),
            {"timestamp": _iso(fork_ms + 300), "type": "event_msg", "payload": {"type": "thread_settings_applied"}},
            # Subagent's own real turn after the fork completes:
            _tc_event(fork_ms + 6_000, last_in=15_000, last_cached=14_000, last_out=300, tot_in=1_027_000, tot_cached=925_000, tot_out=20_450),
        ],
        mtime_secs=now_ms / 1000.0,
    )

    records, avail, truncated = read_codex_harness_usage_events(
        since_ms=now_ms - 3_600_000,
        until_ms=now_ms,
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        nexus_db_path=tmp_path / "missing_nexus.db",
    )
    assert avail is True
    assert truncated is False
    # 1 root turn + 1 real subagent turn = 2 total (both copied parent fork lines dropped).
    assert len(records) == 2
    assert [r.event.output_tokens for r in records] == [200, 300]

