"""Focused tests for T-591 native-queued delivery reconciliation across restarts and history pages."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from lens_nexus_plugin.backend import NexusBackend, PluginCommandError
from lens_nexus_plugin.bridge_models import (
    NexusNativeQueuedItem,
    NexusReconcileNativeQueuedArgs,
)
from lens_nexus_plugin.gateway_recording import (
    RecordingReadAuthError,
    extract_saved_user_input,
    find_delivered_user_inputs,
)
from lens_nexus_plugin.recording_auth import RecordingAuthScope, RecordingCredential
from lens_nexus_plugin.submission_recovery import (
    NATIVE_DELIVERY_CAPACITY,
    SubmissionJournal,
)


def _binding(session_id: str = "s_triage") -> dict:
    return {
        "gateway": "http://127.0.0.1:4100",
        "agentId": "a_triage",
        "sessionId": session_id,
    }


def _hook_record(
    binding: dict,
    revision: int,
    *,
    kind: str = "user_input",
    data: dict | None = None,
    record_id: str | None = None,
) -> dict:
    event = {
        "protocol": "nexus.agent-hook/v1",
        "invocationId": f"inv-{revision}",
        "binding": {
            "agentId": binding["agentId"],
            "runtimeId": binding["sessionId"],
            "sessionId": binding["sessionId"],
        },
        "document": {"kind": kind, "data": data or {"text": "hello"}},
    }
    return {
        "revision": revision,
        "ordinal": 0,
        "branch_id": "main",
        "record": {
            "schema": "nexus.recording.hook.v1",
            "kind": "nexus.recording.hook.v1",
            "record_id": record_id or f"hook-{revision}",
            "payload": {
                "version": 1,
                "binding": binding,
                "generation": "gen-1",
                "event": event,
            },
        },
    }


def _evidence_record(
    binding: dict,
    revision: int,
    *,
    kind: str = "user_input",
    data: dict | None = None,
    session_id: str | None = None,
) -> dict:
    return {
        "revision": revision,
        "ordinal": 0,
        "branch_id": "main",
        "record": {
            "schema": "nexus.recording.evidence.v1",
            "kind": "nexus.recording.evidence.v1",
            "record_id": f"ev-{revision}",
            "payload": {
                "version": 1,
                "binding": binding,
                "ordinal": revision,
                "type": "occurrence",
                "source": {"kind": "ws"},
                "envelope": {
                    "epoch": "e1",
                    "cursor": f"c-{revision}",
                    "event": {
                        "type": "agent.update",
                        "sessionId": session_id or binding["sessionId"],
                        "kind": kind,
                        "data": data or {"text": "hello"},
                    },
                },
            },
        },
    }


def _raw_page(
    binding: dict,
    records: list[dict],
    *,
    head_rev: int,
    before: str | None = None,
    has_before: bool = False,
) -> dict:
    return {
        "version": 1,
        "binding": binding,
        "recordingId": "rec-triage",
        "nativeVersion": {
            "fileIdentity": "file-1",
            "branchId": "main",
            "revision": head_rev,
        },
        "records": records,
        "before": before,
        "after": None,
        "has_before": has_before,
        "has_after": False,
    }


def test_submission_journal_native_delivery_proofs_are_exact_and_bounded(tmp_path):
    journal = SubmissionJournal(tmp_path)
    cmd_a = {"commandId": "cmd-1", "clientMessageId": "cid-1", "text": "hello"}
    cmd_b = {"commandId": "cmd-2", "clientMessageId": "cid-2", "text": "world"}

    assert journal.native_delivered("v1", "a1", "s1", [cmd_a, cmd_b]) == []
    journal.record_native_delivered("v1", "a1", "s1", [cmd_a], now=100)

    assert journal.native_delivered("v1", "a1", "s1", [cmd_a, cmd_b]) == [cmd_a]
    # Viewer, session, commandId, clientMessageId, and text must all match exactly.
    assert journal.native_delivered("v2", "a1", "s1", [cmd_a]) == []
    assert journal.native_delivered("v1", "a1", "s2", [cmd_a]) == []
    assert journal.native_delivered("v1", "a1", "s1", [{**cmd_a, "text": "tampered"}]) == []
    assert journal.native_delivered("v1", "a1", "s1", [{**cmd_a, "commandId": "cmd-other"}]) == []

    # Verify bounded capacity per viewer.
    batch = [
        {"commandId": f"cmd-{i}", "clientMessageId": f"cid-{i}", "text": f"msg-{i}"}
        for i in range(NATIVE_DELIVERY_CAPACITY + 5)
    ]
    journal.record_native_delivered("v1", "a1", "s1", batch, now=200)
    assert len(journal.native_delivered("v1", "a1", "s1", batch)) == NATIVE_DELIVERY_CAPACITY


def test_extract_saved_user_input_covers_hook_and_evidence_schemas():
    binding = _binding()
    hook_row = {
        "evidence": {
            "binding": binding,
            "entry": _hook_record(
                binding, 1, data={"text": "claude prompt", "clientMessageId": "cid-claude"}
            ),
        }
    }
    assert extract_saved_user_input(hook_row) == ("cid-claude", "claude prompt")

    ev_row = {
        "evidence": {
            "binding": binding,
            "entry": _evidence_record(
                binding, 2, data={"text": "codex prompt", "clientMessageId": "cid-codex"}
            ),
        }
    }
    assert extract_saved_user_input(ev_row) == ("cid-codex", "codex prompt")

    foreign_ev = {
        "evidence": {
            "binding": binding,
            "entry": _evidence_record(
                binding,
                3,
                data={"text": "foreign", "clientMessageId": "cid-foreign"},
                session_id="s_other",
            ),
        }
    }
    assert extract_saved_user_input(foreign_ev) is None


def test_find_delivered_user_inputs_walks_pages_and_stops_early(monkeypatch):
    binding = _binding()
    pages = {
        None: _raw_page(
            binding,
            [_hook_record(binding, 30, kind="text", data={"text": "latest reply"})],
            head_rev=30,
            before="cur-2",
            has_before=True,
        ),
        "cur-2": _raw_page(
            binding,
            [
                _hook_record(
                    binding, 20, data={"text": "even plank", "clientMessageId": "cid-1"}
                ),
                _evidence_record(
                    binding, 21, data={"text": "codex steer", "clientMessageId": "cid-2"}
                ),
            ],
            head_rev=30,
            before="cur-1",
            has_before=True,
        ),
        "cur-1": _raw_page(
            binding,
            [_hook_record(binding, 10, data={"text": "older", "clientMessageId": "cid-old"})],
            head_rev=30,
            before=None,
            has_before=False,
        ),
    }
    fetched_cursors: list[str | None] = []

    class _FakeHistory:
        async def page(self, *, cursor=None, direction="before", limit=200):
            assert direction == "before"
            fetched_cursors.append(cursor)
            return pages[cursor]

    class _FakeClient:
        def __init__(self, gateway, bearer, *, http_client=None):
            self.sessions = SimpleNamespace(
                bind=lambda agent_id, session_id: SimpleNamespace(history=_FakeHistory())
            )

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

    monkeypatch.setitem(
        __import__("sys").modules,
        "egregore_nexus",
        SimpleNamespace(Client=_FakeClient, GatewayError=RuntimeError),
    )

    async def current():
        return True

    targets = [
        {"commandId": "cmd-1", "clientMessageId": "cid-1", "text": "even plank"},
        {"commandId": "cmd-2", "clientMessageId": "cid-2", "text": "codex steer"},
    ]
    matched, complete = asyncio.run(
        find_delivered_user_inputs(binding, "tok", targets, is_current=current)
    )
    assert complete is True
    assert {item["commandId"] for item in matched} == {"cmd-1", "cmd-2"}
    # Stopped right after cur-2 without fetching cur-1.
    assert fetched_cursors == [None, "cur-2"]


def test_find_delivered_user_inputs_aborts_on_scope_change_and_401(monkeypatch):
    binding = _binding()
    state = {"current": True}

    class _GatewayErr(Exception):
        def __init__(self, status_code: int):
            self.status_code = status_code

    class _ScopeFlipHistory:
        async def page(self, *, cursor=None, direction="before", limit=200):
            state["current"] = False
            return _raw_page(binding, [], head_rev=1)

    class _AuthErrHistory:
        async def page(self, *, cursor=None, direction="before", limit=200):
            raise _GatewayErr(401)

    def install(history_cls):
        class _FakeClient:
            def __init__(self, gateway, bearer, *, http_client=None):
                self.sessions = SimpleNamespace(
                    bind=lambda a, s: SimpleNamespace(history=history_cls())
                )

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

        monkeypatch.setitem(
            __import__("sys").modules,
            "egregore_nexus",
            SimpleNamespace(Client=_FakeClient, GatewayError=_GatewayErr),
        )

    targets = [{"commandId": "cmd-1", "clientMessageId": "cid-1", "text": "hello"}]
    install(_ScopeFlipHistory)

    async def is_current():
        return state["current"]

    with pytest.raises(RuntimeError, match="scope changed"):
        asyncio.run(find_delivered_user_inputs(binding, "tok", targets, is_current=is_current))

    state["current"] = True
    install(_AuthErrHistory)
    with pytest.raises(RecordingReadAuthError):
        asyncio.run(find_delivered_user_inputs(binding, "tok", targets, is_current=is_current))


def test_backend_reconcile_native_queued_caches_verified_deliveries_and_fences_generation(
    tmp_path, monkeypatch
):
    host = SimpleNamespace(storage_dir=tmp_path)
    backend = NexusBackend(host)
    backend._session_source_generation = "gen-1"
    scope = RecordingAuthScope(
        gateway="http://127.0.0.1:4100",
        source="discovery",
        generation="gen-1",
    )

    async def fake_scope():
        return scope

    async def fake_acquire(_scope, _is_current):
        return RecordingCredential(
            token_id="t1",
            family_id="f1",
            access_token="tok",
            refresh_token="ref",
            expires_at=9_999_999_999,
            refresh_expires_at=9_999_999_999,
            local_identity=("owner", "default"),
        )

    monkeypatch.setattr(backend, "_recording_auth_scope", fake_scope)
    monkeypatch.setattr(backend._recording_auth, "acquire", fake_acquire)
    monkeypatch.setattr(backend, "_dismissal_viewer", lambda _gw: "viewer-owner")

    walk_calls: list[list[dict]] = []

    async def fake_find(binding, bearer, targets, *, is_current, **kwargs):
        assert await is_current()
        walk_calls.append(list(targets))
        matched = [t for t in targets if t["commandId"] == "cmd-delivered"]
        return matched, True

    monkeypatch.setattr(
        "lens_nexus_plugin.gateway_recording.find_delivered_user_inputs",
        fake_find,
    )

    args = NexusReconcileNativeQueuedArgs(
        name="triage",
        agentId="a_triage",
        sessionId="s_triage",
        expectedGatewayUrl="http://127.0.0.1:4100",
        sourceGeneration="gen-1",
        commands=[
            NexusNativeQueuedItem(
                commandId="cmd-delivered",
                clientMessageId="cid-delivered",
                text="even plank",
            ),
            NexusNativeQueuedItem(
                commandId="cmd-waiting",
                clientMessageId="cid-waiting",
                text="still queued",
            ),
        ],
    )
    first = asyncio.run(backend.reconcile_native_queued(args, None))
    assert [item.command_id for item in first.delivered] == ["cmd-delivered"]
    assert len(walk_calls) == 1

    # Second call (e.g. after Lens restart): cmd-delivered hits SQLite verified cache,
    # so only still-unresolved cmd-waiting is looked up in Gateway history.
    second = asyncio.run(backend.reconcile_native_queued(args, None))
    assert [item.command_id for item in second.delivered] == ["cmd-delivered"]
    assert len(walk_calls) == 2
    assert [t["commandId"] for t in walk_calls[1]] == ["cmd-waiting"]

    # Request containing only cached delivered commands skips Gateway walk completely.
    only_cached = args.model_copy(update={"commands": [args.commands[0]]})
    third = asyncio.run(backend.reconcile_native_queued(only_cached, None))
    assert [item.command_id for item in third.delivered] == ["cmd-delivered"]
    assert len(walk_calls) == 2

    # Stale sourceGeneration fails closed.
    stale = args.model_copy(update={"source_generation": "gen-stale"})
    with pytest.raises(PluginCommandError):
        asyncio.run(backend.reconcile_native_queued(stale, None))


def test_backend_queue_snapshot_preserves_native_queued(tmp_path):
    from lens_nexus.models import QueueSnapshot
    from lens_nexus_plugin.bridge_models import NexusObserveArgs

    host = SimpleNamespace(storage_dir=tmp_path)
    backend = NexusBackend(host)
    backend._session_source_generation = "gen-1"

    portable = QueueSnapshot.model_validate(
        {
            "target": "triage",
            "sessionId": "s_triage",
            "turnActive": True,
            "steerCapability": "none",
            "seq": 7,
            "revision": 7,
            "commands": [
                {
                    "commandId": "cmd-native",
                    "clientMessageId": "cid-native",
                    "sessionId": "s_triage",
                    "text": "waiting in agy",
                    "state": "completed",
                    "nativeQueued": True,
                    "mode": "queue",
                    "seq": 7,
                    "revision": 7,
                    "createdAt": 123,
                    "correlationOwned": True,
                }
            ],
        }
    )

    async def fake_queue_snapshot(**_kwargs):
        return portable

    fake_client = SimpleNamespace(
        configured_gateway="http://127.0.0.1:4100",
        sessions=SimpleNamespace(
            source_generation="gen-1",
            queue_snapshot=fake_queue_snapshot,
        ),
    )

    async def fake_nexus():
        return fake_client

    backend._nexus = fake_nexus  # type: ignore[method-assign]
    result = asyncio.run(
        backend.queue_snapshot(
            NexusObserveArgs(
                name="triage",
                agentId="a_triage",
                sessionId="s_triage",
                gateway="http://127.0.0.1:4100",
            ),
            None,
        )
    )
    dumped = result.model_dump(by_alias=True)
    assert dumped["sourceGeneration"] == "gen-1"
    assert dumped["commands"][0]["nativeQueued"] is True
