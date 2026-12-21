"""Regression tests for board link churn & add->prune->add flapping."""
from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any

import pytest

from lens.domains.board import attribution as board_attribution
from lens.domains.board import store as board_store
from lens.stores import scaffold_cache as sc


@pytest.fixture
def isolated_board_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    return db_path


def _count_link_events(db_path: Path, item_id: str) -> dict[str, int]:
    con = sqlite3.connect(str(db_path))
    try:
        rows = con.execute(
            """
            SELECT event_type, COUNT(*)
            FROM board_events
            WHERE item_key = ?
              AND event_type IN ('link.added', 'link.updated', 'link.pruned')
            GROUP BY event_type
            """,
            (item_id,),
        ).fetchall()
        return {str(k): int(v) for k, v in rows}
    finally:
        con.close()


def test_add_link_is_idempotent_when_unchanged_for_auto_and_manual(isolated_board_env: Path) -> None:
    item = board_store.create_item(title="Idempotent links", item_type="ticket", actor="test")
    item_id = item["id"]

    # 1. Auto link: first call emits link.added; identical repeat emits ZERO link.updated events.
    first = board_store.add_link(
        from_id=item_id,
        kind="implemented_in",
        to_type="branch",
        to_ref="feat/t43-test-researcher",
        metadata={"agentName": "researcher", "source": "pact.recording"},
        actor="researcher",
        origin="auto",
        rule="branch_name",
    )
    assert first.get("unchanged") is not True
    assert _count_link_events(isolated_board_env, item_id) == {"link.added": 1}

    second = board_store.add_link(
        from_id=item_id,
        kind="implemented_in",
        to_type="branch",
        to_ref="feat/t43-test-researcher",
        metadata={"agentName": "researcher", "source": "pact.recording"},
        actor="researcher",
        origin="auto",
        rule="branch_name",
    )
    assert second.get("unchanged") is True
    assert "event" not in second
    assert _count_link_events(isolated_board_env, item_id) == {"link.added": 1}

    # Changing metadata DOES emit link.updated once.
    third = board_store.add_link(
        from_id=item_id,
        kind="implemented_in",
        to_type="branch",
        to_ref="feat/t43-test-researcher",
        metadata={"agentName": "researcher", "source": "pact.recording", "commitSubject": "real change"},
        actor="researcher",
        origin="auto",
        rule="branch_name",
    )
    assert third.get("updatedInPlace") is True
    assert _count_link_events(isolated_board_env, item_id) == {"link.added": 1, "link.updated": 1}

    # 2. Manual link: identical repeat emits ZERO link.updated events.
    m1 = board_store.add_link(
        from_id=item_id,
        kind="documented_by",
        to_type="document",
        to_ref="plans/t43.md",
        metadata={"title": "Plan"},
        actor="user",
        origin="manual",
    )
    assert m1.get("unchanged") is not True
    m2 = board_store.add_link(
        from_id=item_id,
        kind="documented_by",
        to_type="document",
        to_ref="plans/t43.md",
        metadata={"title": "Plan"},
        actor="user",
        origin="manual",
    )
    assert m2.get("unchanged") is True
    assert "event" not in m2
    assert _count_link_events(isolated_board_env, item_id) == {"link.added": 2, "link.updated": 1}


def test_replaying_ingested_worktree_add_and_remove_does_not_flap(isolated_board_env: Path) -> None:
    item = board_store.create_item(title="Flap test", item_type="ticket", actor="test")
    item_id = item["id"]
    item_ref = item["ref"]
    branch = f"fix/{item_ref.lower()}-no-flap-researcher"
    wt_path = f"/tmp/{item_ref.lower()}-wt"

    envelopes: list[dict[str, Any]] = [
        {
            "idempotencyKey": "pact:rec1:wt-add",
            "timestampMs": 1_000_000,
            "source": "pact.recording",
            "agentId": "a_s_researcher",
            "agentName": "researcher",
            "kind": "git.worktree",
            "exitCode": 0,
            "payload": {"branch": branch, "worktree": wt_path},
        },
        {
            "idempotencyKey": "pact:rec1:commit-1",
            "timestampMs": 1_010_000,
            "source": "pact.recording",
            "agentId": "a_s_researcher",
            "agentName": "researcher",
            "kind": "git.commit",
            "exitCode": 0,
            "payload": {"branch": branch, "worktree": wt_path, "commitSha": "abc1234", "commitSubject": "fix"},
        },
        {
            "idempotencyKey": "pact:rec1:wt-rem",
            "timestampMs": 1_020_000,
            "source": "pact.recording",
            "agentId": "a_s_researcher",
            "agentName": "researcher",
            "kind": "git.worktree_remove",
            "exitCode": 0,
            "payload": {"branch": branch, "worktree": wt_path},
        },
    ]

    # First pass: creates worktree + branch + pin, then prunes worktree once.
    for env in envelopes:
        res = board_attribution.ingest_event(dict(env))
        assert res["attributed"] is True
        assert res["deduped"] is False

    counts_after_first = _count_link_events(isolated_board_env, item_id)
    assert counts_after_first == {"link.added": 3, "link.pruned": 1}

    # Replay the exact same 3 envelopes 5 times (simulating PACT tool-row re-reads):
    # MUST emit ZERO additional link.added / link.updated / link.pruned events!
    for _ in range(5):
        for env in envelopes:
            res = board_attribution.ingest_event(dict(env))
            assert res["attributed"] is True
            assert res["deduped"] is True
            assert res["links"] == []

    assert _count_link_events(isolated_board_env, item_id) == counts_after_first

    # Confirm the worktree link remains pruned in board_links (0 active rows for wt_path).
    con = sqlite3.connect(str(isolated_board_env))
    try:
        states = [
            r[0]
            for r in con.execute(
                "SELECT state FROM board_links WHERE from_id = ? AND to_type = 'worktree' AND to_ref = ?",
                (item_id, wt_path),
            ).fetchall()
        ]
    finally:
        con.close()
    assert states == ["pruned"]


def test_failure_after_activity_commit_recovers_on_replay(
    isolated_board_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    item = board_store.create_item(title="Crash recovery test", item_type="ticket", actor="test")
    item_id = item["id"]
    item_ref = item["ref"]
    branch = f"fix/{item_ref.lower()}-recovery-researcher"

    env: dict[str, Any] = {
        "idempotencyKey": "pact:rec-crash:commit-1",
        "timestampMs": 1_050_000,
        "source": "pact.recording",
        "agentId": "a_s_researcher",
        "agentName": "researcher",
        "kind": "git.commit",
        "exitCode": 0,
        "payload": {"branch": branch, "commitSha": "def5678", "commitSubject": "recover"},
    }

    real_add_link = board_store.add_link
    attempts = {"n": 0}

    def flaky_add_link(*args: Any, **kwargs: Any) -> Any:
        attempts["n"] += 1
        if attempts["n"] == 1:
            raise RuntimeError("simulated crash after activity commit")
        return real_add_link(*args, **kwargs)

    monkeypatch.setattr(board_store, "add_link", flaky_add_link)

    # Attempt 1: activity commits, then add_link raises before effects are marked applied.
    with pytest.raises(RuntimeError, match="simulated crash"):
        board_attribution.ingest_event(dict(env))

    assert _count_link_events(isolated_board_env, item_id) == {}

    # Attempt 2 (replay): recovers cleanly and creates the link!
    res2 = board_attribution.ingest_event(dict(env))
    assert res2["attributed"] is True
    assert res2["deduped"] is False
    assert len(res2["links"]) == 1
    assert _count_link_events(isolated_board_env, item_id) == {"link.added": 1}

    # Attempt 3 (subsequent replay): effects are durably marked applied -> strict no-op.
    res3 = board_attribution.ingest_event(dict(env))
    assert res3["attributed"] is True
    assert res3["deduped"] is True
    assert res3["links"] == []
    assert _count_link_events(isolated_board_env, item_id) == {"link.added": 1}


def test_unexpanded_shell_var_worktree_tokens_are_ignored() -> None:
    cwd = "/home/operator/Projects/egregore-project/egregore-lens"

    # Unresolved first path with trailing commit-ish ("main") must NOT treat "main" as path or fall back to cwd.
    parsed_with_base = board_attribution.parse_git_command(
        'git worktree add -b fix/t123-a "$WT" main',
        cwd=cwd,
    )
    assert parsed_with_base == {
        "kind": "git.worktree",
        "branch": "fix/t123-a",
        "worktree": "",
    }

    # Unresolved first path without trailing commit-ish must NOT fall back to eff_cwd.
    parsed_no_base = board_attribution.parse_git_command(
        "git worktree add -b fix/t123-a $WT",
        cwd=cwd,
    )
    assert parsed_no_base == {
        "kind": "git.worktree",
        "branch": "fix/t123-a",
        "worktree": "",
    }

    # Relative path under variable cwd must also omit worktree.
    parsed_var_cwd = board_attribution.parse_git_command(
        "git worktree add -b fix/t123-a rel-wt main",
        cwd="/tmp/$WORKROOT",
    )
    assert parsed_var_cwd == {
        "kind": "git.worktree",
        "branch": "fix/t123-a",
        "worktree": "",
    }

    # No branch + unresolved path -> ignored completely.
    assert board_attribution.parse_git_command('git worktree add "$WT" main', cwd=cwd) is None

    # Worktree remove with unresolved var or relative path under variable cwd -> ignored.
    assert board_attribution.parse_git_command("git worktree remove --force $WT", cwd=cwd) is None
    assert board_attribution.parse_git_command("git worktree remove rel-wt", cwd="/tmp/$WORKROOT") is None


def test_upgrade_preexisting_activity_row_never_replays_as_pending(isolated_board_env: Path) -> None:
    item = board_store.create_item(title="Upgrade safety test", item_type="ticket", actor="test")
    item_id = item["id"]
    item_ref = item["ref"]
    branch = f"fix/{item_ref.lower()}-upgrade-researcher"
    wt_path = f"/tmp/{item_ref.lower()}-old-wt"

    # Simulate a pre-upgrade DB: historical git.worktree add is already in board_activity_events
    # (NOT in board_activity_effects_pending), while its historical remove lived in another unchanged PACT file.
    con = sqlite3.connect(str(isolated_board_env))
    try:
        con.execute(
            """
            INSERT INTO board_activity_events
            (event_id, idempotency_key, item_id, timestamp_ms, agent_id, kind, summary,
             detail_lines_json, exit_code, duration_ms, test_totals_json, source, rule, metadata_json, created_at_ms)
            VALUES ('ev_hist_1', 'pact:oldrec:wt-add', ?, 900000, 'a_s_researcher', 'git.worktree',
                    'historical add', '[]', 0, NULL, NULL, 'pact.recording', 'branch_name', '{}', 900000)
            """,
            (item_id,),
        )
        con.commit()
    finally:
        con.close()

    res = board_attribution.ingest_event(
        {
            "idempotencyKey": "pact:oldrec:wt-add",
            "timestampMs": 900_000,
            "source": "pact.recording",
            "agentId": "a_s_researcher",
            "agentName": "researcher",
            "kind": "git.worktree",
            "exitCode": 0,
            "payload": {"branch": branch, "worktree": wt_path},
        }
    )
    assert res["attributed"] is True
    assert res["deduped"] is True
    assert res["links"] == []
    assert _count_link_events(isolated_board_env, item_id) == {}


def test_failed_add_then_remove_then_retry_add_stays_pruned_by_supersession(
    isolated_board_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    item = board_store.create_item(title="Ordering supersession test", item_type="ticket", actor="test")
    item_id = item["id"]
    item_ref = item["ref"]
    branch = f"fix/{item_ref.lower()}-order-researcher"
    wt_path = f"/tmp/{item_ref.lower()}-order-wt"

    add_env: dict[str, Any] = {
        "idempotencyKey": "pact:ord:wt-add",
        "timestampMs": 1_000_000,
        "source": "pact.recording",
        "agentId": "a_s_researcher",
        "agentName": "researcher",
        "kind": "git.worktree",
        "exitCode": 0,
        "payload": {"branch": branch, "worktree": wt_path},
    }
    rem_env: dict[str, Any] = {
        "idempotencyKey": "pact:ord:wt-rem",
        "timestampMs": 1_020_000,
        "source": "pact.recording",
        "agentId": "a_s_researcher",
        "agentName": "researcher",
        "kind": "git.worktree_remove",
        "exitCode": 0,
        "payload": {"branch": branch, "worktree": wt_path},
    }

    real_add_link = board_store.add_link
    fail_once = {"armed": True}

    def flaky_add_link(*args: Any, **kwargs: Any) -> Any:
        if fail_once["armed"] and kwargs.get("to_type") == "worktree":
            fail_once["armed"] = False
            raise RuntimeError("transient error on worktree add")
        return real_add_link(*args, **kwargs)

    monkeypatch.setattr(board_store, "add_link", flaky_add_link)

    # 1. Fail add(ts=1_000_000) after activity + pending commit.
    with pytest.raises(RuntimeError, match="transient error"):
        board_attribution.ingest_event(dict(add_env))

    # 2. Successful remove(ts=1_020_000) records durable removal high-water mark even with 0 active rows.
    rem_res = board_attribution.ingest_event(dict(rem_env))
    assert rem_res["attributed"] is True
    assert rem_res["deduped"] is False

    # 3. Retry add(ts=1_000_000): branch link is added, but worktree link is superseded by remove(1_020_000)!
    retry_res = board_attribution.ingest_event(dict(add_env))
    assert retry_res["attributed"] is True
    assert retry_res["deduped"] is False
    assert all(lnk.get("toType") != "worktree" for lnk in retry_res["links"])

    # 4. Replay remove(ts=1_020_000): strict no-op, worktree link remains absent!
    rem_replay = board_attribution.ingest_event(dict(rem_env))
    assert rem_replay["deduped"] is True

    con = sqlite3.connect(str(isolated_board_env))
    try:
        active_wt = con.execute(
            "SELECT COUNT(*) FROM board_links WHERE from_id = ? AND to_type = 'worktree' AND to_ref = ? AND state = 'active'",
            (item_id, wt_path),
        ).fetchone()[0]
    finally:
        con.close()
    assert active_wt == 0

    # 5. A genuinely newer add(ts=1_050_000 > 1_020_000) IS allowed to create the worktree link.
    newer_add = board_attribution.ingest_event(
        {
            **add_env,
            "idempotencyKey": "pact:ord:wt-add-newer",
            "timestampMs": 1_050_000,
        }
    )
    assert any(lnk.get("toType") == "worktree" for lnk in newer_add["links"])


def test_chained_cmd_exec_aggregate_reports_deduped(isolated_board_env: Path) -> None:
    item = board_store.create_item(title="Chained cmd dedup test", item_type="ticket", actor="test")
    item_ref = item["ref"]
    branch = f"fix/{item_ref.lower()}-chain-researcher"
    wt_path = f"/tmp/{item_ref.lower()}-chain-wt"

    chained_env: dict[str, Any] = {
        "idempotencyKey": "pact:chain:1",
        "timestampMs": 1_100_000,
        "source": "pact.recording",
        "agentId": "a_s_researcher",
        "agentName": "researcher",
        "kind": "cmd.exec",
        "exitCode": 0,
        "cwd": "/tmp",
        "payload": {
            "command": f"git worktree add -b {branch} {wt_path} && cd {wt_path} && git commit -m 'init'",
            "stdout": f"[{branch} abc9876] init",
        },
    }

    first = board_attribution.ingest_event(dict(chained_env))
    assert first["attributed"] is True
    assert first["deduped"] is False
    assert len(first["links"]) >= 2

    second = board_attribution.ingest_event(dict(chained_env))
    assert second["attributed"] is True
    assert second["deduped"] is True
    assert second["links"] == []


def test_failed_remove_then_newer_add_including_unchanged_prevents_stale_prune(
    isolated_board_env: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    item = board_store.create_item(title="Reverse ordering supersession test", item_type="ticket", actor="test")
    item_id = item["id"]
    item_ref = item["ref"]
    branch = f"fix/{item_ref.lower()}-rev-order-researcher"
    wt_path = f"/tmp/{item_ref.lower()}-rev-wt"

    # Initial add @5 creates the active worktree link.
    add_5 = board_attribution.ingest_event(
        {
            "idempotencyKey": "pact:rev:add-5",
            "timestampMs": 5_000,
            "source": "pact.recording",
            "agentId": "a_s_researcher",
            "agentName": "researcher",
            "kind": "git.worktree",
            "exitCode": 0,
            "payload": {"branch": branch, "worktree": wt_path},
        }
    )
    assert add_5["attributed"] is True

    # Pending remove @10 fails BEFORE pruning (after activity + pending commit).
    real_prune = board_attribution._prune_removed_worktree_links
    fail_once = {"armed": True}

    def flaky_prune(*args: Any, **kwargs: Any) -> int:
        if fail_once["armed"]:
            fail_once["armed"] = False
            raise RuntimeError("transient error before prune")
        return real_prune(*args, **kwargs)

    monkeypatch.setattr(board_attribution, "_prune_removed_worktree_links", flaky_prune)

    rem_10_env: dict[str, Any] = {
        "idempotencyKey": "pact:rev:rem-10",
        "timestampMs": 10_000,
        "source": "pact.recording",
        "agentId": "a_s_researcher",
        "agentName": "researcher",
        "kind": "git.worktree_remove",
        "exitCode": 0,
        "payload": {"branch": branch, "worktree": wt_path},
    }
    with pytest.raises(RuntimeError, match="transient error before prune"):
        board_attribution.ingest_event(dict(rem_10_env))

    # Newer add @20 succeeds — note the link already exists and is UNCHANGED (no link.updated!),
    # yet board_worktree_lifecycle MUST record added_at_ms=20_000 atomically!
    add_20 = board_attribution.ingest_event(
        {
            "idempotencyKey": "pact:rev:add-20",
            "timestampMs": 20_000,
            "source": "pact.recording",
            "agentId": "a_s_researcher",
            "agentName": "researcher",
            "kind": "git.worktree",
            "exitCode": 0,
            "payload": {"branch": branch, "worktree": wt_path},
        }
    )
    assert add_20["attributed"] is True
    assert any(lnk.get("toType") == "worktree" and lnk.get("unchanged") is True for lnk in add_20["links"])

    # Now retry stale remove @10: MUST NOT prune the newer active worktree link!
    rem_10_retry = board_attribution.ingest_event(dict(rem_10_env))
    assert rem_10_retry["attributed"] is True
    assert rem_10_retry.get("prunedWorktrees", 0) == 0

    con = sqlite3.connect(str(isolated_board_env))
    try:
        active_wt = con.execute(
            "SELECT COUNT(*) FROM board_links WHERE from_id = ? AND to_type = 'worktree' AND to_ref = ? AND state = 'active'",
            (item_id, wt_path),
        ).fetchone()[0]
    finally:
        con.close()
    assert active_wt == 1
    assert _count_link_events(isolated_board_env, item_id).get("link.pruned", 0) == 0



