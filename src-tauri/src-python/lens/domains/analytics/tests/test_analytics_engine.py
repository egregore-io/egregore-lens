"""Unit & integration tests for Lens unified proxy & ticket analytics."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sqlite3

import pytest

from lens.domains.analytics.engine import (
    compute_active_time_ms,
    compute_agent_usage,
    compute_analytics_summary,
    compute_request_log,
    compute_ticket_usage,
)
from lens.domains.analytics.pricing import (
    compute_request_cost_usd,
    load_analytics_config,
    resolve_model_price,
    save_analytics_config,
)
from lens.domains.analytics.schemas import (
    AnalyticsAgentUsageArgs,
    AnalyticsConfig,
    AnalyticsRequestLogArgs,
    AnalyticsSetConfigArgs,
    AnalyticsSummaryArgs,
    AnalyticsTicketUsageArgs,
    BudgetRule,
    ModelPriceRate,
)
from lens.domains.analytics.service import AnalyticsService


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


def _create_pact_db(path: Path, *, records: list[tuple], episodes: list[tuple], ep_nodes: list[tuple]) -> None:
    conn = sqlite3.connect(str(path))
    conn.execute(
        """
        CREATE TABLE memory_records (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            node_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            timestamp_ms INTEGER,
            who_name TEXT NOT NULL DEFAULT '',
            harness TEXT NOT NULL DEFAULT 'unknown',
            model TEXT NOT NULL DEFAULT '',
            project TEXT NOT NULL DEFAULT '',
            ticket_refs TEXT NOT NULL DEFAULT '',
            text TEXT NOT NULL DEFAULT 'SECRET_BODY_MUST_NEVER_BE_READ'
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE memory_episodes (
            episode_id TEXT PRIMARY KEY,
            identity_id TEXT NOT NULL,
            started_at_ms INTEGER,
            ended_at_ms INTEGER,
            turn_count INTEGER NOT NULL DEFAULT 0,
            about_json TEXT NOT NULL DEFAULT '{}'
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE episode_nodes (
            episode_id TEXT NOT NULL,
            recording_id TEXT NOT NULL,
            node_id TEXT NOT NULL
        )
        """
    )
    conn.executemany(
        """
        INSERT INTO memory_records (node_id, session_id, timestamp_ms, who_name, harness, model, project, ticket_refs, text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        records,
    )
    conn.executemany(
        """
        INSERT INTO memory_episodes (episode_id, identity_id, started_at_ms, ended_at_ms, turn_count, about_json)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        episodes,
    )
    conn.executemany(
        "INSERT INTO episode_nodes (episode_id, recording_id, node_id) VALUES (?, ?, ?)",
        ep_nodes,
    )
    conn.commit()
    conn.close()


def _create_board_db(path: Path, now_ms: int) -> None:
    conn = sqlite3.connect(str(path))
    conn.executescript(
        """
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE project_runtime_links (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            target_id TEXT NOT NULL,
            role TEXT,
            metadata_json TEXT
        );
        CREATE TABLE action_items (
            id TEXT PRIMARY KEY,
            ref_number INTEGER,
            title TEXT NOT NULL,
            project_id TEXT,
            status TEXT,
            assignee_json TEXT,
            created_at INTEGER,
            completed_at INTEGER,
            item_json TEXT
        );
        CREATE TABLE action_item_updates (
            id TEXT PRIMARY KEY,
            item_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            body TEXT NOT NULL,
            author TEXT,
            created_at INTEGER NOT NULL
        );
        """
    )
    conn.execute("INSERT INTO projects VALUES ('proj_nexus', 'Nexus')")
    conn.execute("INSERT INTO projects VALUES ('proj_lens', 'Lens')")
    conn.execute(
        "INSERT INTO project_runtime_links VALUES ('lnk_1', 'proj_nexus', 'nexus_agent', 'agt_engineer', 'builder', ?)",
        (json.dumps({"label": "engineer", "jobRole": "builder"}),),
    )
    conn.execute(
        "INSERT INTO project_runtime_links VALUES ('lnk_2', 'proj_nexus', 'nexus_agent', 'agt_reviewer', 'reviewer', ?)",
        (json.dumps({"label": "reviewer", "jobRole": "reviewer"}),),
    )
    conn.execute(
        "INSERT INTO action_items VALUES ('item_1626', 1626, 'Proxy analytics', 'proj_nexus', 'done', ?, ?, ?, '{}')",
        (json.dumps({"id": "agt_engineer"}), now_ms - 10_000_000, now_ms - 100_000),
    )
    conn.execute(
        "INSERT INTO action_items VALUES ('item_1609', 1609, 'Role-free launch', 'proj_lens', 'in_progress', ?, ?, NULL, '{}')",
        (json.dumps({"id": "agt_engineer"}), now_ms - 4_000_000),
    )
    # lifecycle: started -> in_review -> held by maintainer -> in_progress -> in_review -> passed by maintainer -> done
    conn.executemany(
        "INSERT INTO action_item_updates VALUES (?, ?, ?, ?, ?, ?)",
        [
            ("u1", "item_1626", "status_change", "Todo → In Progress", "engineer", now_ms - 9_000_000),
            ("u2", "item_1626", "status_change", "In Progress → In Review", "engineer", now_ms - 2_000_000),
            ("u3", "item_1626", "held", "HOLD r1", "reviewer", now_ms - 1_500_000),
            ("u4", "item_1626", "status_change", "In Review → In Progress", "engineer", now_ms - 1_200_000),
            ("u5", "item_1626", "status_change", "In Progress → In Review", "engineer", now_ms - 800_000),
            ("u6", "item_1626", "passed", "PASS r2", "reviewer", now_ms - 400_000),
            ("u7", "item_1626", "status_change", "In Review → Done", "engineer", now_ms - 100_000),
            ("u8", "item_1609", "status_change", "Todo → In Progress", "engineer", now_ms - 3_500_000),
        ],
    )
    conn.commit()
    conn.close()


def test_pricing_normalization_overrides_and_unpriced_models(tmp_path: Path) -> None:
    cfg = AnalyticsConfig()
    rate, src = resolve_model_price("anthropic/claude-sonnet-4-5-20250929", cfg)
    assert rate is not None and src == "builtin"
    assert rate.input_per_million_usd == 3.0

    cost, src2 = compute_request_cost_usd(
        model="gpt-5.4-2026-03-01",
        input_tokens=1_000_000,
        output_tokens=100_000,
        cache_read_tokens=200_000,
        cache_creation_tokens=0,
        config=cfg,
    )
    assert src2 == "builtin"
    assert cost == pytest.approx(2.5 + 1.5 + 0.05, rel=1e-6)

    # Unknown model returns None (never fake $0)
    unknown_cost, unknown_src = compute_request_cost_usd(
        model="local-custom-llm-7b",
        input_tokens=5000,
        output_tokens=1000,
        cache_read_tokens=0,
        cache_creation_tokens=0,
        config=cfg,
    )
    assert unknown_cost is None and unknown_src == "unpriced"

    # Custom override takes precedence and persists atomically with 0600 permissions
    cfg_path = tmp_path / "analytics-config.json"
    saved = save_analytics_config(
        AnalyticsConfig(
            modelPriceOverrides={
                "local-custom-llm-7b": ModelPriceRate(
                    inputPerMillionUsd=1.0,
                    outputPerMillionUsd=2.0,
                    cacheReadPerMillionUsd=0.1,
                    cacheCreationPerMillionUsd=0.0,
                )
            },
            budgets=[
                BudgetRule(
                    id="b-team",
                    label="Team daily",
                    scopeKind="global",
                    scopeId="",
                    period="daily",
                    limitUsd=50.0,
                    warnAtPct=80.0,
                )
            ],
        ),
        cfg_path,
    )
    assert (cfg_path.stat().st_mode & 0o777) == 0o600
    reloaded = load_analytics_config(cfg_path)
    assert reloaded == saved
    custom_cost, custom_src = compute_request_cost_usd(
        model="local-custom-llm-7b",
        input_tokens=1_000_000,
        output_tokens=500_000,
        cache_read_tokens=0,
        cache_creation_tokens=0,
        config=reloaded,
    )
    assert custom_src == "custom"
    assert custom_cost == pytest.approx(2.0, rel=1e-6)

    # Symlink refusal on save
    link = tmp_path / "symlink-config.json"
    link.symlink_to(cfg_path)
    with pytest.raises(ValueError, match="symlink"):
        save_analytics_config(AnalyticsConfig(), link)


def test_active_time_excludes_wall_clock_idle_gaps() -> None:
    cfg = AnalyticsConfig(activeTurnIdleGapMs=300_000, intraTurnCallGapMs=60_000)
    t0 = 1_700_000_000_000
    # Two bursts separated by a 2-hour idle gap:
    # Burst 1: call at t0 (latency 2000ms) + call at t0+10_000ms (latency 3000ms) -> active span [t0-2000, t0+10_000] = 12_000ms
    # Idle 2 hours (7_200_000ms) -> MUST NOT BE COUNTED
    # Burst 2: call at t0+7_200_000 (latency 4000ms) -> 4_000ms
    active_ms, source = compute_active_time_ms(
        [
            ("agt_1", t0, 2000),
            ("agt_1", t0 + 10_000, 3000),
            ("agt_1", t0 + 7_200_000, 4000),
        ],
        [],
        config=cfg,
    )
    assert source == "proxy_latency"
    assert active_ms == 16_000


def test_full_analytics_attribution_review_rounds_budgets_and_request_log(tmp_path: Path) -> None:
    now_ms = 1_797_400_000_000  # fixed reference timestamp
    logs_db = tmp_path / "logs.db"
    pact_db = tmp_path / "memory.sqlite"
    board_db = tmp_path / "board.db"
    cfg_path = tmp_path / "analytics-config.json"

    _create_board_db(board_db, now_ms)

    # PACT episode explicitly anchors session s_reviewer_1 to during first build burst
    _create_pact_db(
        pact_db,
        records=[
            ("n1", "s_engineer_1", now_ms - 8_800_000, "engineer", "claude", "claude-sonnet-4-5", "Nexus", "T-1626", "SECRET_PROMPT_1"),
            ("n2", "s_engineer_1", now_ms - 8_740_000, "engineer", "claude", "claude-sonnet-4-5", "Nexus", "T-1626", "SECRET_PROMPT_2"),
        ],
        episodes=[
            ("ep_1626_build", "agt_engineer", now_ms - 8_850_000, now_ms - 8_700_000, 2, json.dumps({"ticket_refs": ["T-1626"], "project": "Nexus"})),
        ],
        ep_nodes=[
            ("ep_1626_build", "rec_1", "n1"),
            ("ep_1626_build", "rec_1", "n2"),
        ],
    )

    _create_logs_db(
        logs_db,
        [
            # 1) PACT-attributed build call by reviewer on the first ticket (numeric tokens)
            (
                now_ms - 8_780_000,
                "proxy.usage.observed",
                "agt_engineer",
                "s_engineer_1",
                2500,
                json.dumps(
                    {
                        "provider": "anthropic",
                        "harness": "claude",
                        "account_ref": "acc_claude_1",
                        "model": "claude-sonnet-4-5-20250929",
                        "status": 200,
                        "latency_ms": 2500,
                        "input_tokens": 100_000,
                        "output_tokens": 20_000,
                        "cache_read_tokens": 50_000,
                        "cache_creation_tokens": 10_000,
                    }
                ),
            ),
            # 2) Reviewer call by maintainer during review round 1 (Board review window + legacy Some string format!)
            (
                now_ms - 1_600_000,
                "proxy.usage.observed",
                "agt_reviewer",
                "s_reviewer_1",
                None,
                json.dumps(
                    {
                        "provider": "openai",
                        "harness": "codex",
                        "account_ref": "acc_codex_1",
                        "model": "gpt-5.4",
                        "status": "Some(200)",
                        "latency_ms": "Some(3000)",
                        "input_tokens": "Some(80000)",
                        "output_tokens": "Some(10000)",
                        "cache_read_tokens": "Some(0)",
                        "cache_creation_tokens": "Some(0)",
                    }
                ),
            ),
            # 3) Board-interval attributed call by reviewer on the other ticket (no PACT episode) + HTTP 429 error
            (
                now_ms - 3_400_000,
                "proxy.usage.observed",
                "agt_engineer",
                "s_engineer_2",
                1200,
                json.dumps(
                    {
                        "provider": "google",
                        "harness": "agy",
                        "model": "unknown-experimental-model",
                        "status": 429,
                        "latency_ms": 1200,
                        "input_tokens": 5000,
                        "output_tokens": 0,
                        "cache_read_tokens": 0,
                        "cache_creation_tokens": 0,
                    }
                ),
            ),
            # 4) Unattributed call (outside any episode or active board interval)
            (
                now_ms - 50_000,
                "proxy.usage.observed",
                "agt_reviewer",
                "s_reviewer_idle",
                900,
                json.dumps(
                    {
                        "provider": "openai",
                        "harness": "codex",
                        "model": "gpt-5.4",
                        "status": 200,
                        "latency_ms": 900,
                        "input_tokens": 10_000,
                        "output_tokens": 2_000,
                        "cache_read_tokens": 0,
                        "cache_creation_tokens": 0,
                    }
                ),
            ),
        ],
    )

    # Configure tight daily budgets so warning + exceeded alerts trigger
    save_analytics_config(
        AnalyticsConfig(
            budgets=[
                BudgetRule(
                    id="b-engineer-day",
                    label="Engineer daily cap",
                    scopeKind="agent",
                    scopeId="agt_engineer",
                    period="daily",
                    limitUsd=0.50,
                    warnAtPct=80.0,
                ),
                BudgetRule(
                    id="b-reviewer-day",
                    label="Reviewer daily cap",
                    scopeKind="agent",
                    scopeId="agt_reviewer",
                    period="daily",
                    limitUsd=0.45,
                    warnAtPct=80.0,
                ),
            ]
        ),
        cfg_path,
    )

    summary = compute_analytics_summary(
        window="7d",
        timezone="UTC",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=pact_db,
        board_db_path=board_db,
        config_path=cfg_path,
    )

    assert summary.sources.nexus_logs_db_available is True
    assert summary.sources.pact_index_available is True
    assert summary.sources.board_db_available is True
    assert summary.totals.requests == 4
    assert summary.totals.error_requests == 1
    assert summary.totals.input_tokens == 195_000
    assert summary.totals.output_tokens == 32_000
    assert summary.totals.cache_read_tokens == 50_000
    assert summary.totals.cache_creation_tokens == 10_000
    assert summary.totals.total_tokens == 287_000
    assert summary.totals.priced_requests == 3
    assert summary.totals.unpriced_requests == 1
    assert summary.totals.cost_usd is not None and summary.totals.cost_usd > 0.9

    # Dimensions present: model, agent, project, role, ticket, episode, reviewRounds
    assert {m.model for m in summary.by_model} == {
        "claude-sonnet-4-5-20250929",
        "gpt-5.4",
        "unknown-experimental-model",
    }
    unpriced_row = next(m for m in summary.by_model if m.model == "unknown-experimental-model")
    assert unpriced_row.price_source == "unpriced"
    assert unpriced_row.totals.cost_usd is None

    assert {a.agent_name for a in summary.by_agent} == {"engineer", "reviewer"}
    builder_row = next(a for a in summary.by_agent if a.agent_name == "engineer")
    assert len(builder_row.daily_tokens) == 7
    assert len(builder_row.daily_active_time_ms) == 7
    assert sum(builder_row.daily_tokens) == builder_row.totals.total_tokens
    assert sum(builder_row.daily_active_time_ms) > 0
    assert {r.role for r in summary.by_role} == {"builder", "reviewer"}
    assert len(summary.by_episode) == 1
    assert summary.by_episode[0].episode_id == "ep_1626_build"
    assert summary.by_episode[0].ticket_ref == "T-1626"

    # Review rounds summary
    assert summary.review_rounds.tickets_with_reviews == 1
    assert summary.review_rounds.total_review_rounds == 2
    assert summary.review_rounds.held_rounds == 1
    assert summary.review_rounds.passed_rounds == 1
    assert summary.review_rounds.review_requests == 1
    assert summary.review_rounds.review_tokens == 90_000

    # Budgets & alerts triggered
    by_budget = {b.id: b for b in summary.budgets}
    assert by_budget["b-engineer-day"].status == "exceeded"
    assert by_budget["b-reviewer-day"].status == "warning"
    assert len(summary.alerts) == 2

    # Ticket detail query for the first ticket
    ticket_res = compute_ticket_usage(
        ticket_ref="T-1626",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=pact_db,
        board_db_path=board_db,
        config_path=cfg_path,
    )
    assert ticket_res.ticket_ref == "T-1626"
    assert ticket_res.review_rounds == 2
    assert ticket_res.held_rounds == 1
    assert ticket_res.passed_rounds == 1
    assert len(ticket_res.agents) == 2
    assert {a.agent_name for a in ticket_res.agents} == {"engineer", "reviewer"}
    assert ticket_res.totals.total_tokens == 270_000
    assert ticket_res.totals.active_time_ms == 60_000  # PACT 60s turn span, NOT 9_000_000ms wall-clock!

    # Agent query resolves by display name ("reviewer") too
    agent_res = compute_agent_usage(
        agent_name="engineer",
        window="7d",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=pact_db,
        board_db_path=board_db,
        config_path=cfg_path,
    )
    assert agent_res.agent_id == "agt_engineer"
    assert agent_res.role == "builder"
    assert agent_res.totals.requests == 2
    assert agent_res.day_totals.requests == 2

    # Body-free request log with attribution & filtering
    req_log = compute_request_log(
        window="7d",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=pact_db,
        board_db_path=board_db,
        config_path=cfg_path,
        limit=2,
        offset=0,
    )
    assert req_log.total_count == 4
    assert len(req_log.rows) == 2
    assert req_log.has_more is True
    assert req_log.rows[0].attribution_source == "unattributed"
    dumped = json.dumps(req_log.model_dump(by_alias=True))
    assert "SECRET_PROMPT" not in dumped
    assert "SECRET_BODY" not in dumped

    err_only = compute_request_log(
        window="7d",
        status_class="error",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=pact_db,
        board_db_path=board_db,
        config_path=cfg_path,
    )
    assert err_only.total_count == 1
    assert err_only.rows[0].ticket_ref == "T-1609"
    assert err_only.rows[0].attribution_source == "board_interval"


def test_analytics_service_async_commands_and_missing_dbs(tmp_path: Path) -> None:
    svc = AnalyticsService(
        logs_db_path=tmp_path / "missing-logs.db",
        pact_db_path=tmp_path / "missing-pact.sqlite",
        board_db_path=tmp_path / "missing-board.db",
        config_path=tmp_path / "analytics-config.json",
    )

    async def _run() -> None:
        summary = await svc.summary(AnalyticsSummaryArgs(window="24h"))
        assert summary.totals.requests == 0
        assert summary.sources.nexus_logs_db_available is False
        assert summary.sources.pact_index_available is False
        assert summary.sources.board_db_available is False

        agent = await svc.agent_usage(AnalyticsAgentUsageArgs(agentName="engineer"))
        assert agent.totals.requests == 0

        ticket = await svc.ticket_usage(AnalyticsTicketUsageArgs(ticketRef="T-9999"))
        assert ticket.totals.requests == 0

        reqs = await svc.request_log(AnalyticsRequestLogArgs(window="7d"))
        assert reqs.rows == []

        cfg_res = await svc.get_config()
        assert cfg_res.config.version == 1
        assert "claude-opus-4-6" in cfg_res.builtin_model_prices

        updated = await svc.set_config(
            AnalyticsSetConfigArgs(
                config=AnalyticsConfig(
                    budgets=[
                        BudgetRule(
                            id="g1",
                            label="Global weekly",
                            scopeKind="global",
                            scopeId="",
                            period="weekly",
                            limitUsd=250.0,
                        )
                    ]
                )
            )
        )
        assert len(updated.config.budgets) == 1
        assert updated.config.budgets[0].limit_usd == 250.0

    asyncio.run(_run())


def test_nested_pact_multi_db_empty_board_owner_and_window_session_isolation(tmp_path: Path) -> None:
    """Regressions for r2:
    1) Nested pact-memory-index/<agent>/<recording>/<space>/memory.sqlite layout + symlink refusal.
    2) board_items.owner = '' falls back to action_items.assignee_json via NULLIF.
    3) Empty session sets never leak fleet-wide PACT turns into idle agents or empty slices.
    4) 24h window clips 7d-fetched PACT turns strictly to [start_ms, end_ms].
    5) sent_to_review / held closes the review interval before rework.
    """
    now_ms = 1_797_400_000_000
    logs_db = tmp_path / "logs.db"
    pact_root = tmp_path / "pact-memory-index"
    board_db = tmp_path / "board.db"
    cfg_path = tmp_path / "analytics-config.json"

    # 1) Nested multi-DB PACT layout across two agents + one symlinked DB that must be skipped
    db_builder = pact_root / "agt_engineer" / "rec_a" / "space_v1" / "memory.sqlite"
    db_reviewer = pact_root / "agt_reviewer" / "rec_b" / "space_v1" / "memory.sqlite"
    db_builder.parent.mkdir(parents=True)
    db_reviewer.parent.mkdir(parents=True)

    # Older-than-24h (3 days ago) PACT turns for reviewer (must NOT inflate 24h activeTimeMs!)
    three_days_ago = now_ms - 3 * 86_400_000
    _create_pact_db(
        db_builder,
        records=[
            ("k_old_1", "s_engineer_old", three_days_ago, "engineer", "claude", "claude-sonnet-4-5", "Nexus", "T-2001", "SECRET"),
            ("k_old_2", "s_engineer_old", three_days_ago + 180_000, "engineer", "claude", "claude-sonnet-4-5", "Nexus", "T-2001", "SECRET"),
            ("k_now_1", "s_engineer_now", now_ms - 120_000, "engineer", "claude", "claude-sonnet-4-5", "Nexus", "T-2001", "SECRET"),
            ("k_now_2", "s_engineer_now", now_ms - 90_000, "engineer", "claude", "claude-sonnet-4-5", "Nexus", "T-2001", "SECRET"),
        ],
        episodes=[
            ("ep_k_now", "agt_engineer", now_ms - 130_000, now_ms - 80_000, 2, json.dumps({"ticket_refs": ["T-2001"], "project": "Nexus"})),
        ],
        ep_nodes=[
            ("ep_k_now", "rec_a", "k_now_1"),
            ("ep_k_now", "rec_a", "k_now_2"),
        ],
    )
    _create_pact_db(
        db_reviewer,
        records=[
            ("r_1", "s_reviewer_active", now_ms - 300_000, "reviewer", "codex", "gpt-5.4", "Nexus", "T-2002", "SECRET"),
            ("r_2", "s_reviewer_active", now_ms - 60_000, "reviewer", "codex", "gpt-5.4", "Nexus", "T-2002", "SECRET"),
        ],
        episodes=[],
        ep_nodes=[],
    )
    # Symlinked DB under pact_root must be ignored
    sym_dir = pact_root / "agt_symlink"
    sym_dir.symlink_to(db_reviewer.parent)

    # 2) Board DB with board_items.owner = '' (DEFAULT '') and sent_to_review -> held -> rework
    conn = sqlite3.connect(str(board_db))
    conn.executescript(
        """
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE project_runtime_links (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL,
            target_id TEXT NOT NULL, role TEXT, metadata_json TEXT
        );
        CREATE TABLE action_items (
            id TEXT PRIMARY KEY, ref_number INTEGER, title TEXT NOT NULL,
            project_id TEXT, status TEXT, assignee_json TEXT,
            created_at INTEGER, completed_at INTEGER, item_json TEXT
        );
        CREATE TABLE board_items (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '',
            type TEXT NOT NULL DEFAULT 'ticket', created_at INTEGER, completed_at INTEGER
        );
        CREATE TABLE action_item_updates (
            id TEXT PRIMARY KEY, item_id TEXT NOT NULL, kind TEXT NOT NULL,
            body TEXT NOT NULL, author TEXT, created_at INTEGER NOT NULL
        );
        """
    )
    conn.execute("INSERT INTO projects VALUES ('proj_nexus', 'Nexus')")
    conn.execute(
        "INSERT INTO project_runtime_links VALUES ('l1', 'proj_nexus', 'nexus_agent', 'agt_engineer', 'builder', ?)",
        (json.dumps({"label": "engineer"}),),
    )
    conn.execute(
        "INSERT INTO action_items VALUES ('item_2001', 2001, 'Nested PACT test', 'proj_nexus', 'in_progress', ?, ?, NULL, '{}')",
        (json.dumps({"id": "agt_engineer"}), now_ms - 600_000),
    )
    # board_items has empty string owner/status/project_id (DEFAULT '') — must fall back to action_items!
    conn.execute(
        "INSERT INTO board_items VALUES ('item_2001', '', '', '', 'ticket', ?, NULL)",
        (now_ms - 600_000,),
    )
    conn.executemany(
        "INSERT INTO action_item_updates VALUES (?, ?, ?, ?, ?, ?)",
        [
            ("u1", "item_2001", "started", "Started", "engineer", now_ms - 500_000),
            ("u2", "item_2001", "sent_to_review", "Review ready", "engineer", now_ms - 300_000),
            ("u3", "item_2001", "held", "Fix edge case", "reviewer", now_ms - 200_000),
        ],
    )
    conn.commit()
    conn.close()

    # Logs: one recent event for reviewer (after held!), plus one 3-day-old event for reviewer
    _create_logs_db(
        logs_db,
        [
            (
                three_days_ago + 10_000,
                "proxy.usage.observed",
                "agt_engineer",
                "s_engineer_old",
                2000,
                json.dumps({"model": "claude-sonnet-4-5", "status": 200, "input_tokens": 1000, "output_tokens": 200}),
            ),
            (
                now_ms - 100_000,
                "proxy.usage.observed",
                "agt_engineer",
                "s_engineer_now",
                1500,
                json.dumps({"model": "claude-sonnet-4-5", "status": 200, "input_tokens": 2000, "output_tokens": 500}),
            ),
        ],
    )

    # Verify nested PACT root discovered, 24h window clips 3-day-old PACT turns (30s active, NOT 180s+240s!)
    summary_24h = compute_analytics_summary(
        window="24h",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=pact_root,
        board_db_path=board_db,
        config_path=cfg_path,
    )
    assert summary_24h.sources.pact_index_available is True
    assert summary_24h.totals.requests == 1
    assert summary_24h.totals.active_time_ms == 30_000  # only k_now_1..k_now_2 (30s), not 3-day-old or maintainer!
    assert summary_24h.by_ticket[0].ticket_ref == "T-2001"
    assert summary_24h.by_ticket[0].held_rounds == 1
    assert summary_24h.by_episode[0].episode_id == "ep_k_now"

    # Post-held event at now_ms - 100_000 must NOT be tagged in_review_round because held closed the review interval
    req_log = compute_request_log(
        window="24h",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=pact_root,
        board_db_path=board_db,
        config_path=cfg_path,
    )
    assert len(req_log.rows) == 1
    assert req_log.rows[0].in_review_round is False

    # Empty filtered slice must report 0 activeTimeMs (must NOT leak fleet-wide PACT turns!)
    empty_summary = compute_analytics_summary(
        window="24h",
        model="nonexistent-model",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=pact_root,
        board_db_path=board_db,
        config_path=cfg_path,
    )
    assert empty_summary.totals.requests == 0
    assert empty_summary.totals.active_time_ms == 0
    assert empty_summary.totals.active_time_source == "none"

    # Idle agent (0 proxy events) must report 0 activeTimeMs in both totals and dayTotals!
    idle_agent = compute_agent_usage(
        agent_name="idle-bot",
        window="24h",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=pact_root,
        board_db_path=board_db,
        config_path=cfg_path,
    )
    assert idle_agent.totals.active_time_ms == 0
    assert idle_agent.day_totals.active_time_ms == 0


def test_90d_window_weekly_buckets_durable_rollups_and_pruned_logs(tmp_path: Path) -> None:
    """90d emits 13 weekly buckets, survives logs.db pruning via 95d daily rollups,
    avoids double-counting raw vs rolled-up days, applies dynamic pricing overrides, and prunes >95d."""
    from lens.domains.analytics.rollups import read_daily_rollups, sync_daily_rollups
    from lens.domains.analytics.sources import read_proxy_usage_events

    now_ms = 1_780_000_000_000  # fixed deterministic timestamp
    day_ms = 86_400_000
    logs_db = tmp_path / "logs.db"
    cfg_path = tmp_path / "analytics-config.json"
    rollup_db = tmp_path / "analytics-rollups.sqlite3"
    empty_pact = tmp_path / "no-pact"
    empty_board = tmp_path / "no-board.sqlite3"

    # Seed historical events at day -100 (expired past 95d), day -75, day -45, and day -2
    _create_logs_db(
        logs_db,
        [
            (
                now_ms - 100 * day_ms,
                "proxy.usage.observed",
                "agt_engineer",
                "s_expired",
                1200,
                json.dumps({"model": "claude-sonnet-4-5", "provider": "anthropic", "harness": "claude", "status": 200, "input_tokens": 9999, "output_tokens": 999}),
            ),
            (
                now_ms - 75 * day_ms,
                "proxy.usage.observed",
                "agt_engineer",
                "s_old_75",
                2500,
                json.dumps({"model": "claude-sonnet-4-5", "provider": "anthropic", "harness": "claude", "status": 200, "input_tokens": 4000, "output_tokens": 1000}),
            ),
            (
                now_ms - 45 * day_ms,
                "proxy.usage.observed",
                "agt_maintainer",
                "s_old_45",
                3000,
                json.dumps({"model": "gpt-5.4", "provider": "openai", "harness": "codex", "status": 500, "input_tokens": 2000, "output_tokens": 500}),
            ),
            (
                now_ms - 2 * day_ms,
                "proxy.usage.observed",
                "agt_engineer",
                "s_recent",
                1800,
                json.dumps({"model": "claude-sonnet-4-5", "provider": "anthropic", "harness": "claude", "status": 200, "input_tokens": 6000, "output_tokens": 1500}),
            ),
        ],
    )

    # First 90d query syncs rollups and aggregates all 3 in-window events (excluding day -100)
    first = compute_analytics_summary(
        window="90d",
        timezone="UTC",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=empty_pact,
        board_db_path=empty_board,
        config_path=cfg_path,
        rollup_db_path=rollup_db,
    )
    assert first.window == "90d"
    assert len(first.series) == 13  # 13 weekly buckets across 90 days
    assert first.totals.requests == 3
    assert first.totals.error_requests == 1
    assert first.totals.total_tokens == (4000 + 1000) + (2000 + 500) + (6000 + 1500)
    assert sum(b.total_tokens for b in first.series) == first.totals.total_tokens
    assert sum(b.requests for b in first.series) == first.totals.requests

    # Verify day -100 was pruned past 95-day retention in rollups DB
    all_rollups, ok = read_daily_rollups(since_day_utc="2000-01-01", rollup_db_path=rollup_db)
    assert ok is True
    assert len(all_rollups) == 3

    # Simulate logs.db archiving/pruning everything older than 30 days!
    conn = sqlite3.connect(str(logs_db))
    conn.execute("DELETE FROM log_events WHERE ts_ms < ?", (now_ms - 30 * day_ms,))
    conn.commit()
    conn.close()

    # Re-run 90d summary: historical day -75 & day -45 come seamlessly from rollups, day -2 from raw logs, ZERO double counting!
    after_prune = compute_analytics_summary(
        window="90d",
        timezone="UTC",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=empty_pact,
        board_db_path=empty_board,
        config_path=cfg_path,
        rollup_db_path=rollup_db,
    )
    assert after_prune.totals.requests == 3
    assert after_prune.totals.error_requests == 1
    assert after_prune.totals.total_tokens == first.totals.total_tokens
    assert after_prune.totals.active_time_ms > 0
    assert len(after_prune.by_agent) == 2
    assert len(after_prune.by_model) == 2
    assert sum(b.total_tokens for b in after_prune.series) == after_prune.totals.total_tokens

    # Agent-scoped 90d query also preserves pruned historical rollups without leaking other agents
    builder_90d = compute_agent_usage(
        agent_id="agt_engineer",
        window="90d",
        timezone="UTC",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=empty_pact,
        board_db_path=empty_board,
        config_path=cfg_path,
        rollup_db_path=rollup_db,
    )
    assert builder_90d.window == "90d"
    assert len(builder_90d.series) == 13
    assert builder_90d.totals.requests == 2
    assert builder_90d.totals.total_tokens == (4000 + 1000) + (6000 + 1500)

    # Dynamic custom pricing override applies retroactively across rolled-up 90d data
    custom_cfg = AnalyticsConfig(
        modelPriceOverrides={
            "claude-sonnet-4-5": ModelPriceRate(
                inputPerMillionUsd=10.0,
                outputPerMillionUsd=20.0,
                source="custom",
            )
        }
    )
    save_analytics_config(custom_cfg, cfg_path)
    repriced = compute_agent_usage(
        agent_id="agt_engineer",
        window="90d",
        timezone="UTC",
        now_ms=now_ms,
        logs_db_path=logs_db,
        pact_db_path=empty_pact,
        board_db_path=empty_board,
        config_path=cfg_path,
        rollup_db_path=rollup_db,
    )
    # 10_000 input @ $10/1M = $0.10, 2_500 output @ $20/1M = $0.05 -> $0.15
    assert repriced.totals.cost_usd == pytest.approx(0.15, abs=1e-6)

    # Newest-first raw scan cap preserves most recent events when truncated
    cap_logs = tmp_path / "cap-logs.db"
    _create_logs_db(
        cap_logs,
        [
            (now_ms - (10 - i) * day_ms, "proxy.usage.observed", "agt_engineer", f"s_{i}", 500, json.dumps({"model": "gpt-5.4", "status": 200, "input_tokens": 100, "output_tokens": 50}))
            for i in range(10)
        ],
    )
    evs, avail, truncated = read_proxy_usage_events(
        since_ms=now_ms - 20 * day_ms,
        until_ms=now_ms,
        logs_db_path=cap_logs,
        limit=3,
    )
    assert avail is True
    assert truncated is True
    assert len(evs) == 3
    # Must be the 3 NEWEST events, returned in chronological ASC order
    assert [e.ts_ms for e in evs] == [
        now_ms - 3 * day_ms,
        now_ms - 2 * day_ms,
        now_ms - 1 * day_ms,
    ]
    assert sync_daily_rollups(logs_db_path=cap_logs, rollup_db_path=tmp_path / "cap-rollups.sqlite3", now_ms=now_ms) is True


