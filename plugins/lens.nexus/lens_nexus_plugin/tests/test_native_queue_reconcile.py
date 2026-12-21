"""Focused tests for native-queued delivery reconciliation across restarts and history pages."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

import lens_nexus_plugin.gateway_recording as gateway_recording
from lens_nexus_plugin.backend import NexusBackend, PluginCommandError
from lens_nexus_plugin.bridge_models import (
    NexusNativeQueuedItem,
    NexusReconcileNativeQueuedArgs,
)
from lens_nexus_plugin.gateway_recording import extract_saved_user_input
from lens_nexus_plugin.projections.observe import ObserveReader
from lens_nexus_plugin.recording_auth import RecordingAuthScope
from lens_nexus_plugin.submission_recovery import (
    NATIVE_DELIVERY_CAPACITY,
    SubmissionJournal,
)


def _binding(session_id: str = "s_coordinator") -> dict:
    return {
        "gateway": "http://127.0.0.1:4100",
        "agentId": "a_coordinator",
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
        "recordingId": "rec-coordinator",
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


def test_find_delivered_user_inputs_is_deleted():
    """Section 11 #9: full-history Gateway rescan helper is removed."""
    assert not hasattr(gateway_recording, "find_delivered_user_inputs")


def test_backend_reconcile_native_queued_is_cache_only_never_scans_gateway(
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

    async def fail_if_called(*_args, **_kwargs):
        raise AssertionError("reconcile_native_queued must never acquire Gateway recording auth or scan history")

    monkeypatch.setattr(backend, "_recording_auth_scope", fake_scope)
    monkeypatch.setattr(backend._recording_auth, "acquire", fail_if_called)
    monkeypatch.setattr(backend, "_dismissal_viewer", lambda _gw: "viewer-overseer")

    journal = SubmissionJournal(tmp_path)
    journal.record_native_delivered(
        "viewer-overseer",
        "a_coordinator",
        "s_coordinator",
        [
            {
                "commandId": "cmd-cached",
                "clientMessageId": "cid-cached",
                "text": "already cached",
            }
        ],
        now=100,
    )

    args = NexusReconcileNativeQueuedArgs(
        name="coordinator",
        agentId="a_coordinator",
        sessionId="s_coordinator",
        expectedGatewayUrl="http://127.0.0.1:4100",
        sourceGeneration="gen-1",
        commands=[
            NexusNativeQueuedItem(
                commandId="cmd-cached",
                clientMessageId="cid-cached",
                text="already cached",
            ),
            NexusNativeQueuedItem(
                commandId="cmd-waiting",
                clientMessageId="cid-waiting",
                text="still queued",
            ),
        ],
    )
    res = asyncio.run(backend.reconcile_native_queued(args, None))
    assert res.complete is True
    assert [item.command_id for item in res.delivered] == ["cmd-cached"]

    # Stale sourceGeneration still fails closed.
    stale = args.model_copy(update={"source_generation": "gen-stale"})
    with pytest.raises(PluginCommandError):
        asyncio.run(backend.reconcile_native_queued(stale, None))


def test_observe_reader_buffers_delivery_status_with_cursor_filtering():
    """ObserveReader stamps consistent deliveredSeq + deliveryEpoch and fences replacement readers."""
    emitted: list[dict] = []
    reader = ObserveReader(
        "http://127.0.0.1:4100",
        {},
        "examiner",
        on_mutation=emitted.append,
        expected_session_id="s_examiner",
    )
    epoch1 = reader.delivery_epoch
    assert epoch1.startswith("de_")

    reader._consume_message(
        json.dumps(
            {
                "type": "CUSTOM",
                "name": "nexus.delivery_status",
                "value": {
                    "stage": "queued_in_tui",
                    "sessionId": "s_examiner",
                    "clientMessageIds": ["cm_1", "cm_2"],
                    "deliveredSeq": 10,
                    "cursor": "rev_10",
                    "ts": 1000,
                },
            }
        )
    )
    # Duplicate/older deliveredSeq must emit the exact bumped buffer sequence (never stale setdefault).
    reader._consume_message(
        json.dumps(
            {
                "type": "CUSTOM",
                "name": "nexus.delivery_status",
                "value": {
                    "stage": "in_context",
                    "sessionId": "s_examiner",
                    "clientMessageIds": ["cm_1", "cm_2"],
                    "batchSize": 2,
                    "deliveredSeq": 10,
                    "cursor": "rev_11",
                    "ts": 2000,
                },
            }
        )
    )

    assert len(emitted) == 2
    assert emitted[0]["op"] == "delivery_status"
    assert emitted[0]["delivery"]["deliveredSeq"] == 10
    assert emitted[0]["delivery"]["deliveryEpoch"] == epoch1
    assert emitted[1]["delivery"]["deliveredSeq"] == 11
    assert emitted[1]["delivery"]["upstreamDeliveredSeq"] == 10
    assert emitted[1]["delivery"]["deliveryEpoch"] == epoch1

    all_events = reader.delivery_events_snapshot()
    assert [e["deliveredSeq"] for e in all_events] == [10, 11]

    delta_events = reader.delivery_events_snapshot(after_seq=10, after_epoch=epoch1)
    assert [e["deliveredSeq"] for e in delta_events] == [11]
    assert delta_events[0]["stage"] == "in_context"

    empty_delta = reader.delivery_events_snapshot(after_seq=11, after_epoch=epoch1)
    assert empty_delta == []

    # Replacement reader starts a fresh deliveryEpoch: a retained high cursor from epoch1
    # must NOT drop events buffered on the new reader.
    replacement = ObserveReader(
        "http://127.0.0.1:4100",
        {},
        "examiner",
        on_mutation=lambda _m: None,
        expected_session_id="s_examiner",
    )
    assert replacement.delivery_epoch != epoch1
    replacement._consume_message(
        json.dumps(
            {
                "type": "CUSTOM",
                "name": "nexus.delivery_status",
                "value": {
                    "kind": "runtime_restarted",
                    "sessionId": "s_examiner",
                    "ts": 3000,
                },
            }
        )
    )
    replayed = replacement.delivery_events_snapshot(after_seq=999, after_epoch=epoch1)
    assert len(replayed) == 1
    assert replayed[0]["deliveredSeq"] == 1
    assert replayed[0]["deliveryEpoch"] == replacement.delivery_epoch
    # Once client adopts replacement's epoch, after_seq=1 yields empty delta.
    assert replacement.delivery_events_snapshot(after_seq=1, after_epoch=replacement.delivery_epoch) == []


def test_backend_queue_snapshot_preserves_native_queued(tmp_path):
    from lens_nexus.models import QueueSnapshot
    from lens_nexus_plugin.bridge_models import NexusObserveArgs

    host = SimpleNamespace(storage_dir=tmp_path)
    backend = NexusBackend(host)
    backend._session_source_generation = "gen-1"

    portable = QueueSnapshot.model_validate(
        {
            "target": "coordinator",
            "sessionId": "s_coordinator",
            "turnActive": True,
            "steerCapability": "none",
            "seq": 7,
            "revision": 7,
            "commands": [
                {
                    "commandId": "cmd-native",
                    "clientMessageId": "cid-native",
                    "sessionId": "s_coordinator",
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
                name="coordinator",
                agentId="a_coordinator",
                sessionId="s_coordinator",
                gateway="http://127.0.0.1:4100",
            ),
            None,
        )
    )
    dumped = result.model_dump(by_alias=True)
    assert dumped["sourceGeneration"] == "gen-1"
    assert dumped["commands"][0]["nativeQueued"] is True
