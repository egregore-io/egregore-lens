"""Regression tests for Context Explorer derived analytics cache and query optimizations."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import sqlite3
import stat
import threading
import time
from typing import Any

import pytest

from lens.domains.analytics import cache, engine, harness_sources, rollups, sources
from lens.domains.analytics.schemas import (
    AnalyticsConfig,
    AnalyticsSetConfigArgs,
    AnalyticsSummaryArgs,
)
from lens.domains.analytics.service import AnalyticsService


def _write_codex_rollout(
    path: Path,
    *,
    thread_id: str,
    created_iso: str,
    lines: list[dict[str, Any]],
    parent_thread_id: str | None = None,
    model_provider: str = "openai",
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    meta_payload: dict[str, Any] = {
        "id": thread_id,
        "timestamp": created_iso,
        "model_provider": model_provider,
    }
    if parent_thread_id is not None:
        meta_payload["source"] = {"subagent": {"thread_spawn": {"parent_thread_id": parent_thread_id}}}
    meta_line = {"timestamp": created_iso, "type": "session_meta", "payload": meta_payload}
    with path.open("w", encoding="utf-8") as fh:
        fh.write(json.dumps(meta_line) + "\n")
        for obj in lines:
            fh.write(json.dumps(obj) + "\n")


def _seed_gateway_binding(gw_db: Path, *, thread_id: str, agent_id: str, session_id: str, agent_name: str) -> None:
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
        (agent_id, session_id, thread_id, int(time.time() * 1000)),
    )
    conn.execute(
        "INSERT OR REPLACE INTO identities (agent_id, name) VALUES (?, ?)",
        (agent_id, agent_name),
    )
    conn.commit()
    conn.close()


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


def _seed_pact_db(pact_db: Path, *, ts_ms: int, session_id: str, ticket_ref: str) -> None:
    pact_db.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(pact_db))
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
        CREATE TABLE IF NOT EXISTS episode_nodes (
            episode_id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            record_seq INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_episode_nodes_ep ON episode_nodes (episode_id, record_seq);
        """
    )
    day_utc = time.strftime("%Y-%m-%d", time.gmtime(ts_ms / 1000.0))
    conn.execute(
        "INSERT INTO memory_records (node_id, day_utc, session_id, who_name, timestamp_ms, ticket_refs, project, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ("node-1", day_utc, session_id, "validator", ts_ms, ticket_ref, "proj-lens", "claude-sonnet-4-6"),
    )
    conn.execute(
        "INSERT INTO memory_episodes (episode_id, identity_id, started_at_ms, ended_at_ms, turn_count, about_json) VALUES (?, ?, ?, ?, ?, ?)",
        (
            "ep-1",
            "validator",
            ts_ms - 5_000,
            ts_ms + 5_000,
            2,
            json.dumps({"ticket_refs": [ticket_ref], "project": "proj-lens"}),
        ),
    )
    conn.execute(
        "INSERT INTO episode_nodes (episode_id, node_id, record_seq) VALUES (?, ?, ?)",
        ("ep-1", "node-1", 0),
    )
    conn.commit()
    conn.close()


def test_cache_security_perms_symlink_refusal_and_self_heal(tmp_path: Path) -> None:
    cache_dir = tmp_path / "analytics-private"
    cache_db = cache_dir / "analytics-cache.sqlite3"

    cache.write_pact_cache_batch(
        [("/fake/memory.sqlite", 100, 2048, 200, 512, 1_700_000_000_000, 42, 1_700_000_010_000, {"e": [], "t": []})],
        cache_db_path=cache_db,
        now_ms=1_700_000_000_000,
    )
    assert cache_db.is_file()
    file_mode = stat.S_IMODE(cache_db.stat().st_mode)
    dir_mode = stat.S_IMODE(cache_dir.stat().st_mode)
    assert file_mode == 0o600
    assert dir_mode == 0o700

    hits = cache.read_pact_cache_batch(
        [("/fake/memory.sqlite", 100, 2048, 200, 512, 1_700_000_000_000)],
        cache_db_path=cache_db,
    )
    assert "/fake/memory.sqlite" in hits
    assert hits["/fake/memory.sqlite"].last_seq == 42

    # Self-healing on corrupt DB: overwrite with garbage and verify next write recovers cleanly.
    cache_db.write_bytes(b"not a valid sqlite database payload!")
    assert (
        cache.read_pact_cache_batch(
            [("/fake/memory.sqlite", 100, 2048, 200, 512, 1_700_000_000_000)],
            cache_db_path=cache_db,
        )
        == {}
    )
    cache.write_pact_cache_batch(
        [("/fake/memory.sqlite", 101, 4096, 201, 512, 1_700_000_000_000, 99, 1_700_000_020_000, {"e": [], "t": []})],
        cache_db_path=cache_db,
        now_ms=1_700_000_001_000,
    )
    recovered = cache.read_pact_cache_batch(
        [("/fake/memory.sqlite", 101, 4096, 201, 512, 1_700_000_000_000)],
        cache_db_path=cache_db,
    )
    assert "/fake/memory.sqlite" in recovered
    assert recovered["/fake/memory.sqlite"].last_seq == 99

    # Symlink refusal: never follow a symlinked cache DB or symlinked parent directory.
    victim = tmp_path / "victim.sqlite3"
    victim.write_bytes(b"untouched")
    symlink_db = tmp_path / "link-cache.sqlite3"
    os.symlink(victim, symlink_db)
    cache.write_pact_cache_batch(
        [("/fake/memory.sqlite", 1, 2, 3, 4, 0, 1, 0, {"e": [], "t": []})],
        cache_db_path=symlink_db,
    )
    assert victim.read_bytes() == b"untouched"
    assert (
        cache.read_pact_cache_batch(
            [("/fake/memory.sqlite", 1, 2, 3, 4, 0)],
            cache_db_path=symlink_db,
        )
        == {}
    )


@pytest.mark.skipif(os.name != "posix", reason="folder modes")
def test_the_files_are_private_and_a_shared_data_home_keeps_its_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    shared = tmp_path / "shared"
    shared.mkdir()
    shared.chmod(0o775)
    monkeypatch.setenv("LENS_DATA_HOME", str(shared))
    for open_file, name in ((cache._open_cache_rw, "cache.sqlite3"), (rollups._open_rollup_rw, "rollups.sqlite3")):
        conn = open_file(shared / name)
        assert conn is not None
        conn.close()
        assert stat.S_IMODE((shared / name).stat().st_mode) == 0o600
        assert stat.S_IMODE(shared.stat().st_mode) == 0o775


def test_codex_rollout_cache_narrower_window_reuse_and_append_only_tail_resume(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    codex_home = tmp_path / "codex-home"
    gw_db = tmp_path / "gateway.db"
    cache_db = tmp_path / "analytics-cache.sqlite3"
    thread_id = "019f0000-0000-7000-8000-000000000001"
    rollout = codex_home / "sessions" / "2026" / "12" / "17" / f"rollout-2026-12-17T10-00-00-{thread_id}.jsonl"

    now_s = int(time.time())
    created_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now_s - 1200))
    ctx_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now_s - 1190))
    turn1_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now_s - 600))
    turn2_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now_s - 300))

    _seed_gateway_binding(gw_db, thread_id=thread_id, agent_id="a_validator", session_id="s_validator", agent_name="validator")
    _write_codex_rollout(
        rollout,
        thread_id=thread_id,
        created_iso=created_iso,
        lines=[
            {"timestamp": ctx_iso, "type": "turn_context", "payload": {"model": "gpt-5.4"}},
            {
                "timestamp": turn1_iso,
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "last_token_usage": {"input_tokens": 1000, "cached_input_tokens": 200, "output_tokens": 300},
                        "total_token_usage": {
                            "input_tokens": 1000,
                            "cached_input_tokens": 200,
                            "output_tokens": 300,
                            "total_tokens": 1300,
                        },
                    },
                },
            },
        ],
    )

    until_ms = now_s * 1000 + 60_000
    since_30d = until_ms - 30 * 86_400_000
    since_24h = until_ms - 86_400_000

    harness_sources._ROLLOUT_CACHE.clear()
    harness_sources._META_CACHE.clear()

    # Pass 1: cold parse populates SQLite cache.
    recs1, avail1, _ = harness_sources.read_codex_harness_usage_events(
        since_ms=since_30d,
        until_ms=until_ms,
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        cache_db_path=cache_db,
    )
    assert avail1 is True
    assert len(recs1) == 1
    assert recs1[0].event.input_tokens == 800
    assert recs1[0].event.cache_read_tokens == 200
    assert recs1[0].event.output_tokens == 300

    # Pass 2: clear RAM (simulate Lens restart), query narrower window -> 100% SQLite hit, zero _parse_rollout_rows calls.
    harness_sources._ROLLOUT_CACHE.clear()
    harness_sources._META_CACHE.clear()
    parse_calls = 0
    orig_parse = harness_sources._parse_rollout_rows

    def _counting_parse(*args: Any, **kwargs: Any) -> Any:
        nonlocal parse_calls
        parse_calls += 1
        return orig_parse(*args, **kwargs)

    monkeypatch.setattr(harness_sources, "_parse_rollout_rows", _counting_parse)
    recs2, _, _ = harness_sources.read_codex_harness_usage_events(
        since_ms=since_24h,
        until_ms=until_ms,
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        cache_db_path=cache_db,
    )
    assert parse_calls == 0
    assert len(recs2) == 1

    # Pass 3: append a second turn to the active rollout file and verify append-only tail resume.
    with rollout.open("a", encoding="utf-8") as fh:
        fh.write(
            json.dumps(
                {
                    "timestamp": turn2_iso,
                    "type": "event_msg",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "last_token_usage": {
                                "input_tokens": 500,
                                "cached_input_tokens": 100,
                                "output_tokens": 150,
                            },
                            "total_token_usage": {
                                "input_tokens": 1500,
                                "cached_input_tokens": 300,
                                "output_tokens": 450,
                                "total_tokens": 1950,
                            },
                        },
                    },
                }
            )
            + "\n"
        )

    harness_sources._ROLLOUT_CACHE.clear()
    harness_sources._META_CACHE.clear()
    prior_seen: list[bool] = []

    def _checking_parse(meta: Any, *, floor_since_ms: int, prior_entry: Any = None) -> Any:
        prior_seen.append(prior_entry is not None)
        return orig_parse(meta, floor_since_ms=floor_since_ms, prior_entry=prior_entry)

    monkeypatch.setattr(harness_sources, "_parse_rollout_rows", _checking_parse)
    recs3, _, _ = harness_sources.read_codex_harness_usage_events(
        since_ms=since_24h,
        until_ms=until_ms,
        codex_homes=[codex_home],
        gateway_db_path=gw_db,
        cache_db_path=cache_db,
    )
    assert prior_seen == [True]
    assert len(recs3) == 2
    assert recs3[1].event.model == "gpt-5.4"
    assert recs3[1].event.input_tokens == 400
    assert recs3[1].event.output_tokens == 150


def test_forked_subagent_high_speed_copy_detected_and_skipped(tmp_path: Path) -> None:
    rollout = tmp_path / "rollout-2026-12-17T10-00-00-sub.jsonl"
    created_ms = 1_797_501_600_000  # T10:00:00Z
    meta_line = {
        "timestamp": "2026-12-17T10:00:00.000Z",
        "type": "session_meta",
        "payload": {
            "id": "sub-1",
            "timestamp": "2026-12-17T10:00:00.000Z",
            "model_provider": "openai",
            "source": {"subagent": {"thread_spawn": {"parent_thread_id": "parent-1"}}},
        },
    }
    # Build >1.5 MiB of rapid copied parent history written over ~200ms (>> 1 MB/s),
    # followed by thread_settings_applied and a single real subagent turn 60s later.
    filler = "x" * 2048
    with rollout.open("w", encoding="utf-8") as fh:
        fh.write(json.dumps(meta_line) + "\n")
        fh.write(
            json.dumps(
                {"timestamp": "2026-12-17T10:00:00.001Z", "type": "turn_context", "payload": {"model": "gpt-5.4"}}
            )
            + "\n"
        )
        for i in range(850):
            ts_str = f"2026-12-17T10:00:00.{min(999, i):03d}Z"
            fh.write(json.dumps({"timestamp": ts_str, "type": "response_item", "payload": {"pad": filler}}) + "\n")
        fh.write(
            json.dumps(
                {
                    "timestamp": "2026-12-17T10:00:00.999Z",
                    "type": "event_msg",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "last_token_usage": {"input_tokens": 100, "cached_input_tokens": 0, "output_tokens": 50},
                            "total_token_usage": {
                                "input_tokens": 999_000,
                                "cached_input_tokens": 0,
                                "output_tokens": 50_000,
                                "total_tokens": 1_049_000,
                            },
                        },
                    },
                }
            )
            + "\n"
        )
        fh.write(
            json.dumps(
                {
                    "timestamp": "2026-12-17T10:00:01.050Z",
                    "type": "event_msg",
                    "payload": {"type": "thread_settings_applied"},
                }
            )
            + "\n"
        )
        fh.write(
            json.dumps(
                {
                    "timestamp": "2026-12-17T10:01:05.000Z",
                    "type": "event_msg",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "last_token_usage": {"input_tokens": 700, "cached_input_tokens": 100, "output_tokens": 250},
                            "total_token_usage": {
                                "input_tokens": 999_700,
                                "cached_input_tokens": 100,
                                "output_tokens": 50_250,
                                "total_tokens": 1_049_950,
                            },
                        },
                    },
                }
            )
            + "\n"
        )

    st = rollout.stat()
    assert st.st_size > harness_sources.FORK_SEEK_MIN_BYTES
    harness_sources._ROLLOUT_CACHE.clear()
    harness_sources._META_CACHE.clear()
    meta = harness_sources._read_rollout_meta(rollout, st.st_mtime, st.st_mtime_ns, st.st_size)
    assert meta is not None
    entry = harness_sources._parse_rollout_rows(meta, floor_since_ms=created_ms - 86_400_000)
    assert len(entry.rows) == 1
    assert entry.rows[0].uncached_input == 600
    assert entry.rows[0].output_tokens == 250


def test_pact_day_utc_in_index_and_cache_invalidation_on_write(tmp_path: Path) -> None:
    pact_db = tmp_path / "pact" / "memory.sqlite"
    cache_db = tmp_path / "analytics-cache.sqlite3"
    now_ms = int(time.time() * 1000)
    _seed_pact_db(pact_db, ts_ms=now_ms - 60_000, session_id="s-1", ticket_ref="T-80")

    sources._PACT_DB_CACHE.clear()
    eps1, turns1, avail1 = sources.read_pact_activity(
        since_ms=now_ms - 86_400_000,
        until_ms=now_ms,
        pact_db_path=pact_db,
        cache_db_path=cache_db,
    )
    assert avail1 is True
    assert len(eps1) == 1 and eps1[0].session_ids == {"s-1"}
    assert len(turns1) == 1 and turns1[0].ticket_refs == ["T-80"]

    # Clear RAM cache and verify disk hit returns exact same episodes & turns.
    sources._PACT_DB_CACHE.clear()
    eps2, turns2, _ = sources.read_pact_activity(
        since_ms=now_ms - 86_400_000,
        until_ms=now_ms,
        pact_db_path=pact_db,
        cache_db_path=cache_db,
    )
    assert len(eps2) == 1 and eps2[0].episode_id == "ep-1"
    assert len(turns2) == 1 and turns2[0].ticket_refs == ["T-80"]

    # Mutate PACT DB -> fingerprint changes -> cache invalidates automatically and sees new turn.
    conn = sqlite3.connect(str(pact_db))
    day_utc = time.strftime("%Y-%m-%d", time.gmtime((now_ms - 30_000) / 1000.0))
    conn.execute(
        "INSERT INTO memory_records (node_id, day_utc, session_id, who_name, timestamp_ms, ticket_refs, project, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ("node-2", day_utc, "s-1", "validator", now_ms - 30_000, "T-81", "proj-lens", "claude-sonnet-4-6"),
    )
    conn.commit()
    conn.close()

    eps3, turns3, _ = sources.read_pact_activity(
        since_ms=now_ms - 86_400_000,
        until_ms=now_ms,
        pact_db_path=pact_db,
        cache_db_path=cache_db,
    )
    assert len(eps3) == 1
    assert len(turns3) == 2


def test_request_log_unfiltered_fast_path_matches_filtered_results(tmp_path: Path) -> None:
    logs_db = tmp_path / "logs.db"
    pact_db = tmp_path / "pact" / "memory.sqlite"
    cfg_path = tmp_path / "analytics-config.json"
    cache_db = tmp_path / "analytics-cache.sqlite3"
    now_ms = int(time.time() * 1000)

    log_rows = [
        (
            now_ms - (10 - i) * 10_000,
            "validator",
            "s-1",
            {
                "provider": "anthropic",
                "harness": "claude",
                "model": "claude-sonnet-4-6",
                "status": 200,
                "latency_ms": 400,
                "input_tokens": 100 + i,
                "output_tokens": 50,
            },
        )
        for i in range(10)
    ]
    _seed_logs_db(logs_db, log_rows)
    _seed_pact_db(pact_db, ts_ms=now_ms - 10_000, session_id="s-1", ticket_ref="T-80")

    fast = engine.compute_request_log(
        window="24h",
        limit=3,
        offset=0,
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=pact_db,
        config_path=cfg_path,
        cache_db_path=cache_db,
    )
    assert fast.total_count == 10
    assert fast.has_more is True
    assert len(fast.rows) == 3
    assert fast.rows[0].ticket_ref == "T-80"
    assert fast.rows[0].project_id == "proj-lens"

    # Second page with offset=3
    page2 = engine.compute_request_log(
        window="24h",
        limit=3,
        offset=3,
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=pact_db,
        config_path=cfg_path,
        cache_db_path=cache_db,
    )
    assert page2.total_count == 10
    assert page2.has_more is True
    assert len(page2.rows) == 3
    assert page2.rows[0].ts_ms < fast.rows[-1].ts_ms


def test_service_inflight_coalescing_and_no_unused_response_cache(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    logs_db = tmp_path / "logs.db"
    cfg_path = tmp_path / "analytics-config.json"
    cache_db = tmp_path / "analytics-cache.sqlite3"
    rollup_db = tmp_path / "analytics-rollups.sqlite3"
    now_ms = int(time.time() * 1000)
    _seed_logs_db(
        logs_db,
        [
            (
                now_ms - 5_000,
                "validator",
                "s-1",
                {
                    "provider": "anthropic",
                    "harness": "claude",
                    "model": "claude-sonnet-4-6",
                    "status": 200,
                    "latency_ms": 200,
                    "input_tokens": 500,
                    "output_tokens": 100,
                },
            )
        ],
    )

    calls = 0
    calls_lock = threading.Lock()
    orig_compute = engine.compute_analytics_summary

    def _slow_compute(*args: Any, **kwargs: Any) -> Any:
        nonlocal calls
        with calls_lock:
            calls += 1
        time.sleep(0.08)
        return orig_compute(*args, **kwargs)

    monkeypatch.setattr("lens.domains.analytics.service.compute_analytics_summary", _slow_compute)

    svc = AnalyticsService(
        logs_db_path=logs_db,
        config_path=cfg_path,
        rollup_db_path=rollup_db,
        cache_db_path=cache_db,
    )

    async def _run_concurrent() -> tuple[Any, Any]:
        args = AnalyticsSummaryArgs(window="7d", timezone="UTC")
        return await asyncio.gather(svc.summary(args, None), svc.summary(args, None))

    r1, r2 = asyncio.run(_run_concurrent())
    assert calls == 1
    assert r1.totals.requests == 1
    assert r2.totals.requests == 1

    # removed the write-only response_cache table; set_config still persists cleanly.
    res_cfg = asyncio.run(svc.set_config(AnalyticsSetConfigArgs(config=AnalyticsConfig()), None))
    assert res_cfg.config_path == str(cfg_path)
    assert not hasattr(cache, "write_cached_response")
    assert not hasattr(cache, "read_cached_response")
