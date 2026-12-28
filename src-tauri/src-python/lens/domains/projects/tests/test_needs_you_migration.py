"""regression tests: AskUser question set + gatewayUrl on Needs-you conversation items."""
from __future__ import annotations

import asyncio
import json
import os
import sqlite3
from pathlib import Path
from typing import Any

import pytest

from lens.bus import LaneBus
from lens.domains.projects.needs_you import (
    needs_you_note_message_sync,
    needs_you_item_to_camel,
    needs_you_list_sync,
    needs_you_request_sync,
)
from lens.schemas import (
    NeedsYouNoteMessageArgs,
    NeedsYouListArgs,
    NeedsYouRequestArgs,
)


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
    import lens.bus as bus_mod
    import lens.domains.comments.authority as authority_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(authority_mod, "_data_home", lambda: str(tmp_path))

    bus = LaneBus(tmp_path, deliver="sync")
    monkeypatch.setattr(bus_mod, "default_bus", lambda: bus)
    return {"tmp_path": tmp_path, "db_path": db_path, "clock": _FakeClock()}


def _sample_ask_user_camel() -> dict[str, Any]:
    return {
        "setId": "ask_deadbeef1234",
        "mode": "interactive",
        "expiresInSeconds": 300,
        "questions": [
            {
                "id": "deploy",
                "header": "Target",
                "question": "Which build target should we ship first?",
                "multiSelect": False,
                "options": [
                    {"label": "Desktop (Recommended)", "description": "Ships desktop installer first"},
                    {"label": "Phone", "description": "Ships mobile client first"},
                ],
            },
            {
                "header": "Checks",
                "question": "Which checks should run before tagging?",
                "multiSelect": True,
                "options": [
                    {"label": "Smoke test", "recommended": True},
                    {"label": "Benchmarks"},
                ],
            },
        ],
    }


def test_conversation_item_stores_and_projects_ask_user_set_and_gateway_url(env: dict[str, Any]) -> None:
    clock: _FakeClock = env["clock"]

    created = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="conversation",
            reason="Need your pick on deploy target",
            agent_id="a_validator",
            agent_name="validator",
            session_id="s_validator_1",
            message_id="m_100",
            gateway_url="http://127.0.0.1:4551/",
            ask_user=_sample_ask_user_camel(),
        ),
        now_fn=clock,
    )
    assert created.created is True
    conv = created.item.conversation
    assert conv is not None
    assert conv.gateway_url == "http://127.0.0.1:4551"
    assert conv.ask_user_set_id == "ask_deadbeef1234"
    assert conv.ask_user is not None
    assert conv.ask_user.set_id == "ask_deadbeef1234"
    assert conv.ask_user.mode == "interactive"
    assert conv.ask_user.expires_at == int((clock.t + 300) * 1000)
    assert len(conv.ask_user.questions) == 2
    assert conv.ask_user.questions[0].id == "deploy"
    assert conv.ask_user.questions[0].options[0].label == "Desktop"
    assert conv.ask_user.questions[0].options[0].recommended is True
    assert conv.ask_user.questions[1].id == "q1"
    assert conv.ask_user.questions[1].multi_select is True
    assert conv.ask_user.questions[1].options[0].recommended is True

    # Listed via projects.needs_you_list and serialized to camelCase cleanly
    listed = needs_you_list_sync(NeedsYouListArgs())
    assert len(listed.items) == 1
    assert listed.items[0].conversation == conv
    camel = needs_you_item_to_camel(listed.items[0])
    assert camel["conversation"]["gatewayUrl"] == "http://127.0.0.1:4551"
    assert camel["conversation"]["askUserSetId"] == "ask_deadbeef1234"
    assert camel["conversation"]["askUser"]["setId"] == "ask_deadbeef1234"
    assert camel["conversation"]["askUser"]["questions"][1]["multiSelect"] is True


def test_conversation_item_supports_set_id_reference_only_and_rejects_bad_inputs(env: dict[str, Any]) -> None:
    clock: _FakeClock = env["clock"]

    ref_only = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="conversation",
            reason="Question waiting in chat",
            agent_id="a_maintainer",
            agent_name="Maintainer",
            session_id="s_maintainer_1",
            gateway_url="https://remote-gw.example:8443",
            ask_user_set_id="ask_ref_001",
        ),
        now_fn=clock,
    )
    conv = ref_only.item.conversation
    assert conv is not None
    assert conv.gateway_url == "https://remote-gw.example:8443"
    assert conv.ask_user is None
    assert conv.ask_user_set_id == "ask_ref_001"

    # Rejects ask_user on non-conversation items
    with pytest.raises(ValueError, match="only valid for conversation"):
        needs_you_request_sync(
            NeedsYouRequestArgs(
                type="action",
                reason="Install build",
                agent_id="a_validator",
                command="./install.sh",
                ask_user=_sample_ask_user_camel(),
            ),
            now_fn=clock,
        )

    # Rejects HTML injection inside AskUser question text
    bad_ask = _sample_ask_user_camel()
    bad_ask["questions"][0]["question"] = "Pick <script>alert(1)</script>"
    with pytest.raises(ValueError, match="HTML is not allowed"):
        needs_you_request_sync(
            NeedsYouRequestArgs(
                type="conversation",
                reason="Bad html",
                agent_id="a_validator",
                ask_user=bad_ask,
            ),
            now_fn=clock,
        )

    # Rejects non-http(s) gateway_url
    with pytest.raises(ValueError, match="gateway_url"):
        needs_you_request_sync(
            NeedsYouRequestArgs(
                type="conversation",
                reason="Bad gateway",
                agent_id="a_validator",
                gateway_url="file:///etc/passwd",
            ),
            now_fn=clock,
        )


def test_legacy_needs_you_table_reads_cleanly_and_migrates_additively(env: dict[str, Any]) -> None:
    db_path: Path = env["db_path"]
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            """
            CREATE TABLE needs_you_items (
                id TEXT PRIMARY KEY,
                type TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'open',
                project_id TEXT,
                agent_id TEXT NOT NULL,
                agent_name TEXT NOT NULL DEFAULT '',
                reason TEXT NOT NULL,
                detail TEXT NOT NULL DEFAULT '',
                link TEXT NOT NULL DEFAULT '',
                dedupe_key TEXT NOT NULL,
                version_key TEXT NOT NULL DEFAULT '',
                action_kind TEXT NOT NULL DEFAULT '',
                command TEXT,
                cwd TEXT,
                sign_in_url TEXT,
                session_id TEXT,
                message_id TEXT,
                metadata_json TEXT NOT NULL DEFAULT '{}',
                revision INTEGER NOT NULL DEFAULT 1,
                request_count INTEGER NOT NULL DEFAULT 1,
                created_at REAL NOT NULL,
                updated_at REAL NOT NULL,
                last_notified_at REAL,
                resolved_at REAL,
                resolved_by TEXT,
                resolution_reason TEXT NOT NULL DEFAULT ''
            )
            """
        )
        conn.execute(
            """
            INSERT INTO needs_you_items (
                id, type, status, agent_id, agent_name, reason, dedupe_key, created_at, updated_at
            ) VALUES ('ny_legacy', 'conversation', 'open', 'a_legacy', 'legacy', 'Old question', 'conversation:a_legacy:old', 1700000000.0, 1700000000.0)
            """
        )
        conn.commit()

    # Read-only list works BEFORE any write/migration
    listed = needs_you_list_sync(NeedsYouListArgs())
    assert len(listed.items) == 1
    assert listed.items[0].id == "ny_legacy"
    assert listed.items[0].conversation is not None
    assert listed.items[0].conversation.gateway_url is None
    assert listed.items[0].conversation.ask_user is None

    # Subsequent write migrates additively and preserves the legacy row
    needs_you_request_sync(
        NeedsYouRequestArgs(
            type="conversation",
            reason="New question",
            agent_id="a_validator",
            gateway_url="http://127.0.0.1:4551",
            ask_user_set_id="ask_new_1",
        )
    )
    listed2 = needs_you_list_sync(NeedsYouListArgs())
    assert len(listed2.items) == 2
    by_id = {item.id: item for item in listed2.items}
    assert by_id["ny_legacy"].conversation is not None
    assert by_id["ny_legacy"].conversation.gateway_url is None


def test_clear_for_reply_respects_gateway_url_and_mcp_auto_captures_caller_gateway(env: dict[str, Any]) -> None:
    clock: _FakeClock = env["clock"]

    # MCP action_board__request_attention auto-captures caller.gateway_url when omitted
    from lens.plugin.loader import load_bundled_plugins
    from lens.plugin.tool_permissions import PluginToolCaller, PluginToolPermissionStore
    from lens.plugin.tools import PluginToolRegistry

    registry = PluginToolRegistry(PluginToolPermissionStore(env["tmp_path"] / "tool-perms.sqlite3"))
    load_bundled_plugins(tool_registry=registry)
    caller = PluginToolCaller(
        agent_id="a_validator",
        name="validator",
        session_id="s_validator_9",
        origin="local",
        gateway_url="http://127.0.0.1:4551",
    )
    mcp_res = _run(
        registry.call_tool(
            "action_board__request_attention",
            {
                "type": "conversation",
                "reason": "Confirm release branch",
                "askUser": _sample_ask_user_camel(),
            },
            caller,
            app_handle=None,
        )
    )
    assert mcp_res["ok"] is True
    sc = mcp_res["structuredContent"]
    assert sc["item"]["conversation"]["gatewayUrl"] == "http://127.0.0.1:4551"
    assert sc["item"]["conversation"]["askUser"]["setId"] == "ask_deadbeef1234"

    replied_at_ms = int(sc["item"]["createdAt"]) + 1000

    # Answers on a DIFFERENT gateway must NOT close this question
    wrong_gw = needs_you_note_message_sync(
        NeedsYouNoteMessageArgs(
            agent_id="a_validator",
            session_id="s_validator_9",
            gateway_url="https://other-gateway.example:9000",
            sent_at_ms=replied_at_ms,
            message="[lens_ask_user ask_deadbeef1234 · answers]",
        ),
    )
    assert wrong_gw.closed_ids == []

    # Answers on the MATCHING gateway close it
    right_gw = needs_you_note_message_sync(
        NeedsYouNoteMessageArgs(
            agent_id="a_validator",
            session_id="s_validator_9",
            gateway_url="http://127.0.0.1:4551/",
            sent_at_ms=replied_at_ms,
            message="[lens_ask_user ask_deadbeef1234 · answers]",
        ),
    )
    assert len(right_gw.closed_ids) == 1
