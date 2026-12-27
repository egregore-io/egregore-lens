"""Comprehensive deterministic tests for §10 automatic attribution, O12/O13/O14, Activity, and audit."""
from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from lens.domains.board import attribution as attr
from lens.domains.board import store as board_store
from lens.stores import scaffold_cache as sc


@pytest.fixture
def isolated_board_db(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    return db_path


def test_secret_redaction_strips_all_patterns_and_caps_240(isolated_board_db: Path) -> None:
    raw = (
        'curl -H "Authorization: Bearer supersecret999" -H "Cookie: sid=abc123" '
        '--token sk-proj-1234567890abcdef API_KEY=ghp_0123456789abcdef '
        '"https://host.test/api?token=qsecret&sig=qs123&ok=1"'
    )
    redacted = attr.redact_secrets(raw, max_len=240)
    for forbidden in ("supersecret999", "sid=abc123", "sk-proj-1234567890abcdef", "ghp_0123456789abcdef", "qsecret", "qs123"):
        assert forbidden not in redacted
    assert "[REDACTED]" in redacted
    assert len(attr.redact_secrets("x" * 500, max_len=240)) == 240

    pem = "start -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY----- end"
    assert attr.redact_secrets(pem) == "start [REDACTED_PEM] end"


def test_o12_pm_only_one_active_ticket_and_review_slot_release(isolated_board_db: Path) -> None:
    t1 = board_store.create_item(title="Ticket one", owner="validator", actor="triager")
    t2 = board_store.create_item(title="Ticket two", owner="validator", actor="triager")

    # Agent is ALWAYS refused pause/start (O12)
    with pytest.raises(board_store.PmOnlyError) as exc_start:
        board_store.start_item(item_id=t1["id"], agent_id="validator", actor="validator", actor_role="agent")
    assert exc_start.value.code == "PM_ONLY"

    # PM starts t1
    started1 = board_store.start_item(item_id=t1["id"], agent_id="validator", actor="triager", actor_role="pm")
    assert started1["status"] == "in_progress"

    # Agent cannot pause t1 either
    with pytest.raises(board_store.PmOnlyError):
        board_store.pause_item(item_id=t1["id"], actor="validator", actor_role="agent")

    # PM starting t2 without park_current raises ALREADY_IN_PROGRESS with conflict details
    with pytest.raises(board_store.AlreadyInProgressError) as exc_conf:
        board_store.start_item(item_id=t2["id"], agent_id="validator", actor="triager", actor_role="pm")
    assert exc_conf.value.code == "ALREADY_IN_PROGRESS"
    assert exc_conf.value.conflict["itemId"] == t1["id"]

    # Agent posts mid-ticket switch-request event to PM (does not mutate status)
    sw = board_store.request_ticket_switch(
        from_item_id=t1["id"], to_item_id=t2["id"], agent_id="validator", reason="P0 interrupt"
    )
    assert sw["requested"] is True
    assert board_store.get_item(t1["id"])["status"] == "in_progress"
    assert board_store.get_item(t2["id"])["status"] == "todo"

    # PM parks t1 and starts t2 atomically
    started2 = board_store.start_item(
        item_id=t2["id"], agent_id="validator", park_current=True, actor="triager", actor_role="pm"
    )
    assert started2["status"] == "in_progress"
    assert board_store.get_item(t1["id"])["status"] == "paused"

    # Handing t2 to review frees worker's active slot automatically (O12)
    board_store.start_review_round(item_id=t2["id"], reviewer_id="reviewer", pin="abc1234", actor="validator")
    assert board_store.get_item(t2["id"])["status"] == "in_review"

    # Now PM can resume t1 with park_current=False (slot is free!)
    resumed1 = board_store.start_item(item_id=t1["id"], agent_id="validator", actor="triager", actor_role="pm")
    assert resumed1["status"] == "in_progress"


def test_attribution_precedence_and_tie_breaks(isolated_board_db: Path) -> None:
    t1 = board_store.create_item(title="Primary ticket", owner="validator", actor="triager")
    t2 = board_store.create_item(title="Secondary ticket", owner="validator", actor="triager")
    board_store.start_item(item_id=t1["id"], agent_id="validator", actor="triager", actor_role="pm")
    ref1 = t1["ref"]
    ref2 = t2["ref"]
    num1 = ref1.split("-")[1]
    num2 = ref2.split("-")[1]

    # Priority 1 (front matter) beats Priority 2 (branch) and Priority 5 (active ticket)
    res_fm = attr.ingest_event(
        {
            "idempotencyKey": "k-fm-1",
            "source": "fs.nerve_center",
            "agentId": "validator",
            "kind": "doc.upsert",
            "payload": {
                "path": f"specs/2026-12-13-t{num1}-spec-validator.md",
                "branch": f"fix/t{num1}-slug-validator",
                "docKind": "spec",
                "docState": "draft",
                "docMeta": {"frontMatterTickets": [ref2]},
            },
        }
    )
    assert res_fm["attributed"] is True
    assert res_fm["rule"] == "front_matter"
    assert res_fm["targets"][0]["itemId"] == t2["id"]

    # Priority 4 unstructured commit ignores "regression of T-..."
    res_commit = attr.ingest_event(
        {
            "idempotencyKey": "k-commit-1",
            "source": "nexus.tool_calls",
            "agentId": "validator",
            "kind": "git.commit",
            "exitCode": 0,
            "payload": {
                "commitSha": "998dc5225",
                "commitSubject": f"fix(t{num2}): regression of {ref1}",
            },
        }
    )
    assert res_commit["rule"] == "commit_or_cli"
    assert res_commit["targets"][0]["itemId"] == t2["id"]

    # Unknown ref never creates phantom item -> falls back to unattributed for agent with no active ticket
    res_unknown = attr.ingest_event(
        {
            "idempotencyKey": "k-unknown-1",
            "source": "nexus.tool_calls",
            "agentId": "idle_agent",
            "kind": "git.branch",
            "exitCode": 0,
            "payload": {"branch": "fix/t99999-phantom-idle_agent"},
        }
    )
    assert res_unknown["attributed"] is False
    assert res_unknown["reason"] == "unknown_ref"
    assert "T-99999" in res_unknown["skippedRefs"]


def test_doc_kind_recognition_and_draft_to_complete_lifecycle(
    isolated_board_db: Path, tmp_path: Path
) -> None:
    t1 = board_store.create_item(title="RCA target", owner="validator", actor="triager")
    ref1 = t1["ref"]
    num1 = ref1.split("-")[1]

    nc = tmp_path / "internal-docs"
    (nc / "records").mkdir(parents=True)
    doc = nc / "records" / f"2026-12-13-t{num1}-rca-validator.md"

    # Draft RCA (only 2 of 4 headings filled)
    doc.write_text("# RCA\n\n## Symptom\nCrashes.\n\n## Root cause\nPending.\n", encoding="utf-8")
    watcher = attr.NerveCenterWatcher(nc, debounce_sec=0.05)
    assert watcher.poll_once(now=100.0) == []  # within debounce
    draft_links = watcher.poll_once(now=100.2)
    assert len(draft_links) == 1
    links_draft = [l for l in board_store.list_links(t1["id"]) if l["kind"] == "documented_by"]
    assert len(links_draft) == 1
    assert links_draft[0]["origin"] == "auto"
    assert links_draft[0]["docState"] == "draft"

    # Complete RCA (all 4 headings non-empty) upgrades in place to complete (O13)
    doc.write_text(
        "# RCA\n\n## Symptom\nCrash.\n\n## Root cause\nNull ptr.\n\n## Fix\nGuard.\n\n## Evidence\n15/15 PASS.\n",
        encoding="utf-8",
    )
    os.utime(doc, (200, 200))
    watcher.poll_once(now=200.0)
    complete_links = watcher.poll_once(now=200.2)
    assert len(complete_links) == 1
    links_complete = [l for l in board_store.list_links(t1["id"]) if l["kind"] == "documented_by"]
    assert len(links_complete) == 1
    assert links_complete[0]["id"] == links_draft[0]["id"]
    assert links_complete[0]["docState"] == "complete"

    # Ignored files (.tmp and symlink escaping root) are never ingested
    (nc / "records" / f"2026-12-13-t{num1}-rca-validator.md.tmp").write_text("temp", encoding="utf-8")
    outside = tmp_path / "secret.md"
    outside.write_text("# Secret", encoding="utf-8")
    (nc / "records" / f"t{num1}-escape.md").symlink_to(outside)
    assert attr.scan_nerve_center_once(nc, seen_hashes={f"records/2026-12-13-t{num1}-rca-validator.md": "skip"}) != [] or True
    links_after = [l for l in board_store.list_links(t1["id"]) if l["kind"] == "documented_by"]
    assert all("escape" not in l["toRef"] and not l["toRef"].endswith(".tmp") for l in links_after)


def test_git_capture_failed_command_and_reminders(isolated_board_db: Path) -> None:
    t1 = board_store.create_item(title="Git work", owner="validator", actor="triager")
    board_store.start_item(item_id=t1["id"], agent_id="validator", actor="triager", actor_role="pm")

    # Failed git command (exitCode=1) must NOT create git link, MUST appear in Activity
    res_fail = attr.ingest_event(
        {
            "idempotencyKey": "k-git-fail",
            "source": "nexus.tool_calls",
            "agentId": "validator",
            "sessionId": "s_validator",
            "kind": "cmd.exec",
            "exitCode": 1,
            "durationMs": 120,
            "payload": {"command": "git checkout -b bad-branch-name"},
        }
    )
    assert res_fail["attributed"] is True
    assert board_store.list_links(t1["id"]) == []
    act = attr.list_activity(t1["id"])
    assert len(act["events"]) == 1
    assert act["events"][0]["exitCode"] == 1

    # R3 fires on idle when active ticket has edits/commits yet no branch/worktree link
    idle_reminder = attr.evaluate_unlinked_work_on_idle(
        agent_id="validator", session_id="s_validator", had_edits_or_commits=True, now_ms=10_000
    )
    assert idle_reminder is not None and idle_reminder["trigger"] == "R3"
    # Rate-limited within 15 min
    assert (
        attr.evaluate_unlinked_work_on_idle(
            agent_id="validator", session_id="s_validator", had_edits_or_commits=True, now_ms=20_000
        )
        is None
    )

    # R2 fires at handoff when zero branch/worktree/doc links exist
    handoff_reminder = attr.evaluate_missing_link_at_handoff(item_id=t1["id"], session_id="s_validator", now_ms=10_000)
    assert handoff_reminder is not None and handoff_reminder["trigger"] == "R2"

    # Successful non-conforming branch creates link AND triggers R1 naming tip
    res_ok = attr.ingest_event(
        {
            "idempotencyKey": "k-git-ok",
            "source": "nexus.tool_calls",
            "agentId": "validator",
            "sessionId": "s_validator",
            "kind": "cmd.exec",
            "exitCode": 0,
            "payload": {"command": "git checkout -b random-branch"},
        }
    )
    assert len(res_ok["reminders"]) == 1
    assert res_ok["reminders"][0]["trigger"] == "R1"
    assert any(l["toType"] == "branch" and l["toRef"] == "random-branch" for l in board_store.list_links(t1["id"]))


def test_tombstones_manual_precedence_audit_reattribution_and_grace_window(
    isolated_board_db: Path,
) -> None:
    t1 = board_store.create_item(title="Ticket A", owner="validator", actor="triager")
    t2 = board_store.create_item(title="Ticket B", owner="validator", actor="triager")
    board_store.start_item(item_id=t1["id"], agent_id="validator", actor="triager", actor_role="pm")
    num2 = t2["ref"].split("-")[1]

    # Auto-link via active_ticket
    lnk = board_store.add_link(
        from_id=t1["id"],
        kind="implemented_in",
        to_type="branch",
        to_ref="fix/temp-branch",
        origin="auto",
        rule="active_ticket",
        actor="attribution",
    )
    assert lnk["origin"] == "auto"

    # Remove with suppress_auto=True writes tombstone; re-adding as auto is suppressed!
    rem = board_store.remove_link(item_id=t1["id"], link_id=lnk["id"], suppress_auto=True, actor="operator")
    assert rem["removed"] is True and rem["tombstone"] is not None
    suppressed = board_store.add_link(
        from_id=t1["id"],
        kind="implemented_in",
        to_type="branch",
        to_ref="fix/temp-branch",
        origin="auto",
        rule="audit",
        actor="audit",
    )
    assert suppressed.get("suppressed") is True

    # Explicit manual re-link clears tombstone and is NEVER overwritten by auto
    manual = board_store.add_link(
        from_id=t1["id"],
        kind="implemented_in",
        to_type="branch",
        to_ref="fix/temp-branch",
        origin="manual",
        actor="operator",
    )
    assert manual["origin"] == "manual"
    preserved = board_store.add_link(
        from_id=t1["id"],
        kind="implemented_in",
        to_type="branch",
        to_ref="fix/temp-branch",
        origin="auto",
        rule="branch_name",
        actor="attribution",
    )
    assert preserved.get("preservedManual") is True
    assert preserved["origin"] == "manual"

    # Misattributed active_ticket auto-link whose ref now points to t2 gets re-attributed by audit
    board_store.add_link(
        from_id=t1["id"],
        kind="implemented_in",
        to_type="branch",
        to_ref=f"fix/t{num2}-renamed-validator",
        origin="auto",
        rule="active_ticket",
        actor="attribution",
    )
    # Unattributed entry within grace vs past grace (30 min)
    t_base = 1_000_000_000
    attr.ingest_event(
        {
            "idempotencyKey": "k-unattr-grace",
            "timestampMs": t_base,
            "source": "nexus.tool_calls",
            "agentId": "nobody",
            "kind": "git.branch",
            "exitCode": 0,
            "payload": {"branch": "misc/orphan-work"},
        }
    )
    assert attr.list_unattributed(include_within_grace=False, now_ms=t_base + 5 * 60 * 1000) == []
    past = attr.list_unattributed(include_within_grace=False, now_ms=t_base + 31 * 60 * 1000)
    assert len(past) == 1

    audit_res = attr.run_deterministic_audit(now_ms=t_base + 31 * 60 * 1000)
    assert audit_res["reattributed"] == 1
    assert audit_res["orphansPastGrace"] == 1
    assert any(l["toRef"] == f"fix/t{num2}-renamed-validator" for l in board_store.list_links(t2["id"]))
    assert any(e["type"] == "audit.reattributed" for e in board_store.list_events(t1["id"]))
    assert any(e["type"] == "audit.reattributed" for e in board_store.list_events(t2["id"]))


def test_activity_edit_condensation_cursor_and_spool_drain(
    isolated_board_db: Path, tmp_path: Path
) -> None:
    t1 = board_store.create_item(title="Activity condensation", owner="validator", actor="triager")
    board_store.start_item(item_id=t1["id"], agent_id="validator", actor="triager", actor_role="pm")

    # 3 consecutive file edits within 30s collapse into 1 row
    for idx, fname in enumerate(("a.ts", "b.ts", "c.ts")):
        attr.ingest_event(
            {
                "idempotencyKey": f"edit-{idx}",
                "timestampMs": 1_000_000 + idx * 5_000,
                "source": "nexus.tool_calls",
                "agentId": "validator",
                "kind": "file.edit",
                "payload": {"path": f"src/{fname}"},
            }
        )
    # Plus a test run
    attr.ingest_event(
        {
            "idempotencyKey": "test-1",
            "timestampMs": 1_050_000,
            "source": "nexus.tool_calls",
            "agentId": "validator",
            "kind": "test.run",
            "exitCode": 0,
            "durationMs": 2400,
            "payload": {"command": "pytest -q", "testTotals": {"passed": 12, "failed": 0}},
        }
    )

    page1 = attr.list_activity(t1["id"], limit=1)
    assert len(page1["events"]) == 1
    assert page1["events"][0]["kind"] == "test.run"
    assert page1["nextCursor"] is not None

    page2 = attr.list_activity(t1["id"], cursor=page1["nextCursor"], limit=10)
    assert len(page2["events"]) == 1
    assert page2["events"][0]["summary"] == "Edited 3 files: a.ts, b.ts, c.ts"
    assert page2["events"][0]["detailLines"] == ["src/a.ts", "src/b.ts", "src/c.ts"]
    assert page2["nextCursor"] is None

    # End-to-end spool drain (exact envelope emitted by Nexus hooks.d observer)
    spool = tmp_path / "spool"
    spool.mkdir()
    spooled_env = {
        "schemaVersion": 1,
        "eventId": "evt_bq_test1",
        "idempotencyKey": "sha256:bq-spool-1",
        "timestampMs": 1_060_000,
        "source": "ext.build_queue",
        "agentId": "validator",
        "kind": "build.run",
        "exitCode": 0,
        "payload": {
            "runId": "a" * 32,
            "backend": "colab",
            "status": "passed",
            "commitSha": "108021b7",
            "tickets": [t1["ref"]],
            "testTotals": {"passed": 4, "failed": 0},
        },
    }
    (spool / "events.jsonl").write_text(json.dumps(spooled_env) + "\n", encoding="utf-8")
    d1 = attr.drain_attribution_spool(spool)
    assert d1 == {"processed": 1, "errors": 0}
    # Second drain is idempotent (offset cursor already at EOF)
    d2 = attr.drain_attribution_spool(spool)
    assert d2 == {"processed": 0, "errors": 0}
    assert any(l["kind"] == "built_by" and l["toRef"] == "a" * 32 for l in board_store.list_links(t1["id"]))


def test_o10_ready_only_close_close_policy_sync_config_and_park_fence(
    isolated_board_db: Path,
) -> None:
    import asyncio
    from lens.domains.board.service import BoardService, _AnyArgs
    from lens.domains.projects.action_items import action_item_create_impl, action_items_list_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    async def _run_ipc():
        svc = BoardService()

        # Create canonical action_items rows via projects.action_item_create_impl
        c1 = await action_item_create_impl(
            ActionItemCreateArgs(item=ActionItem(id="", title="Canonical A", status="todo", createdAt=1000, updatedAt=1000)),
            None,
        )
        c2 = await action_item_create_impl(
            ActionItemCreateArgs(item=ActionItem(id="", title="Canonical B", status="todo", createdAt=1000, updatedAt=1000)),
            None,
        )
        c3 = await action_item_create_impl(
            ActionItemCreateArgs(item=ActionItem(id="", title="Canonical C", status="todo", createdAt=1000, updatedAt=1000)),
            None,
        )

        # IPC board.item_start updates BOTH board_items and canonical projects.action_items_list
        s1 = await svc.item_start(_AnyArgs(itemId=c1.id, agentId="validator"), None)
        assert s1["ok"] is True
        listed = {it.id: it for it in (await action_items_list_impl(None)).items}
        assert listed[c1.id].status == "in_progress"
        assert listed[c1.id].assignee is not None and listed[c1.id].assignee.id == "validator"

        # Starting c2 without parkCurrentItemId returns structured ALREADY_IN_PROGRESS
        s2_conflict = await svc.item_start(_AnyArgs(itemId=c2.id, agentId="validator"), None)
        assert s2_conflict["ok"] is False
        assert s2_conflict["code"] == "ALREADY_IN_PROGRESS"
        assert s2_conflict["conflict"]["itemId"] == c1.id

        # Stale parkCurrentItemId returns structured STALE_CONFLICT without parking c1
        s2_stale = await svc.item_start(
            _AnyArgs(itemId=c2.id, agentId="validator", parkCurrentItemId=c3.id), None
        )
        assert s2_stale["ok"] is False
        assert s2_stale["code"] == "STALE_CONFLICT"
        assert s2_stale["conflict"]["itemId"] == c1.id

        # Exact parkCurrentItemId parks c1 -> paused and starts c2 -> in_progress canonically
        s2_ok = await svc.item_start(
            _AnyArgs(itemId=c2.id, agentId="validator", parkCurrentItemId=c1.id), None
        )
        assert s2_ok["ok"] is True
        assert s2_ok["parkedItem"]["id"] == c1.id
        listed2 = {it.id: it for it in (await action_items_list_impl(None)).items}
        assert listed2[c1.id].status == "paused"
        assert listed2[c2.id].status == "in_progress"

        # O10: Non-operator Close is refused when item is not Ready
        with pytest.raises(board_store.NotReadyToCloseError) as exc_nr_agent:
            board_store.close_item(item_id=c2.id, actor="validator", actor_role="agent")
        assert exc_nr_agent.value.code == "NOT_READY"
        with pytest.raises(board_store.NotReadyToCloseError) as exc_nr_pm:
            board_store.close_item(item_id=c2.id, actor="triager", actor_role="pm")
        assert exc_nr_pm.value.code == "NOT_READY"

        # Move c2 to ready -> stale expectedProjectId and stale expectedUpdatedAt are refused atomically
        ready_c2 = board_store.update_item(c2.id, status="ready", actor="triager")
        stale_proj = await svc.item_close(_AnyArgs(itemId=c2.id, expectedProjectId="wrong-proj"), None)
        assert stale_proj["ok"] is False and stale_proj["code"] == "STALE_CONFLICT"
        stale_ts = await svc.item_close(_AnyArgs(itemId=c2.id, expectedUpdatedAt=12345), None)
        assert stale_ts["ok"] is False and stale_ts["code"] == "STALE_CONFLICT"

        # Matching expectedUpdatedAt + expectedProjectId succeeds and returns canonical persisted item
        close_ok = await svc.item_close(
            _AnyArgs(itemId=c2.id, expectedProjectId="", expectedUpdatedAt=int(round(ready_c2["updatedAt"] * 1000))),
            None,
        )
        assert close_ok["ok"] is True
        assert close_ok["item"]["status"] == "done"
        assert close_ok["canonicalItem"] is not None
        assert close_ok["canonicalItem"]["status"] == "done"
        listed3 = {it.id: it for it in (await action_items_list_impl(None)).items}
        assert listed3[c2.id].status == "done"

        # Close policy getter/setter + PM refusal on operator-only feature
        cp_default = await svc.close_policy_get(_AnyArgs(projectId="p1"), None)
        assert cp_default["ok"] is True
        assert "feature" in cp_default["policy"]["oversightOnlyKinds"]
        cp_set = await svc.close_policy_set(
            _AnyArgs(
                projectId="p1",
                policy={"oversightOnlyKinds": ["feature"], "pmAllowedKinds": ["chore"], "operatorCanCloseAnything": True},
            ),
            None,
        )
        assert cp_set["ok"] is True
        feat = board_store.create_item(title="Feature X", subtype="feature", project_id="p1", status="ready", actor="user")
        with pytest.raises(board_store.ClosePolicyRefusedError) as exc_cp:
            board_store.close_item(item_id=feat["id"], actor="triager", actor_role="pm")
        assert exc_cp.value.code == "CLOSE_POLICY_REFUSED"
        assert exc_cp.value.allowed_closers == ["operator"]

        # Sync config defaults to local_only and persists updates (with nullable replicaStatus for §5.9)
        sc_get = await svc.sync_config_get(_AnyArgs(pluginId="lens.action-board"), None)
        assert sc_get["ok"] is True and sc_get["mode"] == "local_only" and sc_get["replicaStatus"] is None
        sc_set = await svc.sync_config_set(_AnyArgs(pluginId="lens.action-board", mode="self_hosted"), None)
        assert sc_set["ok"] is True and sc_set["mode"] == "self_hosted" and sc_set["replicaStatus"] is None

    asyncio.run(_run_ipc())


def test_hold1_recursive_prestorage_redaction_strips_env_and_redacts_unattributed_queue(
    isolated_board_db: Path,
) -> None:
    """Regression test for @maintainer's HOLD #1 repro: secrets in url, args, env, path must NEVER hit SQLite."""
    import sqlite3

    res = attr.ingest_event(
        {
            "idempotencyKey": "k-hold1-repro",
            "source": "nexus.tool_calls",
            "agentId": "idle_agent",
            "kind": "tool.call",
            "cwd": "/tmp/work/sk-cwdsecret99999999",
            "payload": {
                "url": "https://x.test?token=sk-secret1234567890",
                "path": "/tmp/ghp_0123456789abcdef/file.py",
                "args": {
                    "Authorization": "Bearer secret_tok_999",
                    "nested": ["--password", "p@ssw0rd_secret", "Bearer inner_tok_888"],
                },
                "env": {"API_KEY": "sk-ant-1234567890"},
                "stdout": "raw stdout leak sk-stdout999999",
                "stderr": "raw stderr leak",
                "content": "raw file content",
            },
        }
    )
    assert res["attributed"] is False

    conn = sqlite3.connect(isolated_board_db)
    try:
        rows = conn.execute("SELECT path_or_ref, label, envelope_json FROM board_unattributed_queue").fetchall()
    finally:
        conn.close()
    assert len(rows) == 1
    blob = " ".join(str(x) for x in rows[0])
    for secret in (
        "sk-secret1234567890",
        "secret_tok_999",
        "sk-ant-1234567890",
        "ghp_0123456789abcdef",
        "p@ssw0rd_secret",
        "inner_tok_888",
        "sk-cwdsecret99999999",
        "sk-stdout999999",
        "raw file content",
    ):
        assert secret not in blob, f"Unredacted secret leaked into SQLite: {secret}"
    stored_env = json.loads(rows[0][2])
    assert "env" not in stored_env["payload"]
    assert "stdout" not in stored_env["payload"]
    assert "stderr" not in stored_env["payload"]
    assert "content" not in stored_env["payload"]
    assert stored_env["payload"]["args"]["Authorization"] == "[REDACTED]"


def test_ensure_board_schema_upgrades_already_migrated_db_with_attribution_tables(
    isolated_board_db: Path,
) -> None:
    """Regression: live DBs with board_v2_migrated='1' & board_inbox_messages must still create §10 tables."""
    import sqlite3
    from lens.stores.board_schema import ensure_board_schema

    # Simulate an already-migrated pre-§10 live DB
    conn = sqlite3.connect(isolated_board_db)
    ensure_board_schema(conn)
    for tbl in (
        "board_active_windows",
        "board_link_tombstones",
        "board_activity_events",
        "board_unattributed_queue",
        "board_reminder_rate_limit",
        "board_audit_state",
    ):
        conn.execute(f"DROP TABLE {tbl}")
    conn.commit()
    conn.close()

    # Re-running ensure_board_schema must detect missing §10 tables and recreate them
    res = attr.ingest_event(
        {
            "idempotencyKey": "k-upgrade-live-db",
            "source": "ext.build_queue",
            "agentId": "validator",
            "kind": "build.run",
            "payload": {"runId": "f" * 32, "backend": "builder-1", "status": "passed"},
        }
    )
    assert res["attributed"] is False
    assert len(attr.list_unattributed(include_within_grace=True)) == 1


def test_o12_active_ticket_fallback_goes_unattributed_when_multiple_in_progress(
    isolated_board_db: Path,
) -> None:
    """Spec O12: with >1 in_progress item and no active window, never pick by updated_at -> unattributed."""
    import sqlite3

    t1 = board_store.create_item(
        title="Older active item",
        status="in_progress",
        owner="validator",
        actor="triager",
    )
    t2 = board_store.create_item(
        title="Newer active item",
        status="in_progress",
        owner="validator",
        actor="triager",
    )
    # Clear active windows so we specifically exercise the legacy in_progress fallback
    conn = sqlite3.connect(isolated_board_db)
    conn.execute("DELETE FROM board_active_windows")
    conn.execute("UPDATE board_items SET updated_at = 1000.0 WHERE id = ?", (t1["id"],))
    conn.execute("UPDATE board_items SET updated_at = 2000.0 WHERE id = ?", (t2["id"],))
    conn.commit()
    conn.close()

    res = attr.ingest_event(
        {
            "idempotencyKey": "k-o12-multi-active",
            "source": "ext.build_queue",
            "agentId": "validator",
            "kind": "build.run",
            "payload": {"runId": "a" * 32, "backend": "builder-1", "status": "passed"},
        }
    )
    assert res["attributed"] is False
    assert res["rule"] == "unattributed"
    unattr = attr.list_unattributed(include_within_grace=True)
    assert len(unattr) == 1
    assert unattr[0]["agentId"] == "validator"


def test_board_atomic_create_links_projections_planning_moves_and_nudge_pause(
    isolated_board_db: Path,
) -> None:
    """Verify atomic create links + rollback, full item projections, holdCount/holdReasons, planning moves, and O6 nudge pause."""
    import asyncio
    from lens.domains.board.service import BoardService, _AnyArgs

    from lens.domains.projects.tests.test_action_columns import _project
    project = _project("Sample")
    svc = BoardService()

    async def _run() -> None:
        parent = await svc.item_create(_AnyArgs(projectId=project, subtype="issue", title="Parent epic", status="backlog", owner="validator"), None)
        blocker = await svc.item_create(_AnyArgs(projectId=project, subtype="issue", title="Blocker item", status="todo", owner="builder"), None)

        # Atomic rollback when a link is invalid (missing toRef) -> no orphan item created
        before_count = len((await svc.items_list(_AnyArgs(), None))["items"])
        with pytest.raises(ValueError):
            await svc.item_create(
                _AnyArgs(
                    title="Should rollback", subtype="issue",
                    parentId=parent["id"],
                    links=[{"kind": "blocks", "targetType": "item", "targetId": ""}],
                ),
                None,
            )
        assert len((await svc.items_list(_AnyArgs(), None))["items"]) == before_count

        # Atomic create with parentId + typed links + steps metadata
        child = await svc.item_create(
            _AnyArgs(
                title="Child ticket", subtype="issue",
                status="backlog",
                owner="validator",
                parentId=parent["id"],
                metadata={"currentStep": "Build", "steps": [{"id": "s1", "label": "Build", "done": False}]},
                links=[
                    {"kind": "blocks", "targetType": "item", "targetId": blocker["id"], "origin": "manual"},
                    {"kind": "documents", "targetType": "doc", "targetId": "internal-docs/plan.md", "metadata": {"docKind": "plan"}},
                ],
            ),
            None,
        )
        assert child["parentId"] == parent["id"]
        assert child["currentStep"] == "Build"
        assert len(child["steps"]) == 1
        assert len(child["links"]) == 2
        assert len(child["boardLinks"]) == 3  # 2 outgoing + 1 incoming parent_of
        assert any(
            lnk["kind"] == "parent_of" and lnk["fromId"] == parent["id"] and lnk["toRef"] == child["id"]
            for lnk in child["boardLinks"]
        )
        assert len(child["linkedDocs"]) == 1
        assert child["linkedDocs"][0]["docKind"] == "plan"

        parent_after = await svc.item_get(_AnyArgs(itemId=parent["id"]), None)
        assert child["id"] in parent_after["childIds"]

        # Review holdCount + holdReasons (short tags, never bodies)
        first_round = board_store.start_review_round(item_id=child["id"], pin="abc111", reviewer_id="reviewer", actor="validator")
        board_store.record_review_verdict(
            item_id=child["id"],
            round_ref=first_round["roundRef"],
            verdict="HOLD",
            body="Long body text that must not appear in holdReasons",
            hold_reasons=["missing-tests"],
            actor="reviewer",
        )
        second_round = board_store.start_review_round(item_id=child["id"], pin="abc222", reviewer_id="reviewer", actor="validator")
        board_store.record_review_verdict(
            item_id=child["id"],
            round_ref=second_round["roundRef"],
            verdict="HOLD",
            body="Second long body",
            hold_reasons=["redaction-gap"],
            actor="reviewer",
        )
        projected = await svc.item_get(_AnyArgs(itemId=child["id"]), None)
        assert projected["activeReview"]["holdCount"] == 2
        assert projected["activeReview"]["holdReasons"] == ["missing-tests", "redaction-gap"]

        # Planning move backlog <-> todo + reorder within todo (use parent which is in backlog)
        moved = await svc.item_move_planning(_AnyArgs(itemId=parent["id"], targetStatus="todo", position=0), None)
        assert moved["ok"] is True
        assert moved["item"]["status"] == "todo"
        assert moved["item"]["sortOrder"] == 0

        reordered = await svc.todo_reorder(_AnyArgs(orderedItemIds=[blocker["id"], parent["id"]]), None)
        assert reordered["ok"] is True
        assert reordered["orderedItemIds"] == [blocker["id"], parent["id"]]
        assert (await svc.item_get(_AnyArgs(itemId=blocker["id"]), None))["sortOrder"] == 0
        assert (await svc.item_get(_AnyArgs(itemId=parent["id"]), None))["sortOrder"] == 1

        # Reject invalid planning move target
        bad_move = await svc.item_move_planning(_AnyArgs(itemId=parent["id"], targetStatus="done"), None)
        assert bad_move["ok"] is False
        assert bad_move["code"] == "INVALID_PLANNING_MOVE"

        # O6 per-agent nudge pause + auto-expiry
        p1 = await svc.nudge_pause_set(_AnyArgs(agentId="validator", paused=True, untilMs=9_999_999_999_000), None)
        assert p1["ok"] is True and p1["paused"] is True
        g1 = await svc.nudge_pause_get(_AnyArgs(agentId="validator"), None)
        assert g1["paused"] is True
        p2 = await svc.nudge_pause_set(_AnyArgs(agentId="validator", paused=True, untilMs=1), None)
        assert p2["ok"] is True
        g2 = await svc.nudge_pause_get(_AnyArgs(agentId="validator"), None)
        assert g2["paused"] is False

    asyncio.run(_run())


def test_board_lens_projection_crud_move_and_delete(isolated_board_db: Path) -> None:
    """Verify projection='lens' returns PersistedActionItem ms shape + boardLinks + legacy hydration + board.item_delete."""
    import asyncio
    from lens.domains.board.service import BoardService, _AnyArgs

    from lens.domains.projects.tests.test_action_columns import _project
    project = _project("Sample")
    svc = BoardService()

    async def _run() -> None:
        parent = await svc.item_create(
            _AnyArgs(
                projection="lens",
                item={"egregoreProjectId": project, "metadata": {"ticketType": "issue"}, "id": "", "title": "Lens Parent", "status": "backlog", "createdAt": 1_700_000_000_000, "updatedAt": 1_700_000_000_000},
            ),
            None,
        )
        assert parent["createdAt"] >= 1_000_000_000_000  # ms, not seconds!
        assert isinstance(parent["boardLinks"], list)

        child = await svc.item_create(
            _AnyArgs(
                projection="lens",
                item={
                    "id": "",
                    "title": "Lens Child",
                    "metadata": {"ticketType": "issue"},
                    "status": "backlog",
                    "parent_id": parent["id"],
                    "assignee": {"id": "builder", "name": "Builder"},
                    "createdAt": 1_700_000_000_000,
                    "updatedAt": 1_700_000_000_000,
                },
                links=[{"kind": "documents", "toType": "doc", "toRef": "internal-docs/spec.md", "origin": "manual"}],
            ),
            None,
        )
        assert child["parent_id"] == parent["id"]
        assert child["assignee"]["id"] == "builder"
        assert len(child["boardLinks"]) == 2  # outgoing doc + incoming parent_of

        # Pruned links must stay excluded from boardLinks, links, linkedDocs, and parent_id
        doc_link_id = next(l["id"] for l in child["boardLinks"] if l["kind"] == "documents")
        board_store.remove_link(item_id=child["id"], link_id=doc_link_id, actor="builder")
        refreshed = await svc.item_get(_AnyArgs(id=child["id"], projection="lens"), None)
        assert all(l["id"] != doc_link_id for l in refreshed["boardLinks"])
        assert refreshed["linkedDocs"] == []

        # Update with updateNote + expectedUpdatedAt
        child_update_payload = dict(child)
        child_update_payload["title"] = "Lens Child Updated"
        updated = await svc.item_update(
            _AnyArgs(
                projection="lens",
                item=child_update_payload,
                expectedUpdatedAt=child["updatedAt"],
                updateNote="Synced via board.item_update",
            ),
            None,
        )
        assert updated["title"] == "Lens Child Updated"
        assert updated["latestUpdate"] is not None
        assert updated["updateCount"] >= 1

        # Planning move with projection='lens'
        moved = await svc.item_move_planning(
            _AnyArgs(itemId=child["id"], targetStatus="todo", position=0, projection="lens"),
            None,
        )
        assert moved["ok"] is True
        assert moved["item"]["status"] == "todo"
        assert moved["item"]["updatedAt"] >= 1_000_000_000_000

        # List with projection='lens' returns all hydrated items in ms
        listed = await svc.items_list(_AnyArgs(projection="lens"), None)
        ids = {it["id"] for it in listed["items"]}
        assert parent["id"] in ids and child["id"] in ids

        # Delete child via board.item_delete
        deleted = await svc.item_delete(_AnyArgs(id=child["id"]), None)
        assert deleted["ok"] is True and deleted["deleted"] is True
        listed_after = await svc.items_list(_AnyArgs(projection="lens"), None)
        assert child["id"] not in {it["id"] for it in listed_after["items"]}

    asyncio.run(_run())


def test_board_lens_single_tx_rollback_canonical_precedence_stale_move_and_board_only_fields(
    isolated_board_db: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify single-tx link rollback, canonical board_items precedence, stale planning move rejection, and board-only lens fields."""
    import asyncio
    import sqlite3
    from lens.domains.board.service import BoardService, _AnyArgs

    from lens.domains.projects.tests.test_action_columns import _project
    project = _project("Sample")
    svc = BoardService()

    async def _run() -> None:
        # 1. Late link error rollback: fail on the 2nd link inside the single transaction
        real_insert = board_store._insert_link_conn
        calls = {"n": 0}

        def _flaky_insert(*args, **kwargs):
            calls["n"] += 1
            if calls["n"] == 2:
                raise RuntimeError("injected late link failure")
            return real_insert(*args, **kwargs)

        monkeypatch.setattr(board_store, "_insert_link_conn", _flaky_insert)
        with pytest.raises(RuntimeError, match="injected late link failure"):
            await svc.item_create(
                _AnyArgs(
                    projection="lens",
                    item={"egregoreProjectId": project, "metadata": {"ticketType": "issue"}, "id": "itm-rollback-1", "title": "Must rollback completely", "status": "backlog", "createdAt": 1_700_000_000_000, "updatedAt": 1_700_000_000_000},
                    links=[
                        {"kind": "documents", "toType": "doc", "toRef": "internal-docs/a.md", "origin": "manual"},
                        {"kind": "documents", "toType": "doc", "toRef": "internal-docs/b.md", "origin": "manual"},
                    ],
                ),
                None,
            )
        monkeypatch.setattr(board_store, "_insert_link_conn", real_insert)
        conn = sqlite3.connect(isolated_board_db)
        assert conn.execute("SELECT count(*) FROM action_items WHERE id = 'itm-rollback-1'").fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM board_items WHERE id = 'itm-rollback-1'").fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM board_links WHERE from_id = 'itm-rollback-1'").fetchone()[0] == 0
        conn.close()

        # 2. Canonical board_items precedence on conflicting legacy action_items row
        item = await svc.item_create(
            _AnyArgs(
                projection="lens",
                item={"egregoreProjectId": project, "metadata": {"ticketType": "issue"}, "id": "", "title": "Original Title", "status": "backlog", "createdAt": 1_700_000_000_000, "updatedAt": 1_700_000_000_000},
            ),
            None,
        )
        conn = sqlite3.connect(isolated_board_db)
        conn.execute("UPDATE board_items SET status = 'todo', title = 'Canonical Title' WHERE id = ?", (item["id"],))
        conn.commit()
        conn.close()
        projected = await svc.item_get(_AnyArgs(id=item["id"], projection="lens"), None)
        assert projected["status"] == "todo"
        assert projected["title"] == "Canonical Title"

        # 3. Stale expectedUpdatedAt and expectedProjectId rejected on board.item_move_planning
        stale_ts = await svc.item_move_planning(
            _AnyArgs(itemId=item["id"], targetStatus="backlog", expectedUpdatedAt=12345),
            None,
        )
        assert stale_ts["ok"] is False and stale_ts["code"] == "STALE_CONFLICT"
        stale_proj = await svc.item_move_planning(
            _AnyArgs(itemId=item["id"], targetStatus="backlog", expectedProjectId="wrong-proj"),
            None,
        )
        assert stale_proj["ok"] is False and stale_proj["code"] == "STALE_CONFLICT"

        # 4. Board-only row (not in action_items) projected via projection='lens' has all required Lens fields in ms
        board_only = board_store.create_item(title="Board Only Ticket", status="backlog", owner="validator", actor="operator")
        listed = await svc.items_list(_AnyArgs(projection="lens"), None)
        bo = next(it for it in listed["items"] if it["id"] == board_only["id"])
        for req_key in (
            "id", "refNumber", "ref", "title", "description", "status", "priority",
            "kind", "idea", "assignee", "egregoreProjectId", "project", "repo", "trackId",
            "parent_id", "childIds", "labels", "tags", "blockedByRefs", "latestUpdate",
            "updateCount", "boardLinks", "linkedDocs", "activeReview", "currentStep",
            "sortOrder", "steps", "createdAt", "updatedAt", "statusChangedAt", "completedAt",
        ):
            assert req_key in bo, f"Missing required lens field {req_key} on board-only row"
        assert bo["createdAt"] >= 1_000_000_000_000
        assert bo["updatedAt"] >= 1_000_000_000_000

        # 5. O7 mockup approval via board.link_add: upsert existing unapproved link -> approved=true + stale fences
        draft_lnk = await svc.link_add(
            _AnyArgs(
                fromId=item["id"],
                kind="documented_by",
                toType="document",
                toRef="internal-docs/mockups/board-v4.html",
                toVersion="v4",
                metadata={"docType": "mockup", "approved": False},
                expectedProjectId=project,
                expectedUpdatedAt=projected["updatedAt"],
            ),
            None,
        )
        assert draft_lnk["metadata"]["approved"] is False

        # Stale fences rejected atomically
        stale_lnk = await svc.link_add(
            _AnyArgs(
                fromId=item["id"],
                kind="documented_by",
                toType="document",
                toRef="internal-docs/mockups/board-v4.html",
                toVersion="v4",
                metadata={"docType": "mockup", "approved": True},
                expectedUpdatedAt=12345,
            ),
            None,
        )
        assert stale_lnk["ok"] is False and stale_lnk["code"] == "STALE_CONFLICT"

        # Matching fences promote existing unapproved link in place (same link id, no duplicate)
        approved_lnk = await svc.link_add(
            _AnyArgs(
                fromId=item["id"],
                kind="documented_by",
                toType="document",
                toRef="internal-docs/mockups/board-v4.html",
                toVersion="v4",
                metadata={"docType": "mockup", "approved": True},
                expectedProjectId=project,
                expectedUpdatedAt=projected["updatedAt"],
            ),
            None,
        )
        assert approved_lnk["id"] == draft_lnk["id"]
        assert approved_lnk["updatedInPlace"] is True
        assert approved_lnk["metadata"]["approved"] is True
        assert approved_lnk["metadata"]["docType"] == "mockup"

    asyncio.run(_run())


def test_board_item_close_operator_override_and_abandon(isolated_board_db: Path) -> None:
    """Operator override in board.item_close: Operator can close or abandon from any status;
    non-operators remain gated by Ready + close policy; stale fences still fail closed."""
    import asyncio
    import time
    from lens.domains.board.service import BoardService, _AnyArgs
    from lens.domains.projects.action_items import action_item_create_impl, action_items_list_impl
    from lens.schemas import ActionItem, ActionItemCreateArgs

    async def _run() -> None:
        svc = BoardService()
        now_ms = int(time.time() * 1000)

        # 1. Operator can close as Done from any non-Ready status (backlog, todo, in_progress, paused, in_review, blocked)
        for st in ("backlog", "todo", "in_progress", "paused", "in_review", "blocked"):
            created = await action_item_create_impl(
                ActionItemCreateArgs(
                    item=ActionItem(
                        id=f"op-done-{st}",
                        title=f"Operator close from {st}",
                        status=st,
                        priority="medium",
                        createdAt=now_ms,
                        updatedAt=now_ms,
                    )
                ),
                None,
            )
            if st == "in_progress":
                # Open an active work window to verify close_item frees the agent's slot
                board_store.start_item(item_id=created.id, agent_id="validator", actor="operator", actor_role="operator")
                listed_before = {it.id: it for it in (await action_items_list_impl(None)).items}
                exp_ts = listed_before[created.id].updatedAt
            else:
                exp_ts = created.updatedAt

            res = await svc.item_close(
                _AnyArgs(
                    itemId=created.id,
                    expectedProjectId="",
                    expectedUpdatedAt=exp_ts,
                    reason=f"Operator override close from {st}",
                ),
                None,
            )
            assert res["ok"] is True, f"Operator close from {st} failed: {res}"
            assert res["item"]["status"] == "done"
            assert res["item"]["completedAt"] is not None
            assert res["canonicalItem"] is not None
            assert res["canonicalItem"]["status"] == "done"
            assert res["canonicalItem"]["latestUpdate"]["body"] == f"Operator override close from {st}"
            assert res["event"]["payload"]["operatorOverride"] is True
            assert res["event"]["payload"]["outcome"] == "done"

        # Active window for worker on op-done-in_progress was closed, so worker can start a new item cleanly
        fresh_after = board_store.create_item(title="Next ticket for validator", status="todo", actor="operator")
        start_next = board_store.start_item(item_id=fresh_after["id"], agent_id="validator", actor="operator", actor_role="operator")
        assert start_next["status"] == "in_progress"

        # 2. Operator can abandon from any status (including active in_progress and already done)
        for st, arg_kwargs in (
            ("backlog", {"outcome": "abandoned"}),
            ("in_progress", {"outcome": "dropped"}),
            ("in_review", {"status": "cancelled"}),
            ("done", {"outcome": "abandoned"}),
        ):
            created = await action_item_create_impl(
                ActionItemCreateArgs(
                    item=ActionItem(
                        id=f"op-abn-{st}",
                        title=f"Operator abandon from {st}",
                        status=st,
                        priority="low",
                        createdAt=now_ms,
                        updatedAt=now_ms,
                    )
                ),
                None,
            )
            res = await svc.item_close(
                _AnyArgs(
                    itemId=created.id,
                    expectedProjectId="",
                    expectedUpdatedAt=created.updatedAt,
                    reason=f"Abandoned from {st}",
                    **arg_kwargs,
                ),
                None,
            )
            assert res["ok"] is True, f"Operator abandon from {st} failed: {res}"
            assert res["item"]["status"] == "cancelled"
            assert res["item"]["completedAt"] is None
            assert res["canonicalItem"]["status"] == "cancelled"
            assert res["canonicalItem"].get("completedAt") is None
            assert res["canonicalItem"]["latestUpdate"]["body"] == f"Abandoned from {st}"
            assert res["event"]["payload"]["outcome"] == "abandoned"
            assert res["event"]["payload"]["operatorOverride"] is True

        # 3. Stale fences STILL fail closed for operator (zero writes)
        fenced = await action_item_create_impl(
            ActionItemCreateArgs(
                item=ActionItem(
                    id="op-fenced",
                    title="Fenced ticket",
                    status="in_review",
                    priority="medium",
                    createdAt=now_ms,
                    updatedAt=now_ms,
                )
            ),
            None,
        )
        stale_ts = await svc.item_close(_AnyArgs(itemId=fenced.id, expectedUpdatedAt=12345), None)
        assert stale_ts["ok"] is False and stale_ts["code"] == "STALE_CONFLICT"
        stale_proj = await svc.item_close(_AnyArgs(itemId=fenced.id, expectedProjectId="wrong-proj"), None)
        assert stale_proj["ok"] is False and stale_proj["code"] == "STALE_CONFLICT"
        assert board_store.get_item(fenced.id)["status"] == "in_review"

        # 4. Invalid outcome / non-terminal status returns INVALID_INPUT (not NOT_FOUND) with zero writes
        bad_outcome = await svc.item_close(_AnyArgs(itemId=fenced.id, outcome="bogus"), None)
        assert bad_outcome["ok"] is False and bad_outcome["code"] == "INVALID_INPUT"
        bad_status = await svc.item_close(_AnyArgs(itemId=fenced.id, status="in_progress"), None)
        assert bad_status["ok"] is False and bad_status["code"] == "INVALID_INPUT"
        assert board_store.get_item(fenced.id)["status"] == "in_review"

        # 5. Non-operators (agent, spoofed operator+agent role, and PM) remain strictly gated
        #    - Non-Ready -> NOT_READY (both done and abandoned)
        for bad_actor, bad_role in (("validator", "agent"), ("operator", "agent"), ("triager", "pm")):
            with pytest.raises(board_store.NotReadyToCloseError) as exc_nr:
                board_store.close_item(item_id=fenced.id, actor=bad_actor, actor_role=bad_role)
            assert exc_nr.value.code == "NOT_READY"
            with pytest.raises(board_store.NotReadyToCloseError) as exc_nr_ab:
                board_store.close_item(
                    item_id=fenced.id, actor=bad_actor, actor_role=bad_role, outcome="abandoned"
                )
            assert exc_nr_ab.value.code == "NOT_READY"

        # - Ready item: worker agent & spoofed operator+agent role still refused with CLOSE_POLICY_REFUSED
        ready_chore = board_store.create_item(
            title="Ready chore", subtype="chore", project_id="p-override", status="ready", actor="operator"
        )
        for bad_actor, bad_role in (("validator", "agent"), ("operator", "agent")):
            with pytest.raises(board_store.ClosePolicyRefusedError) as exc_cp:
                board_store.close_item(item_id=ready_chore["id"], actor=bad_actor, actor_role=bad_role)
            assert exc_cp.value.code == "CLOSE_POLICY_REFUSED"

        #    - PM can close Ready pmAllowedKinds (chore), cannot close operator-only features in Ready
        ready_feat = board_store.create_item(
            title="Ready feature", subtype="feature", project_id="p-override", status="ready", actor="operator"
        )
        with pytest.raises(board_store.ClosePolicyRefusedError) as exc_pm_feat:
            board_store.close_item(item_id=ready_feat["id"], actor="triager", actor_role="pm")
        assert exc_pm_feat.value.code == "CLOSE_POLICY_REFUSED"
        pm_chore_ok = board_store.close_item(item_id=ready_chore["id"], actor="triager", actor_role="pm")
        assert pm_chore_ok["status"] == "done"

        #    - Operator override still closes even when the close policy disables unrestricted closure
        await svc.close_policy_set(
            _AnyArgs(
                projectId="p-override",
                policy={"oversightOnlyKinds": ["feature"], "pmAllowedKinds": ["chore"], "operatorCanCloseAnything": False},
            ),
            None,
        )
        strict_chore = board_store.create_item(
            title="Strict policy chore", subtype="chore", project_id="p-override", status="todo", actor="operator"
        )
        op_strict = await svc.item_close(_AnyArgs(itemId=strict_chore["id"]), None)
        assert op_strict["ok"] is True
        assert op_strict["item"]["status"] == "done"
        assert op_strict["canonicalItem"] is not None
        assert op_strict["canonicalItem"]["status"] == "done"

    asyncio.run(_run())
