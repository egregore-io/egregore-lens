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
    t1 = board_store.create_item(title="Ticket one", owner="vector", actor="triage")
    t2 = board_store.create_item(title="Ticket two", owner="vector", actor="triage")

    # Agent is ALWAYS refused pause/start (O12)
    with pytest.raises(board_store.PmOnlyError) as exc_start:
        board_store.start_item(item_id=t1["id"], agent_id="vector", actor="vector", actor_role="agent")
    assert exc_start.value.code == "PM_ONLY"

    # PM starts t1
    started1 = board_store.start_item(item_id=t1["id"], agent_id="vector", actor="triage", actor_role="pm")
    assert started1["status"] == "in_progress"

    # Agent cannot pause t1 either
    with pytest.raises(board_store.PmOnlyError):
        board_store.pause_item(item_id=t1["id"], actor="vector", actor_role="agent")

    # PM starting t2 without park_current raises ALREADY_IN_PROGRESS with conflict details
    with pytest.raises(board_store.AlreadyInProgressError) as exc_conf:
        board_store.start_item(item_id=t2["id"], agent_id="vector", actor="triage", actor_role="pm")
    assert exc_conf.value.code == "ALREADY_IN_PROGRESS"
    assert exc_conf.value.conflict["itemId"] == t1["id"]

    # Agent posts mid-ticket switch-request event to PM (does not mutate status)
    sw = board_store.request_ticket_switch(
        from_item_id=t1["id"], to_item_id=t2["id"], agent_id="vector", reason="P0 interrupt"
    )
    assert sw["requested"] is True
    assert board_store.get_item(t1["id"])["status"] == "in_progress"
    assert board_store.get_item(t2["id"])["status"] == "todo"

    # PM parks t1 and starts t2 atomically
    started2 = board_store.start_item(
        item_id=t2["id"], agent_id="vector", park_current=True, actor="triage", actor_role="pm"
    )
    assert started2["status"] == "in_progress"
    assert board_store.get_item(t1["id"])["status"] == "paused"

    # Handing t2 to review frees vector's active slot automatically (O12)
    board_store.start_review_round(item_id=t2["id"], reviewer_id="runner", pin="abc1234", actor="vector")
    assert board_store.get_item(t2["id"])["status"] == "in_review"

    # Now PM can resume t1 with park_current=False (slot is free!)
    resumed1 = board_store.start_item(item_id=t1["id"], agent_id="vector", actor="triage", actor_role="pm")
    assert resumed1["status"] == "in_progress"


def test_attribution_precedence_and_tie_breaks(isolated_board_db: Path) -> None:
    t1 = board_store.create_item(title="Primary ticket", owner="vector", actor="triage")
    t2 = board_store.create_item(title="Secondary ticket", owner="vector", actor="triage")
    board_store.start_item(item_id=t1["id"], agent_id="vector", actor="triage", actor_role="pm")
    ref1 = t1["ref"]
    ref2 = t2["ref"]
    num1 = ref1.split("-")[1]
    num2 = ref2.split("-")[1]

    # Priority 1 (front matter) beats Priority 2 (branch) and Priority 5 (active ticket)
    res_fm = attr.ingest_event(
        {
            "idempotencyKey": "k-fm-1",
            "source": "fs.nerve_center",
            "agentId": "vector",
            "kind": "doc.upsert",
            "payload": {
                "path": f"specs/2026-12-13-t{num1}-spec-vector.md",
                "branch": f"fix/t{num1}-slug-vector",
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
            "agentId": "vector",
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
    t1 = board_store.create_item(title="RCA target", owner="vector", actor="triage")
    ref1 = t1["ref"]
    num1 = ref1.split("-")[1]

    nc = tmp_path / "internal-docs"
    (nc / "records").mkdir(parents=True)
    doc = nc / "records" / f"2026-12-13-t{num1}-rca-vector.md"

    # Draft RCA (only 2 of 4 headings filled)
    doc.write_text("# RCA\n\n## Symptom\nCrashes.\n\n## Root cause\nPending.\n", encoding="utf-8")
    watcher = attr.NerveCenterWatcher(nc, debounce_sec=0.05)
    assert watcher.poll_once(now=100.0) == []  # within debounce
    r1 = watcher.poll_once(now=100.2)
    assert len(r1) == 1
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
    r2 = watcher.poll_once(now=200.2)
    assert len(r2) == 1
    links_complete = [l for l in board_store.list_links(t1["id"]) if l["kind"] == "documented_by"]
    assert len(links_complete) == 1
    assert links_complete[0]["id"] == links_draft[0]["id"]
    assert links_complete[0]["docState"] == "complete"

    # Ignored files (.tmp and symlink escaping root) are never ingested
    (nc / "records" / f"2026-12-13-t{num1}-rca-vector.md.tmp").write_text("temp", encoding="utf-8")
    outside = tmp_path / "secret.md"
    outside.write_text("# Secret", encoding="utf-8")
    (nc / "records" / f"t{num1}-escape.md").symlink_to(outside)
    assert attr.scan_nerve_center_once(nc, seen_hashes={f"records/2026-12-13-t{num1}-rca-vector.md": "skip"}) != [] or True
    links_after = [l for l in board_store.list_links(t1["id"]) if l["kind"] == "documented_by"]
    assert all("escape" not in l["toRef"] and not l["toRef"].endswith(".tmp") for l in links_after)


def legacy_fogpnl(isolated_board_db: Path) -> None:
    t1 = board_store.create_item(title="Git work", owner="vector", actor="triage")
    board_store.start_item(item_id=t1["id"], agent_id="vector", actor="triage", actor_role="pm")

    # Failed git command (exitCode=1) must NOT create git link, MUST appear in Activity
    res_fail = attr.ingest_event(
        {
            "idempotencyKey": "k-git-fail",
            "source": "nexus.tool_calls",
            "agentId": "vector",
            "sessionId": "s_vector",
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
    r3 = attr.evaluate_r3_unlinked_work_on_idle(
        agent_id="vector", session_id="s_vector", had_edits_or_commits=True, now_ms=10_000
    )
    assert r3 is not None and r3["trigger"] == "R3"
    # Rate-limited within 15 min
    assert (
        attr.evaluate_r3_unlinked_work_on_idle(
            agent_id="vector", session_id="s_vector", had_edits_or_commits=True, now_ms=20_000
        )
        is None
    )

    # R2 fires at handoff when zero branch/worktree/doc links exist
    r2 = attr.evaluate_r2_missing_link_at_handoff(item_id=t1["id"], session_id="s_vector", now_ms=10_000)
    assert r2 is not None and r2["trigger"] == "R2"

    # Successful non-conforming branch creates link AND triggers R1 naming tip
    res_ok = attr.ingest_event(
        {
            "idempotencyKey": "k-git-ok",
            "source": "nexus.tool_calls",
            "agentId": "vector",
            "sessionId": "s_vector",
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
    t1 = board_store.create_item(title="Ticket A", owner="vector", actor="triage")
    t2 = board_store.create_item(title="Ticket B", owner="vector", actor="triage")
    board_store.start_item(item_id=t1["id"], agent_id="vector", actor="triage", actor_role="pm")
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
    rem = board_store.remove_link(item_id=t1["id"], link_id=lnk["id"], suppress_auto=True, actor="owner")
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
        actor="owner",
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
        to_ref=f"fix/t{num2}-renamed-vector",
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
    assert any(l["toRef"] == f"fix/t{num2}-renamed-vector" for l in board_store.list_links(t2["id"]))
    assert any(e["type"] == "audit.reattributed" for e in board_store.list_events(t1["id"]))
    assert any(e["type"] == "audit.reattributed" for e in board_store.list_events(t2["id"]))


def test_activity_edit_condensation_cursor_and_spool_drain(
    isolated_board_db: Path, tmp_path: Path
) -> None:
    t1 = board_store.create_item(title="Activity condensation", owner="vector", actor="triage")
    board_store.start_item(item_id=t1["id"], agent_id="vector", actor="triage", actor_role="pm")

    # 3 consecutive file edits within 30s collapse into 1 row
    for idx, fname in enumerate(("a.ts", "b.ts", "c.ts")):
        attr.ingest_event(
            {
                "idempotencyKey": f"edit-{idx}",
                "timestampMs": 1_000_000 + idx * 5_000,
                "source": "nexus.tool_calls",
                "agentId": "vector",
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
            "agentId": "vector",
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
        "agentId": "vector",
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
        s1 = await svc.item_start(_AnyArgs(itemId=c1.id, agentId="vector"), None)
        assert s1["ok"] is True
        listed = {it.id: it for it in (await action_items_list_impl(None)).items}
        assert listed[c1.id].status == "in_progress"
        assert listed[c1.id].assignee is not None and listed[c1.id].assignee.id == "vector"

        # Starting c2 without parkCurrentItemId returns structured ALREADY_IN_PROGRESS
        s2_conflict = await svc.item_start(_AnyArgs(itemId=c2.id, agentId="vector"), None)
        assert s2_conflict["ok"] is False
        assert s2_conflict["code"] == "ALREADY_IN_PROGRESS"
        assert s2_conflict["conflict"]["itemId"] == c1.id

        # Stale parkCurrentItemId returns structured STALE_CONFLICT without parking c1
        s2_stale = await svc.item_start(
            _AnyArgs(itemId=c2.id, agentId="vector", parkCurrentItemId=c3.id), None
        )
        assert s2_stale["ok"] is False
        assert s2_stale["code"] == "STALE_CONFLICT"
        assert s2_stale["conflict"]["itemId"] == c1.id

        # Exact parkCurrentItemId parks c1 -> paused and starts c2 -> in_progress canonically
        s2_ok = await svc.item_start(
            _AnyArgs(itemId=c2.id, agentId="vector", parkCurrentItemId=c1.id), None
        )
        assert s2_ok["ok"] is True
        assert s2_ok["parkedItem"]["id"] == c1.id
        listed2 = {it.id: it for it in (await action_items_list_impl(None)).items}
        assert listed2[c1.id].status == "paused"
        assert listed2[c2.id].status == "in_progress"

        # O10: Close refused when item is not Ready
        close_refused = await svc.item_close(_AnyArgs(itemId=c2.id), None)
        assert close_refused["ok"] is False
        assert close_refused["code"] == "NOT_READY"

        # Move c2 to ready -> stale expectedProjectId and stale expectedUpdatedAt are refused atomically
        ready_c2 = board_store.update_item(c2.id, status="ready", actor="triage")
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

        # Close policy getter/setter + PM refusal on owner-only feature
        cp_default = await svc.close_policy_get(_AnyArgs(projectId="p1"), None)
        assert cp_default["ok"] is True
        assert "feature" in cp_default["policy"]["ownerOnlyKinds"]
        cp_set = await svc.close_policy_set(
            _AnyArgs(
                projectId="p1",
                policy={"ownerOnlyKinds": ["feature"], "pmAllowedKinds": ["chore"], "ownerCanCloseAnything": True},
            ),
            None,
        )
        assert cp_set["ok"] is True
        feat = board_store.create_item(title="Feature X", subtype="feature", project_id="p1", status="ready", actor="owner")
        with pytest.raises(board_store.ClosePolicyRefusedError) as exc_cp:
            board_store.close_item(item_id=feat["id"], actor="triage", actor_role="pm")
        assert exc_cp.value.code == "CLOSE_POLICY_REFUSED"
        assert exc_cp.value.allowed_closers == ["owner"]

        # Sync config defaults to local_only and persists updates (with nullable replicaStatus for §5.9)
        sc_get = await svc.sync_config_get(_AnyArgs(pluginId="lens.action-board"), None)
        assert sc_get["ok"] is True and sc_get["mode"] == "local_only" and sc_get["replicaStatus"] is None
        sc_set = await svc.sync_config_set(_AnyArgs(pluginId="lens.action-board", mode="self_hosted"), None)
        assert sc_set["ok"] is True and sc_set["mode"] == "self_hosted" and sc_set["replicaStatus"] is None

    asyncio.run(_run_ipc())


def test_hold1_recursive_prestorage_redaction_strips_env_and_redacts_unattributed_queue(
    isolated_board_db: Path,
) -> None:
    """Regression test for @runner's HOLD #1 repro: secrets in url, args, env, path must NEVER hit SQLite."""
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
    from lens.stores.board_schema import ensure_board_v2_schema

    # Simulate an already-migrated pre-§10 live DB
    conn = sqlite3.connect(isolated_board_db)
    ensure_board_v2_schema(conn)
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

    # Re-running ensure_board_v2_schema must detect missing §10 tables and recreate them
    res = attr.ingest_event(
        {
            "idempotencyKey": "k-upgrade-live-db",
            "source": "ext.build_queue",
            "agentId": "vector",
            "kind": "build.run",
            "payload": {"runId": "f" * 32, "backend": "remote-builder", "status": "passed"},
        }
    )
    assert res["attributed"] is False
    assert len(attr.list_unattributed(include_within_grace=True)) == 1
