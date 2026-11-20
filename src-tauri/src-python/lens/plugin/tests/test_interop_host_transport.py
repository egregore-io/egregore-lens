"""Actual portal, command registry, scheduler, and transport compactor gates."""
import asyncio
from concurrent.futures import ThreadPoolExecutor

from anyio.from_thread import start_blocking_portal
import pytest

from lens import electron_bridge as bridge
from lens.plugin.interop import InteropBroker, InteropError
from lens.plugin.interop_commands import Begin, Catalog, InteropService, InvokeRequest, OwnerInvocation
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


@pytest.mark.parametrize("handler", ["backend", "frontend"])
def test_begin_reply_preflight_rejects_before_admission_or_effect(broker, monkeypatch, handler):
    calls = []
    if handler == "backend":
        async def run_handler(args, ctx):
            calls.append(args)
            return "done"
        tokens = ready(broker, run_handler)
    else:
        broker.install(manifest("test.provider", provider=True, handler="frontend"), "provider-install")
        broker.bind_frontend("test.provider", [("test.values", 1, "read")])
        broker.activate("test.provider")
        broker.activate("test.caller")
        tokens = broker.bootstrap()["plugins"]
    grant(broker)
    service = service_for(broker, monkeypatch)
    monkeypatch.setattr(bridge, "MAX_BRIDGE_STRING_CHARS", 32)
    async def run():
        reply = await service.interop_begin(Begin(callerLease=tokens["test.caller"]["callerLease"], request=InvokeRequest(**request())))
        await asyncio.sleep(0)
        assert calls == []
        assert broker.invocations == {}
        assert reply == {"ok": False, "error": {"code": "transport_limit", "outcomeUnknown": False}}
    asyncio.run(run())


def test_frontend_dispatch_preflight_rejects_before_claiming_execution(broker, monkeypatch):
    operation = "r" * 120
    caller = manifest("test.caller")
    caller["interop"]["dependencies"][0]["operations"] = [operation]
    provider = manifest("test.provider", provider=True, handler="frontend")
    provider["interop"]["exports"][0]["operations"][0]["id"] = operation
    broker.install(caller, "caller-install")
    broker.install(provider, "provider-install")
    broker.bind_frontend("test.provider", [("test.values", 1, operation)])
    broker.activate("test.provider")
    broker.activate("test.caller")
    broker.set_decision("test.caller", "test.provider", "test.values", 1, operation, "allow")
    tokens = broker.bootstrap()["plugins"]
    service = service_for(broker, monkeypatch)
    monkeypatch.setattr(bridge, "MAX_BRIDGE_STRING_CHARS", 100)
    async def run():
        caller_lease = tokens["test.caller"]["callerLease"]
        invocation = broker.begin(caller_lease, request(operation=operation))
        reply = await service.interop_dispatch(OwnerInvocation(ownerLease=tokens["test.provider"]["ownerLease"], invocationId=invocation))
        assert reply == {"ok": False, "error": {"code": "transport_limit", "outcomeUnknown": False}}
        assert not broker.invocations[invocation].dispatched
        assert not broker.invocations[invocation].frontend_running
        with pytest.raises(InteropError, match="transport_limit"):
            broker.poll_result(caller_lease, invocation)
        assert invocation not in broker.invocations
    asyncio.run(run())


def test_post_effect_response_failure_reports_outcome_unknown(broker, monkeypatch):
    # A host-configuration change during an already-dispatched handler must
    # never turn a post-effect failure into an apparent safe-to-retry denial.
    async def handler(args, ctx):
        monkeypatch.setattr(bridge, "MAX_BRIDGE_STRING_CHARS", 4)
        return "too-long-now"
    caller = ready(broker, handler)["test.caller"]["callerLease"]
    grant(broker)
    async def run():
        invocation = broker.begin(caller, request())
        await asyncio.sleep(0)
        with pytest.raises(InteropError) as err:
            broker.poll_result(caller, invocation)
        assert err.value.code == "transport_limit"
        assert err.value.outcome_unknown
    asyncio.run(run())
