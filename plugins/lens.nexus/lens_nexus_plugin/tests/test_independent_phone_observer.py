"""Regression tests for independent phone observer ownership, send observer
revival, and idempotent clientMessageId submission across desktop/phone clients."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path
from types import SimpleNamespace

from lens_nexus_plugin import program_authority
from lens_nexus_plugin import backend as backend_mod
from lens_nexus_plugin.bridge_models import (
    NexusObserveArgs,
    NexusObserveReleaseClientArgs,
    NexusPromptArgs,
)
from lens_nexus_plugin.projections import observe


def _make_backend(monkeypatch, tmp_path: Path, *, max_readers: int = 4) -> backend_mod.NexusBackend:
    # Readers stay still. Everything else may work.
    start = threading.Thread.start
    monkeypatch.setattr(threading.Thread, "start", lambda self: None if self.name.startswith("nexus-") else start(self))
    host = SimpleNamespace(storage_dir=tmp_path, storage={})
    be = backend_mod.NexusBackend(host)
    be._observers = observe.ObserveRegistry(max_readers=max_readers)
    be._session_source_generation = be._observers.source_generation

    # Threads never start here, so the author proof cannot use one.
    async def typed_author(*_args, **_kwargs):
        return program_authority.TypedAuthor(carrier="nx_sys_test_lens", proof="test-proof")

    async def resolve_gateway():
        return "http://127.0.0.1:4100", "test"

    monkeypatch.setattr(program_authority, "typed_author", typed_author)
    monkeypatch.setattr(be, "_resolve_gateway", resolve_gateway)
    return be


def test_desktop_park_and_stop_cannot_kill_phone_held_observer(monkeypatch, tmp_path):
    """Desktop leaving translator (observe_park / observe_stop, even with a higher mountEpoch)
    must never park, evict, or stop the ObserveReader while Phone still holds it open."""
    be = _make_backend(monkeypatch, tmp_path, max_readers=2)
    gw = "http://127.0.0.1:4100"
    gen = be._session_source_generation

    reader = be._observers.ensure(
        gw,
        {"Authorization": "Bearer tok"},
        "coordinator",
        expected_session_id="s_coordinator",
        expected_agent_id="a_coordinator",
    )
    # Phone opens manager with its own epoch=1; Desktop opens manager with epoch=17.
    reader.mark_active(mount_epoch=1, client_id="mobile-phone-1")
    reader.mark_active(mount_epoch=17, client_id="desktop-1")
    assert not reader.parked

    async def scenario():
        # Desktop switches away to Nexus plugin page -> observe_park(epoch=17)
        await be.observe_park(
            NexusObserveArgs(
                name="coordinator",
                agentId="a_coordinator",
                sessionId="s_coordinator",
                gateway=gw,
                sourceGeneration=gen,
                observerEpoch=17,
                observerClientId="desktop-1",
            ),
            SimpleNamespace(emit=lambda *a, **k: None),
        )
        assert not reader.parked
        assert not reader._stop.is_set()
        assert not reader.is_evictable()

        # Desktop warm timer expires or oversized lane triggers immediate observe_stop(epoch=17)
        await be.observe_stop(
            NexusObserveArgs(
                name="coordinator",
                agentId="a_coordinator",
                sessionId="s_coordinator",
                gateway=gw,
                sourceGeneration=gen,
                observerEpoch=17,
                observerClientId="desktop-1",
            ),
            SimpleNamespace(emit=lambda *a, **k: None),
        )
        assert be._observers.lookup(gw, "a_coordinator", "s_coordinator") is reader
        assert not reader.parked
        assert not reader._stop.is_set()

        # Desktop opens 3 other sessions (overflowing max_readers=2); phone's reader is NOT evicted.
        for idx in range(3):
            other = be._observers.ensure(
                gw,
                {"Authorization": "Bearer tok"},
                f"other-{idx}",
                expected_session_id=f"s_other_{idx}",
                expected_agent_id=f"a_other_{idx}",
            )
            other.mark_active(mount_epoch=1, client_id="desktop-1")
            other.mark_parked(expected_mount_epoch=1, client_id="desktop-1")
            be._observers.reap_parked()
        assert be._observers.lookup(gw, "a_coordinator", "s_coordinator") is reader
        assert not reader._stop.is_set()

        # When Phone finally disconnects, observe_release_client cleanly releases its claim,
        # forgets its _client_epochs entry (no unbounded growth across reconnects),
        # and parks the reader so bounded eviction can reclaim it (no leak).
        await be.observe_release_client(
            NexusObserveReleaseClientArgs(observerClientId="mobile-phone-1"),
            SimpleNamespace(emit=lambda *a, **k: None),
        )
        assert reader.parked
        assert "mobile-phone-1" not in reader._client_epochs

    asyncio.run(scenario())
    be._observers.stop_all()


def test_phone_disconnect_does_not_disturb_desktop_active_observer(monkeypatch, tmp_path):
    """Disconnecting a mobile peer releases only that peer's claim; a reader still held
    by desktop stays active and unparked."""
    be = _make_backend(monkeypatch, tmp_path, max_readers=2)
    gw = "http://127.0.0.1:4100"
    reader = be._observers.ensure(
        gw,
        {"Authorization": "Bearer tok"},
        "coordinator",
        expected_session_id="s_coordinator",
        expected_agent_id="a_coordinator",
    )
    reader.mark_active(mount_epoch=1, client_id="desktop-1")
    reader.mark_active(mount_epoch=1, client_id="mobile-phone-1")

    asyncio.run(
        be.observe_release_client(
            NexusObserveReleaseClientArgs(observerClientId="mobile-phone-1"),
            SimpleNamespace(emit=lambda *a, **k: None),
        )
    )
    assert be._observers.lookup(gw, "a_coordinator", "s_coordinator") is reader
    assert not reader.parked
    assert not reader._stop.is_set()
    be._observers.stop_all()


def test_phone_prompt_ensures_active_observer_and_dedups_same_client_message_id(
    monkeypatch, tmp_path
):
    """When desktop is on another page / minimized / locked (no ObserveReader for translator),
    a phone nexus.prompt immediately delivers, revives/activates an ObserveReader for
    mobile-phone-1, and suppresses any duplicate prompt with the same clientMessageId."""
    be = _make_backend(monkeypatch, tmp_path, max_readers=4)
    gw = "http://127.0.0.1:4100"
    gen = be._session_source_generation
    bound_calls: list[dict] = []

    class _FakeBound:
        async def prompt(self, message, *, client_message_id, model_selection=None, **kwargs):
            bound_calls.append({"message": message, "client_message_id": client_message_id})
            return {
                "disposition": "acknowledged",
                "sessionId": "s_coordinator",
                "clientMessageId": client_message_id,
                "receipt": {
                    "commandId": "cmd_1",
                    "clientMessageId": client_message_id,
                    "sessionId": "s_coordinator",
                    "state": "queued",
                    "revision": 1,
                    "seq": 1,
                },
            }

    class _FakeSessions:
        source_generation = gen

        def bind(self, **kwargs):
            return _FakeBound()

    fake_client = SimpleNamespace(configured_gateway=gw, sessions=_FakeSessions())

    async def _fake_nexus():
        return fake_client

    monkeypatch.setattr(be, "_nexus", _fake_nexus)
    monkeypatch.setattr(be, "_require_portable_session_write_auth", lambda _gw: None)
    monkeypatch.setattr(be, "_note_message_for_questions", lambda *a, **k: None)

    created_readers: list[observe.ObserveReader] = []

    async def _fake_session_reader(
        name, expected_session_id, expected_agent_id, *, expected_gateway_url=None, expected_node=None
    ):
        r = be._observers.ensure(
            expected_gateway_url or gw,
            {"Authorization": "Bearer tok"},
            name,
            expected_session_id=expected_session_id,
            expected_agent_id=expected_agent_id,
        )
        r.mark_parked()
        created_readers.append(r)
        return r

    monkeypatch.setattr(be, "_session_reader", _fake_session_reader)

    async def scenario():
        app_handle = SimpleNamespace(emit=lambda *a, **k: None)
        args = NexusPromptArgs(
            name="coordinator",
            agentId="a_coordinator",
            sessionId="s_coordinator",
            expectedGatewayUrl=gw,
            message="hello from phone",
            clientMessageId="lens:nexus:coordinator:phone:abc123",
        )
        # First send succeeds even with zero desktop tabs open on manager.
        first = await be.prompt(args, app_handle)
        assert first.disposition == "acknowledged"
        assert len(bound_calls) == 1

        # Let background observer ensure run.
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        reader = be._observers.lookup(gw, "a_coordinator", "s_coordinator")
        assert reader is not None
        assert not reader.parked
        assert not reader.is_evictable()

        # Even before phone's observe_tail establishes its host-scoped claim,
        # desktop park/stop cannot kill the freshly sent reader during send grace.
        await be.observe_park(
            NexusObserveArgs(
                name="coordinator",
                agentId="a_coordinator",
                sessionId="s_coordinator",
                gateway=gw,
                sourceGeneration=gen,
                observerEpoch=1,
                observerClientId="desktop-1",
            ),
            app_handle,
        )
        await be.observe_stop(
            NexusObserveArgs(
                name="coordinator",
                agentId="a_coordinator",
                sessionId="s_coordinator",
                gateway=gw,
                sourceGeneration=gen,
                observerEpoch=1,
                observerClientId="desktop-1",
            ),
            app_handle,
        )
        assert be._observers.lookup(gw, "a_coordinator", "s_coordinator") is reader
        assert not reader.parked
        assert not reader._stop.is_set()

        # Once send grace expires and no active clients remain, the reader can be parked/evicted (no leak).
        reader._send_grace_until = 0.0
        assert reader.mark_parked(client_id="desktop-1")
        assert reader.is_evictable()

        # Duplicate send with the exact same clientMessageId NEVER produces a second delivery.
        second = await be.prompt(args, app_handle)
        assert second.disposition == "ack_pending_uncertain"
        assert len(bound_calls) == 1

        # Genuine retry with a fresh clientMessageId (after delivery check proved absent) dispatches cleanly once.
        retry_args = args.model_copy(update={"client_message_id": "lens:nexus:coordinator:phone:retry-2"})
        third = await be.prompt(retry_args, app_handle)
        assert third.disposition == "acknowledged"
        assert len(bound_calls) == 2

    asyncio.run(scenario())
    be._observers.stop_all()
