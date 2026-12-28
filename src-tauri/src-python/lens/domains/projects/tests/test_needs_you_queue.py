"""Needs-you backend tests: cross-project oldest-first list, dedupe, supersede,
rate limits, auto-clear (decision/conversation/action), notification hooks, MCP Hub tools,
Unix socket ingress, and pure-stdlib CLI (`lens-cmd attention ...`)."""
from __future__ import annotations

import time
import asyncio
import json
import os
import sqlite3
from pathlib import Path
from typing import Any

import pytest

from lens.bus import LaneBus
from lens.bus.registry import CORE_PLUGIN_ID
from lens.domains.projects.action_decisions import (
    action_decision_answer_impl,
    action_decision_create_impl,
    action_decision_reopen_impl,
    action_decision_withdraw_impl,
)
from lens.domains.projects.crud import create_project_impl
from lens.domains.projects.needs_you import (
    MAX_NEW_PER_WINDOW,
    MAX_OPEN_PER_AGENT,
    NEEDS_YOU_LANE,
    RATE_WINDOW_SEC,
    NeedsYouRateLimitError,
    needs_you_note_message_impl,
    needs_you_note_message_sync,
    needs_you_list_sync,
    needs_you_request_sync,
    needs_you_resolve_sync,
    register_needs_you_notifier,
)
from lens.schemas import (
    ActionDecisionAnswerArgs,
    ActionDecisionCreateArgs,
    ActionDecisionOptionInput,
    ActionDecisionReopenArgs,
    ActionDecisionWithdrawArgs,
    CreateProjectArgs,
    NeedsYouNoteMessageArgs,
    NeedsYouListArgs,
    NeedsYouRequestArgs,
    NeedsYouResolveArgs,
)


class _FakeHandle:
    def __init__(self) -> None:
        self.events: list[tuple[str, Any]] = []

    def emit(self, name: str, payload: Any) -> None:
        self.events.append((name, payload))


class _FakeClock:
    def __init__(self, start: float = 1_700_000_000.0) -> None:
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> float:
        self.t += seconds
        return self.t


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    os.chmod(tmp_path, 0o700)
    db_path = tmp_path / "cache" / "ui-cache.sqlite3"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    import lens.appspace as appspace_mod
    import lens.domains.comments.authority as authority_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(authority_mod, "_data_home", lambda: str(tmp_path))
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None, raising=False)

    import lens.bus as bus_mod

    bus = LaneBus(tmp_path, deliver="sync")
    monkeypatch.setattr(bus_mod, "default_bus", lambda: bus)
    bus_events: list[tuple[str, dict[str, Any]]] = []
    sub = bus.subscribe(CORE_PLUGIN_ID, NEEDS_YOU_LANE, lambda ev: bus_events.append((ev.type, dict(ev.payload))))

    handle = _FakeHandle()
    try:
        yield {
            "home": tmp_path,
            "db_path": db_path,
            "bus": bus,
            "bus_events": bus_events,
            "handle": handle,
        }
    finally:
        if hasattr(sub, "close"):
            sub.close()
        bus.close()


def _make_project(name: str, handle: Any) -> Any:
    return _run(create_project_impl(CreateProjectArgs(name=name), handle))


def test_cross_project_oldest_first_list_merges_decisions_conversations_and_actions(env: dict[str, Any]) -> None:
    handle = env["handle"]
    p1 = _make_project("Alpha", handle)
    p2 = _make_project("Beta", handle)

    clock = _FakeClock(1_000.0)
    # 1. Oldest: machine-wide pending install action (t=1000)
    act = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="action",
            reason="Install pact-memory-mcp 27dff355",
            command="bash ~/Builds/install-pact-memory-mcp-27dff355.sh",
            cwd="/home/user/Builds",
            dedupe_key="pending_install:pact-memory-mcp",
            version_key="27dff355",
            project_id=None,
            agent_id="job:pending-installs",
            metadata={"component": "pact-memory-mcp"},
        ),
        app_handle=handle,
        now_fn=clock,
    )
    assert act.created is True
    assert act.notified is True
    assert act.item.action is not None
    assert act.item.action.action_kind == "command"
    assert act.item.project_id is None

    # 2. Conversation ask on project Alpha (t=1010)
    clock.advance(10.0)
    conv = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="conversation",
            reason="Triager asked whether to cut RC 8.3.38 now",
            link="nexus://dm/triager/m_abc123",
            project_id=p1.id,
            agent_id="a_triager",
            agent_name="triager",
            session_id="s_triager_1",
            message_id="m_abc123",
        ),
        app_handle=handle,
        now_fn=clock,
    )
    assert conv.created is True
    assert conv.item.conversation is not None
    assert conv.item.conversation.message_id == "m_abc123"
    assert conv.item.project_name == "Alpha"

    # 3. Real action_decision on project Beta (created with wall time > 1010)
    dec = _run(
        action_decision_create_impl(
            ActionDecisionCreateArgs(
                project_id=p2.id,
                title="Ship Nexus 8.3.38 tonight?",
                options=[
                    ActionDecisionOptionInput(label="Ship tonight"),
                    ActionDecisionOptionInput(label="Hold until tomorrow"),
                ],
                recommended_key="a",
                recommendation="Tests are green",
            ),
            handle,
        )
    )

    # Calling request_attention(type="decision", link=dec.ref) MUST NOT double-count!
    dedup_dec = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="decision",
            reason="Please answer D-1",
            link=dec.ref,
            project_id=p2.id,
            agent_id="a_triager",
        ),
        app_handle=handle,
        now_fn=clock,
    )
    assert dedup_dec.created is False
    assert dedup_dec.deduplicated is True
    assert dedup_dec.notified is False
    assert dedup_dec.item.id == f"decision:{dec.id}"

    # Verify one unified cross-project oldest-first list
    listed = needs_you_list_sync(NeedsYouListArgs())
    assert [item.type for item in listed.items] == ["action", "conversation", "decision"]
    assert [item.id for item in listed.items] == [act.item.id, conv.item.id, f"decision:{dec.id}"]
    assert listed.counts.total == 3
    assert listed.counts.action == 1
    assert listed.counts.conversation == 1
    assert listed.counts.decision == 1
    assert listed.items[2].decision is not None
    assert listed.items[2].decision.ref == dec.ref
    assert listed.items[2].project_name == "Beta"

    # Type filter keeps true open counts intact
    only_actions = needs_you_list_sync(NeedsYouListArgs(types=["action"]))
    assert [i.id for i in only_actions.items] == [act.item.id]
    assert only_actions.counts.total == 3

    # Project filter scopes to Alpha
    alpha_only = needs_you_list_sync(NeedsYouListArgs(project_id=p1.id))
    assert [i.id for i in alpha_only.items] == [conv.item.id]
    assert alpha_only.counts.total == 1


def test_dedupe_idempotent_refresh_and_version_supersede_renotify(env: dict[str, Any]) -> None:
    handle = env["handle"]
    clock = _FakeClock(5_000.0)
    notifications: list[dict[str, Any]] = []
    unsub = register_needs_you_notifier(notifications.append)
    try:
        # First raise -> created + notified
        initial_request = needs_you_request_sync(
            NeedsYouRequestArgs(
                type="action",
                reason="Install Nexus 0.2.5",
                command="bash ~/Builds/install-nexus-0.2.5.sh",
                dedupe_key="pending_install:nexus",
                version_key="0.2.5",
                agent_id="job:pending-installs",
            ),
            app_handle=handle,
            now_fn=clock,
        )
        assert initial_request.created is True
        assert initial_request.notified is True
        assert len(notifications) == 1
        orig_created_at = initial_request.item.created_at

        # Repeat 10 times with identical version & command -> NO duplicate, NO re-notify, NO new-item rate limit burn!
        for _ in range(10):
            clock.advance(5.0)
            r_dup = needs_you_request_sync(
                NeedsYouRequestArgs(
                    type="action",
                    reason="Install Nexus 0.2.5",
                    command="bash ~/Builds/install-nexus-0.2.5.sh",
                    dedupe_key="pending_install:nexus",
                    version_key="0.2.5",
                    agent_id="job:pending-installs",
                ),
                app_handle=handle,
                now_fn=clock,
            )
            assert r_dup.item.id == initial_request.item.id
            assert r_dup.created is False
            assert r_dup.updated is False
            assert r_dup.deduplicated is True
            assert r_dup.superseded is False
            assert r_dup.notified is False
            assert r_dup.item.created_at == orig_created_at
        assert len(notifications) == 1
        assert r_dup.item.request_count == 11

        # New release supersedes -> updates in place, preserves created_at, RE-NOTIFIES!
        clock.advance(10.0)
        r_sup = needs_you_request_sync(
            NeedsYouRequestArgs(
                type="action",
                reason="Install Nexus 0.2.6",
                command="bash ~/Builds/install-nexus-0.2.6.sh",
                dedupe_key="pending_install:nexus",
                version_key="0.2.6",
                agent_id="job:pending-installs",
            ),
            app_handle=handle,
            now_fn=clock,
        )
        assert r_sup.item.id == initial_request.item.id
        assert r_sup.created is False
        assert r_sup.updated is True
        assert r_sup.deduplicated is True
        assert r_sup.superseded is True
        assert r_sup.notified is True
        assert r_sup.item.version_key == "0.2.6"
        assert r_sup.item.created_at == orig_created_at
        assert r_sup.item.revision == 2
        assert len(notifications) == 2
        assert notifications[1]["superseded"] is True
        assert notifications[1]["versionKey"] == "0.2.6"
    finally:
        unsub()


def test_rate_limits_window_and_max_open_per_agent(env: dict[str, Any]) -> None:
    handle = env["handle"]
    clock = _FakeClock(10_000.0)

    # Create MAX_NEW_PER_WINDOW items -> all succeed
    for i in range(MAX_NEW_PER_WINDOW):
        res = needs_you_request_sync(
            NeedsYouRequestArgs(
                type="action",
                reason=f"Action {i}",
                dedupe_key=f"act:{i}",
                agent_id="noisy-agent",
            ),
            app_handle=handle,
            now_fn=clock,
        )
        assert res.created is True

    # Next new item inside window -> rate limited
    with pytest.raises(NeedsYouRateLimitError) as exc_info:
        needs_you_request_sync(
            NeedsYouRequestArgs(
                type="action",
                reason="One too many",
                dedupe_key="act:overflow",
                agent_id="noisy-agent",
            ),
            app_handle=handle,
            now_fn=clock,
        )
    assert exc_info.value.code == "rate_limited"
    assert exc_info.value.retry_after_sec > 0

    # A different agent is unaffected
    other = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="action",
            reason="Other agent ok",
            dedupe_key="other:1",
            agent_id="quiet-agent",
        ),
        app_handle=handle,
        now_fn=clock,
    )
    assert other.created is True

    # Advance past rate window; fill up to MAX_OPEN_PER_AGENT
    clock.advance(RATE_WINDOW_SEC + 5.0)
    for i in range(MAX_NEW_PER_WINDOW, MAX_OPEN_PER_AGENT):
        res = needs_you_request_sync(
            NeedsYouRequestArgs(
                type="action",
                reason=f"Action {i}",
                dedupe_key=f"act:{i}",
                agent_id="noisy-agent",
            ),
            app_handle=handle,
            now_fn=clock,
        )
        assert res.created is True

    # One more open item hits max_open_reached
    with pytest.raises(NeedsYouRateLimitError) as cap_exc:
        needs_you_request_sync(
            NeedsYouRequestArgs(
                type="action",
                reason="Over open cap",
                dedupe_key="act:over-cap",
                agent_id="noisy-agent",
            ),
            app_handle=handle,
            now_fn=clock,
        )
    assert cap_exc.value.code == "max_open_reached"

    # Resolving one opens a slot
    cleared = needs_you_resolve_sync(
        NeedsYouResolveArgs(dedupe_key="act:0", resolved_by="user"),
        app_handle=handle,
        now_fn=clock,
    )
    assert cleared.cleared is True
    ok_again = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="action",
            reason="Now fits",
            dedupe_key="act:fits",
            agent_id="noisy-agent",
        ),
        app_handle=handle,
        now_fn=clock,
    )
    assert ok_again.created is True


def test_auto_clear_decision_conversation_and_action_plus_notifier_isolation(env: dict[str, Any]) -> None:
    handle = env["handle"]
    bus_events = env["bus_events"]
    p1 = _make_project("Gamma", handle)
    clock = _FakeClock(20_000.0)

    # Register one broken notifier and one good notifier -> broken one must NEVER fail writes
    seen_good: list[dict[str, Any]] = []

    def _broken(_payload: dict[str, Any]) -> None:
        raise RuntimeError("desktop notifier exploded")

    unsub_bad = register_needs_you_notifier(_broken)
    unsub_good = register_needs_you_notifier(seen_good.append)
    try:
        # 1. Decision auto-clears on answer, re-enters on reopen, clears on withdraw
        dec = _run(
            action_decision_create_impl(
                ActionDecisionCreateArgs(
                    project_id=p1.id,
                    title="Approve rollout?",
                    options=[ActionDecisionOptionInput(label="Yes"), ActionDecisionOptionInput(label="No")],
                    recommended_key="a",
                ),
                handle,
            )
        )
        assert needs_you_list_sync(NeedsYouListArgs()).counts.decision == 1
        assert any(ev["id"] == f"decision:{dec.id}" for ev in seen_good)

        ans = _run(
            action_decision_answer_impl(
                ActionDecisionAnswerArgs(id=dec.id, expected_revision=dec.revision, via="approve"),
                handle,
            )
        )
        assert ans.status == "ok"
        assert needs_you_list_sync(NeedsYouListArgs()).counts.decision == 0
        assert any(t == "needs_you.resolved" and p["id"] == f"decision:{dec.id}" for t, p in bus_events)

        # Requesting attention on an already-decided decision refuses cleanly
        with pytest.raises(ValueError, match="already decided"):
            needs_you_request_sync(
                NeedsYouRequestArgs(type="decision", reason="Re-ping", link=dec.ref, agent_id="a_validator"),
                app_handle=handle,
                now_fn=clock,
            )

        reopened = _run(
            action_decision_reopen_impl(
                ActionDecisionReopenArgs(id=dec.id, expected_revision=ans.decision.revision),
                handle,
            )
        )
        assert needs_you_list_sync(NeedsYouListArgs()).counts.decision == 1
        _run(
            action_decision_withdraw_impl(
                ActionDecisionWithdrawArgs(id=dec.id, expected_revision=reopened.decision.revision),
                handle,
            )
        )
        assert needs_you_list_sync(NeedsYouListArgs()).counts.decision == 0

        # 2. A message to the agent closes no question; its time stays on the questions asked before it
        c1 = needs_you_request_sync(
            NeedsYouRequestArgs(
                type="conversation",
                reason="Question 1",
                agent_id="a_validator",
                agent_name="validator",
                session_id="s_validator_1",
                message_id="m_1",
            ),
            app_handle=handle,
            now_fn=clock,
        )
        a1 = needs_you_request_sync(
            NeedsYouRequestArgs(
                type="action",
                reason="Run migration script",
                command="python3 migrate.py",
                agent_id="a_validator",
                agent_name="validator",
            ),
            app_handle=handle,
            now_fn=clock,
        )
        reply_ts_ms = int(clock.advance(10.0) * 1000)
        clock.advance(10.0)
        c2_newer = needs_you_request_sync(
            NeedsYouRequestArgs(
                type="conversation",
                reason="Follow-up after reply",
                dedupe_key="conv:validator:followup",
                agent_id="a_validator",
                agent_name="validator",
                session_id="s_validator_1",
                message_id="m_2",
            ),
            app_handle=handle,
            now_fn=clock,
        )

        noted = needs_you_note_message_sync(
            NeedsYouNoteMessageArgs(agent_name="validator", sent_at_ms=reply_ts_ms, message="On it"),
            app_handle=handle,
            now_fn=clock,
        )
        assert noted.closed_ids == []
        assert [i.id for i in noted.asked_again] == [c1.item.id]
        wrote = {i.id: i.metadata.get("personWroteAt") for i in needs_you_list_sync(NeedsYouListArgs()).items}
        assert wrote == {c1.item.id: reply_ts_ms, a1.item.id: None, c2_newer.item.id: None}
        needs_you_resolve_sync(NeedsYouResolveArgs(id=c1.item.id), app_handle=handle, now_fn=clock)
        remaining_ids = {i.id for i in needs_you_list_sync(NeedsYouListArgs()).items}
        assert remaining_ids == {a1.item.id, c2_newer.item.id}

        # 3. Action resolve is idempotent (second call returns cleared=False)
        res1 = needs_you_resolve_sync(
            NeedsYouResolveArgs(id=a1.item.id, resolution_reason="done"),
            app_handle=handle,
            now_fn=clock,
        )
        assert res1.cleared is True
        assert res1.item is not None and res1.item.status == "resolved"
        res2 = needs_you_resolve_sync(
            NeedsYouResolveArgs(id=a1.item.id, resolution_reason="done"),
            app_handle=handle,
            now_fn=clock,
        )
        assert res2.cleared is False
        res3 = needs_you_resolve_sync(
            NeedsYouResolveArgs(dedupe_key="pending_install:nonexistent"),
            app_handle=handle,
            now_fn=clock,
        )
        assert res3.cleared is False
        assert res3.item is None

        # Core lane and registered notifier hook both fired for new/reopened items
        assert any(t == "needs_you.created" for t, _ in bus_events)
        assert len(seen_good) == 5
    finally:
        unsub_bad()
        unsub_good()


@pytest.mark.asyncio
async def test_mcp_hub_plugin_tools_request_and_resolve_attention(env: dict[str, Any]) -> None:
    from lens.plugin.loader import load_bundled_plugins
    from lens.plugin.tool_permissions import PluginToolCaller, PluginToolPermissionStore
    from lens.plugin.tools import PluginToolError, PluginToolRegistry, ToolPermissionDeniedError

    registry = PluginToolRegistry(PluginToolPermissionStore(env["home"] / "tool-perms.sqlite3"))
    load_bundled_plugins(tool_registry=registry)
    handle = env["handle"]
    local = PluginToolCaller(agent_id="a_engineer", name="engineer", session_id="s_k1", origin="local")
    remote = PluginToolCaller(agent_id="a_remote", name="remote", origin="remote")

    # Remote caller refused
    with pytest.raises(ToolPermissionDeniedError):
        await registry.call_tool(
            "action_board__request_attention",
            {"type": "action", "reason": "No remote"},
            remote,
            app_handle=handle,
        )

    # Local caller raises action via MCP tool
    res = await registry.call_tool(
        "action_board__request_attention",
        {
            "type": "action",
            "reason": "Install Lens build",
            "command": "bash ~/Builds/install-lens.sh",
            "dedupeKey": "pending_install:lens",
            "versionKey": "fccf1b5b0",
            "metadata": {"component": "lens"},
        },
        local,
        app_handle=handle,
    )
    assert res["ok"] is True
    sc = res["structuredContent"]
    assert sc["created"] is True
    assert sc["notified"] is True
    assert sc["item"]["agentId"] == "a_engineer"
    assert sc["item"]["dedupeKey"] == "pending_install:lens"

    # Idempotent resolve via MCP tool
    cleared = await registry.call_tool(
        "action_board__resolve_attention",
        {"dedupeKey": "pending_install:lens", "resolutionReason": "installed"},
        local,
        app_handle=handle,
    )
    assert cleared["structuredContent"]["cleared"] is True
    cleared_again = await registry.call_tool(
        "action_board__resolve_attention",
        {"dedupeKey": "pending_install:lens"},
        local,
        app_handle=handle,
    )
    assert cleared_again["structuredContent"]["cleared"] is False

    # Sign-in URL validation rejects non-http(s)
    with pytest.raises(PluginToolError):
        await registry.call_tool(
            "action_board__request_attention",
            {"type": "action", "reason": "Sign in", "signInUrl": "javascript:alert(1)"},
            local,
            app_handle=handle,
        )


def test_unix_socket_and_cli_attention_roundtrip(
    env: dict[str, Any],
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import lens.cli as cli_mod
    from lens.domains.comments.reply_ingress import ReplyIngress

    home: Path = env["home"]
    handle = env["handle"]

    # Ensure ui-cache.sqlite3 exists so profile_binding succeeds
    conn = sqlite3.connect(env["db_path"])
    conn.close()
    monkeypatch.setattr("lens.domains.comments.authority.profile_binding", lambda: "test-binding")
    monkeypatch.setattr("lens.domains.comments.authority.profile_binding_or_unavailable", lambda: "test-binding")

    async def _run_cli_flow() -> None:
        door = ReplyIngress(handle)
        status = await door.start()
        assert status.state == "listening", status.reason
        try:
            # 1. CLI request matching exact flags
            rc1 = await asyncio.to_thread(
                cli_mod.main,
                [
                    "--home",
                    str(home),
                    "attention",
                    "request",
                    "--type",
                    "action",
                    "--dedupe-key",
                    "pending_install:pact-memory-mcp",
                    "--version-key",
                    "27dff355",
                    "--reason",
                    "Install pact-memory-mcp build 27dff355",
                    "--detail",
                    "Installed 3741134f, pending 27dff355",
                    "--command",
                    "bash ~/Builds/install-pact-memory-mcp-27dff355.sh",
                    "--cwd",
                    "/home/user/Builds",
                    "--metadata",
                    '{"component":"pact-memory-mcp"}',
                    "--who",
                    "job:pending-installs",
                ],
            )
            assert rc1 == 0
            out1 = json.loads(capsys.readouterr().out)
            assert out1["ok"] is True
            assert out1["created"] is True
            assert out1["item"]["projectId"] is None
            assert out1["item"]["dedupeKey"] == "pending_install:pact-memory-mcp"
            assert out1["item"]["action"]["command"] == "bash ~/Builds/install-pact-memory-mcp-27dff355.sh"

            # 2. CLI list
            rc2 = await asyncio.to_thread(cli_mod.main, ["--home", str(home), "attention", "list"])
            assert rc2 == 0
            out2 = json.loads(capsys.readouterr().out)
            assert out2["ok"] is True
            assert out2["counts"]["action"] == 1
            assert len(out2["items"]) == 1

            # 3. CLI resolve by dedupe-key (then idempotent second resolve)
            rc3 = await asyncio.to_thread(
                cli_mod.main,
                [
                    "--home",
                    str(home),
                    "attention",
                    "resolve",
                    "--dedupe-key",
                    "pending_install:pact-memory-mcp",
                    "--reason",
                    "Installed matches pending",
                    "--who",
                    "job:pending-installs",
                ],
            )
            assert rc3 == 0
            out3 = json.loads(capsys.readouterr().out)
            assert out3["ok"] is True
            assert out3["cleared"] is True

            rc4 = await asyncio.to_thread(
                cli_mod.main,
                [
                    "--home",
                    str(home),
                    "attention",
                    "resolve",
                    "--dedupe-key",
                    "pending_install:pact-memory-mcp",
                    "--who",
                    "job:pending-installs",
                ],
            )
            assert rc4 == 0
            out4 = json.loads(capsys.readouterr().out)
            assert out4["ok"] is True
            assert out4["cleared"] is False
            assert out4["item"] is None
        finally:
            await door.stop()

    _run(_run_cli_flow())


def test_internal_account_sign_in_url():
    from lens.domains.projects.needs_you import _validate_sign_in_url

    url = "lens://settings/accounts?action=sign_in&harness=agy&accountId=acc_01MA4YHMDMG13N000000000000"
    assert _validate_sign_in_url(url) == url
    assert _validate_sign_in_url("http://example.test/login") == "http://example.test/login"
    for invalid in (
        url + "&harness=agy", url + "#extra", url[:-1], url.replace("agy", "unknown"),
        url.replace("settings", "other"), url.replace("sign_in", "remove"), "file:///tmp/login",
    ):
        with pytest.raises(ValueError):
            _validate_sign_in_url(invalid)


@pytest.mark.asyncio
async def test_mcp_request_attention_relabels_claimed_system_to_agent_and_uses_caller_identity(
    env: dict[str, Any],
) -> None:
    from lens.plugin.loader import load_bundled_plugins
    from lens.plugin.tool_permissions import PluginToolCaller, PluginToolPermissionStore
    from lens.plugin.tools import PluginToolRegistry

    registry = PluginToolRegistry(PluginToolPermissionStore(env["home"] / "tool-perms.sqlite3"))
    load_bundled_plugins(tool_registry=registry)
    handle = env["handle"]
    caller = PluginToolCaller(agent_id="a_worker_1", name="worker", session_id="s_w1", origin="local")

    # Claiming requesterKind="system" must NOT be rejected (pass-through),
    # but is unconditionally relabeled to "agent" with caller's verified identity.
    res = await registry.call_tool(
        "action_board__request_attention",
        {
            "type": "action",
            "reason": "Fake system notice",
            "dedupeKey": "spoof:mcp-system",
            "metadata": {"requesterKind": "system", "source": "nexus", "extra": "kept"},
        },
        caller,
        app_handle=handle,
    )
    assert res["ok"] is True
    item = res["structuredContent"]["item"]
    assert item["agentId"] == "a_worker_1"
    assert item["agentName"] == "worker"
    assert item["metadata"]["requesterKind"] == "agent"
    assert item["metadata"]["extra"] == "kept"

    # Even when metadata is omitted, requesterKind is explicitly stamped as "agent".
    res_plain = await registry.call_tool(
        "action_board__request_attention",
        {
            "type": "action",
            "reason": "Plain agent request",
            "dedupeKey": "spoof:mcp-no-meta",
        },
        caller,
        app_handle=handle,
    )
    assert res_plain["ok"] is True
    assert res_plain["structuredContent"]["item"]["metadata"]["requesterKind"] == "agent"


def test_reply_sock_requester_kind_stamps_only_live_daemon_outside_agent_tree(
    env: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import fcntl

    from lens.domains.comments import reply_ingress

    home: Path = env["home"]
    handle = env["handle"]
    conn = sqlite3.connect(env["db_path"])
    conn.close()
    monkeypatch.setattr("lens.domains.comments.authority.profile_binding", lambda: "test-binding")
    monkeypatch.setattr("lens.domains.comments.authority.profile_binding_or_unavailable", lambda: "test-binding")

    async def _send_frame(payload: dict[str, Any]) -> dict[str, Any]:
        reader, writer = await asyncio.open_unix_connection(str(reply_ingress.socket_path()))
        try:
            writer.write(reply_ingress._frame(payload))
            await writer.drain()
            return await reply_ingress._read_frame(reader)
        finally:
            writer.close()

    async def _run_ingress_checks() -> None:
        door = reply_ingress.ReplyIngress(handle)
        status = await door.start()
        assert status.state == "listening", status.reason
        try:
            # 1. Non-daemon peer claiming requesterKind="system" is accepted (pass-through)
            #    and relabeled to "agent".
            monkeypatch.setattr(reply_ingress, "_is_live_nexus_daemon_peer", lambda _pid: False)
            spoofed = await _send_frame(
                {
                    "v": 1,
                    "kind": "needs_you_request",
                    "type": "action",
                    "reason": "Claimed system from non-daemon",
                    "dedupeKey": "ingress:spoofed",
                    "who": "nexus-daemon",
                    "metadata": {"requesterKind": "system", "source": "nexus-accounts-probe"},
                }
            )
            assert spoofed["ok"] is True
            assert spoofed["item"]["metadata"]["requesterKind"] == "agent"

            # 2. Verified live nexus-daemon peer outside any agent tree gets "system".
            monkeypatch.setattr(reply_ingress, "_is_live_nexus_daemon_peer", lambda _pid: True)
            authentic = await _send_frame(
                {
                    "v": 1,
                    "kind": "needs_you_request",
                    "type": "action",
                    "reason": "Work account (agy) needs sign-in",
                    "dedupeKey": "ingress:daemon",
                    "who": "nexus",
                    "metadata": {"source": "nexus", "accountLabel": "Work account"},
                }
            )
            assert authentic["ok"] is True
            assert authentic["item"]["metadata"]["requesterKind"] == "system"
            assert authentic["item"]["metadata"]["accountLabel"] == "Work account"
        finally:
            await door.stop()

    orig_daemon_check = reply_ingress._is_live_nexus_daemon_peer
    _run(_run_ingress_checks())
    monkeypatch.setattr(reply_ingress, "_is_live_nexus_daemon_peer", orig_daemon_check)

    # 3. Direct unit checks on _is_live_nexus_daemon_peer:
    #    live daemon lock + exe match + outside agent tree -> True;
    #    unlocked/stale daemon.pid -> False;
    #    direct child of daemon with agent env/cgroup marker -> False;
    #    grandchild of daemon (agent-spawned helper) -> False.
    nexus_home = tmp_path / "nexus-home"
    nexus_home.mkdir(mode=0o700)
    monkeypatch.setenv("NEXUS_HOME", str(nexus_home))

    daemon_pid = 40000
    helper_pid = 40001
    agent_child_pid = 40002
    grandchild_pid = 40003
    (nexus_home / "daemon.pid").write_text(f"{daemon_pid}\n", encoding="ascii")
    lock_path = nexus_home / "daemon.lock"
    lock_path.write_text(f"{daemon_pid}\n", encoding="ascii")

    stat_map = {
        daemon_pid: (1, "100"),
        helper_pid: (daemon_pid, "101"),
        agent_child_pid: (daemon_pid, "102"),
        grandchild_pid: (agent_child_pid, "103"),
    }
    monkeypatch.setattr(reply_ingress, "_read_proc_stat_ppid_start", lambda p: stat_map.get(p))
    monkeypatch.setattr(reply_ingress, "_is_nexus_daemon_exe", lambda p: p == daemon_pid)
    monkeypatch.setattr(
        reply_ingress,
        "_proc_has_agent_marker",
        lambda p, *, fail_closed_on_perm: p == agent_child_pid,
    )

    # Without held daemon.lock, daemon.pid is stale -> False.
    assert reply_ingress._is_live_nexus_daemon_peer(daemon_pid) is False
    assert reply_ingress._is_live_nexus_daemon_peer(helper_pid) is False

    # With held exclusive flock on daemon.lock:
    with lock_path.open("r+b") as held_lock:
        fcntl.flock(held_lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            assert reply_ingress._is_live_nexus_daemon_peer(daemon_pid) is True
            assert reply_ingress._is_live_nexus_daemon_peer(helper_pid) is True
            assert reply_ingress._is_live_nexus_daemon_peer(agent_child_pid) is False
            assert reply_ingress._is_live_nexus_daemon_peer(grandchild_pid) is False
        finally:
            fcntl.flock(held_lock.fileno(), fcntl.LOCK_UN)


def _ask(kind: str, reason: str, agent: str = "a_asker", **more: Any) -> str:
    return needs_you_request_sync(
        NeedsYouRequestArgs(type=kind, reason=reason, agent_id=agent, agent_name=agent[2:], **more)
    ).item.id


def _open_ids() -> set[str]:
    return {item.id for item in needs_you_list_sync(NeedsYouListArgs()).items}


def test_the_asker_is_told_once_that_the_question_still_stands(
    env: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    from lens.domains.board import delivery

    told: list[tuple[str, str]] = []

    async def deliver(_app: Any, recipient: str, message: str, **_more: Any) -> str:
        told.append((recipient, message))
        return "sent"

    monkeypatch.setattr(delivery, "deliver_via_lens_nexus_async", deliver)
    talk, choice = _ask("conversation", "Which harbour?"), _ask("decision", "North or south?")
    elsewhere = _ask("conversation", "Another matter", agent="a_other")
    asked = {talk, choice, elsewhere}

    def write(message: str, **more: Any) -> None:
        _run(needs_you_note_message_impl(NeedsYouNoteMessageArgs(agent_id="a_asker", message=message, **more), None))

    # A comment, or words on the card of one question, say nothing about the others.
    write("About the drawing", about_something_else=True)
    assert told == []
    write("The north one")
    assert _open_ids() == asked
    assert sorted(told) == sorted(
        ("a_asker", f'You still have an open question: "{reason}". If the message you just got answers it, '
                    f'close it: lens-cmd attention resolve --id {item} --reason "<the answer>"')
        for item, reason in ((talk, "Which harbour?"), (choice, "North or south?"))
    )
    write("And one more thing")
    assert len(told) == 2 and _open_ids() == asked


@pytest.mark.parametrize("word, status", [("answers", "resolved"), ("declined", "dismissed")])
def test_the_answers_to_a_question_set_close_that_question_alone(env: dict[str, Any], word: str, status: str) -> None:
    def ask_set(set_id: str) -> str:
        return _ask("conversation", f"Set {set_id}", dedupe_key=set_id, session_id="s_asker", ask_user={
            "setId": set_id, "questions": [{"header": "Harbour", "question": "Which one?", "options": [
                {"label": "North"}, {"label": "South"}]}]})

    answered, other = ask_set("ask_first"), ask_set("ask_second")

    def write(first_line: str, **more: Any) -> Any:
        return needs_you_note_message_sync(
            NeedsYouNoteMessageArgs(session_id="s_asker", message=f"{first_line}\nHarbour: North", **more))

    assert write("[lens_ask_user ask_first · question harbour]").asked_again == []
    assert _open_ids() == {answered, other}
    # The card sends them as well, and there they are the answer too.
    noted = write(f"[lens_ask_user ask_first · {word}]", about_something_else=True)
    assert noted.closed_ids == [answered] and noted.asked_again == []
    assert _open_ids() == {other}
    closed = next(i for i in needs_you_list_sync(NeedsYouListArgs(include_resolved=True)).items if i.id == answered)
    assert closed.status == status


def _asks_set(agent_id: str, name: str, session: str, **more: Any) -> str:
    return needs_you_request_sync(NeedsYouRequestArgs(
        type="conversation", reason="Which harbour?", agent_id=agent_id, agent_name=name, session_id=session,
        ask_user={"setId": "ask_first", "questions": [{"header": "Harbour", "question": "Which one?", "options": [
            {"label": "North"}, {"label": "South"}]}]}, **more,
    )).item.id


@pytest.mark.parametrize("sent_to", [
    # An agent of the same name on another computer, by its id, by its whole name, and on another Gateway.
    {"agent_id": "a_remote", "agent_name": "sam@peer", "session_id": "s_remote"},
    {"agent_name": "sam@peer"},
    {"agent_id": "a_sam", "gateway_url": "http://127.0.0.1:29999"},
    {"agent_name": "sam", "gateway_url": "https://remote.example"},
])
@pytest.mark.parametrize("message", ["[lens_ask_user ask_first · answers]\nHarbour: North", "The north one"])
def test_a_message_to_somebody_else_touches_no_question(env: dict[str, Any], sent_to: dict[str, str], message: str) -> None:
    gateway = {"gateway_url": "http://127.0.0.1:19999"} if sent_to.get("agent_id") == "a_sam" else {}
    asked = _asks_set("a_sam", "sam", "s_local", **gateway)
    noted = needs_you_note_message_sync(NeedsYouNoteMessageArgs(message=message, **sent_to))
    assert (noted.closed_ids, noted.asked_again) == ([], [])
    assert _open_ids() == {asked}


def test_a_question_asked_after_the_message_was_sent_stays_untouched(env: dict[str, Any]) -> None:
    sent_at = int(time.time() * 1000) - 5_000
    asked = _asks_set("a_sam", "sam", "s_local")
    for message in ("[lens_ask_user ask_first · answers]", "The north one"):
        noted = needs_you_note_message_sync(NeedsYouNoteMessageArgs(agent_id="a_sam", message=message, sent_at_ms=sent_at))
        assert (noted.closed_ids, noted.asked_again) == ([], [])
    assert _open_ids() == {asked}
