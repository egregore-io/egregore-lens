"""Actual portal, command registry, scheduler, and transport compactor gates."""
import asyncio
from concurrent.futures import ThreadPoolExecutor

from anyio.from_thread import start_blocking_portal
import pytest

from lens import electron_bridge as bridge
from lens.plugin.interop import InteropBroker, InteropError
from lens.plugin.interop_commands import Catalog, InteropService
from lens.plugin.tests.test_interop import grant, manifest, ready, request
from lens.runtime.command import _REGISTRY, _ipc_wrap


@pytest.fixture
def broker(tmp_path):
    b = InteropBroker(tmp_path / "host.sqlite3")
    b.install(manifest("test.caller"), "caller-install")
    b.install(manifest("test.provider", provider=True), "provider-install")
    yield b
    b.close()


def service_for(broker, monkeypatch):
    service = InteropService(broker)
    for name, declaration in vars(type(service)).items():
        if getattr(declaration, "_command", False):
            method = getattr(service, name)
            wire = f"plugins.{name}"
            monkeypatch.setitem(_REGISTRY, wire, _ipc_wrap(wire, method))
    return service


def test_main_thread_constructed_store_works_on_tauri_portal(broker):
    service = InteropService(broker)
    body = Catalog(managementLease=broker.management_lease)
    with start_blocking_portal("asyncio") as portal:
        result = portal.call(service.interop_catalog, body)
    assert result["ok"]
    assert len(result["value"]["items"]) == 2


def test_store_transactions_are_serialized_across_host_threads(broker):
    identity = broker.installed["test.caller"].identity
    def decisions():
        for _ in range(20):
            broker.store.discovery(identity, "allow")
            assert broker.store.discovery(identity) == "allow"
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lambda _: decisions(), range(2)))


def test_four_electron_result_polls_do_not_starve_completion_or_revoke(broker, monkeypatch):
    broker.install(manifest("test.provider", provider=True, handler="frontend"), "provider-install")
    broker.bind_frontend("test.provider", [("test.values", 1, "read")])
    broker.activate("test.provider")
    broker.activate("test.caller")
    tokens = broker.bootstrap()["plugins"]
    caller, owner = tokens["test.caller"]["callerLease"], tokens["test.provider"]["ownerLease"]
    grant(broker)
    service_for(broker, monkeypatch)
    replies = []
    monkeypatch.setattr(bridge, "write_line", replies.append)
    async def run():
        broker.deadline_seconds = .15
        ids = [broker.begin(caller, request()) for _ in range(4)]
        for invocation in ids:
            broker.dispatch_frontend(owner, invocation)
        scheduler = bridge.InvokeScheduler(bridge.ElectronAppHandle(), max_concurrency=4, timeout_seconds=1)
        for index, invocation in enumerate(ids):
            scheduler.submit({"id": f"poll{index}", "command": "plugins.interop_result", "args": {"callerLease": caller, "invocationId": invocation}})
        scheduler.submit({"id": "complete", "command": "plugins.interop_complete", "args": {"ownerLease": owner, "invocationId": ids[0], "value": "done"}})
        scheduler.submit({"id": "cancel", "command": "plugins.interop_cancel", "args": {"callerLease": caller, "invocationId": ids[1]}})
        scheduler.submit({"id": "revoke", "command": "plugins.interop_set_decision", "args": {
            "managementLease": broker.management_lease, "callerPluginId": "test.caller", "pluginId": "test.provider",
            "contract": "test.values", "version": 1, "operation": "read", "decision": "revoke"}})
        await asyncio.wait_for(scheduler._queue.join(), .5)
        await scheduler.close()
        polls = [item for item in replies if str(item["id"]).startswith("poll")]
        assert all(item["result"] == {"ok": True, "value": {"state": "pending", "retryAfterMs": 50}} for item in polls)
        assert all(item["result"]["ok"] for item in replies if item["id"] in ("complete", "cancel", "revoke"))
        for invocation in ids[1:]:
            with pytest.raises(InteropError):
                broker.complete_frontend(owner, invocation, None, failed=True)
    asyncio.run(run())


@pytest.mark.parametrize("length,allowed", [(2000, True), (2001, False)])
def test_result_is_exact_through_real_electron_compactor(broker, monkeypatch, length, allowed):
    provider = manifest("test.provider", provider=True)
    provider["interop"]["exports"][0]["operations"][0]["outputSchema"] = {"type": "array", "items": {"type": "integer"}}
    broker.install(provider, "provider-install")
    tokens = ready(broker, lambda args, ctx: list(range(length)))
    grant(broker)
    service_for(broker, monkeypatch)
    async def run():
        caller = tokens["test.caller"]["callerLease"]
        invocation = broker.begin(caller, request())
        for _ in range(100):
            response = await bridge._invoke_response({"id": "result", "command": "plugins.interop_result", "args": {"callerLease": caller, "invocationId": invocation}}, bridge.ElectronAppHandle())
            reply = response["result"]
            if not reply["ok"] or reply["value"].get("state") != "pending":
                break
            await asyncio.sleep(.001)
        assert bridge.compact_for_bridge(response) == response
        if allowed:
            assert reply == {"ok": True, "value": {"state": "completed", "value": list(range(length))}}
        else:
            assert reply["error"]["code"] == "transport_limit"
    asyncio.run(run())


def test_request_transport_bounds_reject_before_handler(broker):
    calls = []
    provider = manifest("test.provider", provider=True)
    provider["interop"]["exports"][0]["operations"][0]["inputSchema"] = {"type": "object"}
    broker.install(provider, "provider-install")
    caller = ready(broker, lambda args, ctx: calls.append(args))["test.caller"]["callerLease"]
    grant(broker)
    async def run():
        for args in ({"items": [0] * 2001}, {"value": [[[[[[[[[[[[[[[[[[[[[[0]]]]]]]]]]]]]]]]]]]]]]}):
            with pytest.raises(InteropError, match="transport_limit"):
                broker.begin(caller, request(args=args))
        assert calls == []
    asyncio.run(run())


def test_management_envelope_never_succeeds_after_compaction(broker, monkeypatch):
    # Use the real output guard with a tighter environment-equivalent setting;
    # rejection must be explicit, not a successful but altered catalog.
    monkeypatch.setattr(bridge, "MAX_BRIDGE_DEPTH", 4)
    service = service_for(broker, monkeypatch)
    reply = asyncio.run(service.interop_catalog(Catalog(managementLease=broker.management_lease)))
    envelope = {"type": "response", "id": "catalog", "ok": True, "result": reply}
    assert bridge.compact_for_bridge(envelope) == envelope
    assert reply["error"]["code"] == "transport_limit"
