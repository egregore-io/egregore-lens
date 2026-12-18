"""Real host authority tests; no renderer-selected caller identity."""
import asyncio
from copy import deepcopy
import importlib.util

import pytest


def manifest(plugin_id, *, provider=False, handler="backend"):
    op = {"id": "read", "title": "Read", "description": "Read a value",
          "effect": "read", "permission": {"title": "Read", "description": "Read values"},
          "handler": handler,
          "inputSchema": {"type": "object", "properties": {"value": {"type": "string"}},
                          "required": ["value"], "additionalProperties": False},
          "outputSchema": {"type": "string"}}
    return {"id": plugin_id, "name": plugin_id, "version": "1.0.0",
            "capabilities": ["plugins:discover", "plugins:invoke"],
            "interop": {"exports": [{"contractId": "test.values", "majorVersion": 1,
                                       "title": "Values", "operations": [op]}] if provider else [],
                        "dependencies": [] if provider else [{"pluginId": "test.provider",
                            "contractId": "test.values", "majorVersion": 1,
                            "feature": "Read value", "reason": "Display values", "required": False,
                            "operations": ["read"]}]}}


def test_host_authority_module_exists():
    assert importlib.util.find_spec("lens.plugin.interop") is not None


@pytest.fixture
def broker(tmp_path):
    from lens.plugin.interop import InteropBroker
    b = InteropBroker(tmp_path / "interop.sqlite3")
    b.install(manifest("test.caller"), "caller-install")
    b.install(manifest("test.provider", provider=True), "provider-install")
    yield b
    b.close()


def request(**overrides):
    return {"pluginId": "test.provider", "contract": "test.values", "version": 1,
            "operation": "read", "args": {"value": "hello"}, **overrides}


def grant(b):
    b.set_decision("test.caller", "test.provider", "test.values", 1, "read", "allow")


def ready(b, fn=None):
    b.bind_backend("test.provider", "test.values", 1, "read", fn or (lambda value, ctx: value["value"]))
    b.activate("test.provider")
    b.activate("test.caller")
    return b.bootstrap()["plugins"]


def test_discover_requires_separate_approval_and_exposes_unavailable(broker):
    tokens = ready(broker)
    lease = tokens["test.caller"]["callerLease"]
    from lens.plugin.interop import InteropError
    with pytest.raises(InteropError, match="discovery_denied"):
        broker.list_plugins(lease)
    broker.set_discovery("test.caller", "allow")
    broker.set_unavailable("test.provider", "disabled")
    rows = broker.list_plugins(lease)
    assert next(row for row in rows if row["pluginId"] == "test.provider")["status"] == "disabled"
    assert "Lease" not in str(rows) and "management" not in str(rows)


@pytest.mark.parametrize("change,code", [({}, "denied"), ({"operation": "other"}, "undeclared"),
    ({"version": 2}, "undeclared"), ({"args": {"value": 3}}, "invalid_input"),
    ({"callerId": "test.provider"}, "invalid_request")])
def test_reject_before_handler(broker, change, code):
    from lens.plugin.interop import InteropError
    calls = []
    tokens = ready(broker, lambda value, ctx: calls.append(value))
    if change:
        grant(broker)
    async def run():
        with pytest.raises(InteropError, match=code):
            await broker.invoke(tokens["test.caller"]["callerLease"], request(**change))
    asyncio.run(run())
    assert calls == []


def test_granted_backend_invokes_and_spoof_lease_rejected(broker):
    from lens.plugin.interop import InteropError
    tokens = ready(broker)
    grant(broker)
    async def run():
        assert await broker.invoke(tokens["test.caller"]["callerLease"], request()) == "hello"
        with pytest.raises(InteropError, match="invalid_lease"):
            await broker.invoke("test.caller", request())
    asyncio.run(run())


def test_revoke_held_backend_result_never_discloses(broker):
    from lens.plugin.interop import InteropError
    async def run():
        started, finish = asyncio.Event(), asyncio.Event()
        async def handler(value, ctx):
            started.set()
            await finish.wait()
            return "secret"
        lease = ready(broker, handler)["test.caller"]["callerLease"]
        grant(broker)
        pending = asyncio.create_task(broker.invoke(lease, request()))
        await started.wait()
        broker.set_decision("test.caller", "test.provider", "test.values", 1, "read", "revoke")
        finish.set()
        with pytest.raises(InteropError, match="revoked"):
            await pending
    asyncio.run(run())


def test_frontend_dispatch_completion_and_result_have_distinct_owners(broker):
    from lens.plugin.interop import InteropError
    broker.install(manifest("test.provider", provider=True, handler="frontend"), "provider-install")
    broker.activate("test.caller")
    broker.bind_frontend("test.provider", [("test.values", 1, "read")])
    broker.activate("test.provider")
    tokens = broker.bootstrap()["plugins"]
    caller, owner = tokens["test.caller"]["callerLease"], tokens["test.provider"]["ownerLease"]
    grant(broker)
    async def run():
        invocation = broker.begin(caller, request())
        with pytest.raises(InteropError, match="wrong_owner"):
            broker.dispatch_frontend(tokens["test.caller"]["ownerLease"], invocation)
        assert broker.dispatch_frontend(owner, invocation)["args"] == {"value": "hello"}
        with pytest.raises(InteropError, match="wrong_owner"):
            broker.complete_frontend(caller, invocation, "forged")
        broker.complete_frontend(owner, invocation, "real")
        assert await broker.result(caller, invocation) == "real"
        with pytest.raises(InteropError, match="unknown_invocation"):
            await broker.result(caller, invocation)
    asyncio.run(run())


def test_frontend_revoke_between_begin_dispatch_and_completion(broker):
    from lens.plugin.interop import InteropError
    broker.install(manifest("test.provider", provider=True, handler="frontend"), "provider-install")
    broker.bind_frontend("test.provider", [("test.values", 1, "read")])
    broker.activate("test.provider")
    broker.activate("test.caller")
    tokens = broker.bootstrap()["plugins"]
    caller, owner = tokens["test.caller"]["callerLease"], tokens["test.provider"]["ownerLease"]
    async def run():
        for dispatched in (False, True):
            grant(broker)
            invocation = broker.begin(caller, request())
            if dispatched:
                broker.dispatch_frontend(owner, invocation)
            broker.set_decision("test.caller", "test.provider", "test.values", 1, "read", "revoke")
            with pytest.raises(InteropError):
                if dispatched:
                    broker.complete_frontend(owner, invocation, "secret")
                else:
                    broker.dispatch_frontend(owner, invocation)
            with pytest.raises(InteropError, match="revoked"):
                await broker.result(caller, invocation)
    asyncio.run(run())


def test_install_identity_restart_and_access_change_invalidates(tmp_path):
    from lens.plugin.interop import InteropBroker, InteropError
    db = tmp_path / "interop.sqlite3"
    b = InteropBroker(db)
    b.install(manifest("test.caller"), "caller-install")
    b.install(manifest("test.provider", provider=True), "provider-install")
    identity = b.catalog()[1]["installationId"]
    ready(b)
    grant(b)
    b.close()
    b = InteropBroker(db)
    b.install(manifest("test.caller"), "caller-install")
    b.install(manifest("test.provider", provider=True), "provider-install")
    assert b.catalog()[1]["installationId"] == identity
    tokens = ready(b)
    assert asyncio.run(b.invoke(tokens["test.caller"]["callerLease"], request())) == "hello"
    changed = manifest("test.provider", provider=True)
    changed["interop"]["exports"][0]["operations"][0]["effect"] = "execute"
    b.install(changed, "provider-install")
    tokens = ready(b)
    with pytest.raises(InteropError, match="denied"):
        asyncio.run(b.invoke(tokens["test.caller"]["callerLease"], request()))
    b.close()


def test_group_grant_is_expanded_no_unknown_operation_grandfathering(broker):
    from lens.plugin.interop import InteropError
    ready(broker)
    broker.set_contract_decision("test.caller", "test.provider", "test.values", 1, "allow")
    provider = manifest("test.provider", provider=True)
    op = deepcopy(provider["interop"]["exports"][0]["operations"][0])
    op["id"] = "new"
    provider["interop"]["exports"][0]["operations"].append(op)
    caller = manifest("test.caller")
    caller["interop"]["dependencies"][0]["operations"].append("new")
    broker.install(provider, "provider-install")
    broker.install(caller, "caller-install")
    broker.bind_backend("test.provider", "test.values", 1, "new", lambda args, ctx: "new")
    tokens = ready(broker)
    with pytest.raises(InteropError, match="denied"):
        asyncio.run(broker.invoke(tokens["test.caller"]["callerLease"], request(operation="new")))


def test_registration_gaps_and_undeclared_bind_fail(broker):
    from lens.plugin.interop import InteropError
    with pytest.raises(InteropError, match="registration_gap"):
        broker.activate("test.provider")
    with pytest.raises(InteropError, match="undeclared"):
        broker.bind_backend("test.provider", "test.values", 1, "other", lambda a, c: None)


def test_cancel_timeout_capacity_and_retirement_are_bounded(broker):
    from lens.plugin.interop import InteropError
    async def run():
        finished, started = asyncio.Event(), asyncio.Event()
        contexts = []
        async def handler(args, ctx):
            contexts.append(ctx)
            started.set()
            await finished.wait()
            return "late"
        broker.per_caller_limit = 1
        broker.deadline_seconds = 0.03
        lease = ready(broker, handler)["test.caller"]["callerLease"]
        grant(broker)
        invocation = broker.begin(lease, request())
        await started.wait()
        with pytest.raises(InteropError, match="capacity"):
            broker.begin(lease, request())
        with pytest.raises(InteropError, match="timeout"):
            await broker.result(lease, invocation)
        assert contexts[0].cancelled.is_set()
        # Timed-out still-running work retains capacity; cooperative, no force join.
        with pytest.raises(InteropError, match="capacity"):
            broker.begin(lease, request())
        finished.set()
        await asyncio.sleep(0.01)
        invocation = broker.begin(lease, request())
        broker.cancel(lease, invocation)
        with pytest.raises(InteropError, match="cancelled"):
            await broker.result(lease, invocation)
        broker.retire("test.provider")
        with pytest.raises(InteropError, match="unavailable"):
            broker.begin(lease, request())
    asyncio.run(run())


def test_payload_and_aggregate_bounds(broker):
    from lens.plugin.interop import InteropError
    lease = ready(broker)["test.caller"]["callerLease"]
    grant(broker)
    async def run():
        with pytest.raises(InteropError, match="invalid_input"):
            broker.begin(lease, request(args={"value": float("nan")}))
        with pytest.raises(InteropError, match="payload_too_large"):
            broker.begin(lease, request(args={"value": "a" * 70000}))
        broker.aggregate_byte_limit = 1
        with pytest.raises(InteropError, match="capacity"):
            broker.begin(lease, request())
    asyncio.run(run())


def test_host_export_and_loader_attach_real_command_wires(tmp_path, monkeypatch):
    import json
    from lens.plugin.loader import load_bundled_plugins
    from lens.runtime.command import _REGISTRY, dispatch as host_dispatch
    from lens.plugin import interop_commands
    monkeypatch.setattr(interop_commands, "_DEFAULT", None)
    async def dispatch(name, args):
        return await host_dispatch(name, args.get("body", args), None)
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "data"))
    for wire in list(_REGISTRY):
        if wire.startswith("plugins."):
            monkeypatch.delitem(_REGISTRY, wire)
    root = tmp_path / "plugins"
    caller_dir, provider_dir = root / "test.caller", root / "test.provider"
    caller_dir.mkdir(parents=True)
    provider_dir.mkdir()
    (caller_dir / "lens-plugin.json").write_text(json.dumps(manifest("test.caller")))
    p = manifest("test.provider", provider=True)
    p["backend"] = {"kind": "python", "module": "interop_dummy_backend"}
    (provider_dir / "lens-plugin.json").write_text(json.dumps(p))
    (provider_dir / "interop_dummy_backend.py").write_text(
        'def register(host):\n    host.export_operation("test.values", 1, "read", lambda args, ctx: args["value"])\n')
    registry = load_bundled_plugins(root)
    assert registry.get("test.provider").ok
    assert registry.interop is not None
    expected = {"bootstrap", "catalog", "set_discovery", "set_decision", "decisions", "bind_frontend", "activate",
                "list", "begin", "dispatch", "complete", "result", "cancel", "status"}
    assert {f"plugins.interop_{name}" for name in expected} <= set(_REGISTRY)
    async def run():
        bootstrap = await dispatch("plugins.interop_bootstrap", {})
        assert bootstrap["ok"]
        private = bootstrap["value"]
        caller = private["plugins"]["test.caller"]["callerLease"]
        management = private["managementLease"]
        bad = await dispatch("plugins.interop_set_discovery", {"body": {"managementLease": caller, "callerPluginId": "test.caller", "decision": "allow"}})
        assert bad["error"]["code"] == "invalid_lease"
        decision = {"managementLease": management, "callerPluginId": "test.caller", **request(), "decision": "allow"}
        decision.pop("args")
        assert (await dispatch("plugins.interop_set_decision", {"body": decision}))["ok"]
        started = await dispatch("plugins.interop_begin", {"body": {"callerLease": caller, "request": request()}})
        assert started["ok"]
        for _ in range(100):
            result = await dispatch("plugins.interop_result", {"body": {"callerLease": caller, "invocationId": started["value"]["invocationId"]}})
            if not result["ok"] or result["value"]["state"] == "completed":
                break
            await asyncio.sleep(.001)
        assert result == {"ok": True, "value": {"state": "completed", "value": "hello"}}
    asyncio.run(run())
    registry.interop.close()


def test_valid_failed_and_frontend_only_manifests_still_in_catalog(tmp_path):
    import json
    from lens.plugin.interop import InteropBroker
    from lens.plugin.loader import load_bundled_plugins
    root = tmp_path / "plugins"
    for name, handler in [("test.failed", "backend"), ("test.frontend", "frontend")]:
        folder = root / name
        folder.mkdir(parents=True)
        (folder / "lens-plugin.json").write_text(json.dumps(manifest(name, provider=True, handler=handler)))
    b = InteropBroker(tmp_path / "data.sqlite3")
    registry = load_bundled_plugins(root, interop=b)
    assert not registry.get("test.failed").ok
    assert registry.get("test.frontend").ok
    assert {item["pluginId"]: item["status"] for item in b.catalog()} == {"test.failed": "failed", "test.frontend": "inactive"}
    b.close()


def test_catalog_page_has_bounded_results_and_discovery_state(broker):
    page = broker.catalog_page(None)
    assert len(page["items"]) == 2
    assert page["nextCursor"] is None
    assert page["items"][0]["discoveryDecision"] == "pending"


def test_failed_plugin_cannot_be_activated_by_owner(broker):
    from lens.plugin.interop import InteropError
    broker.set_unavailable("test.caller", "failed")
    with pytest.raises(InteropError, match="unavailable"):
        broker.activate("test.caller")


def test_frontend_error_is_sanitized_and_result_checked_again_after_complete(broker):
    from lens.plugin.interop import InteropError
    broker.install(manifest("test.provider", provider=True, handler="frontend"), "provider-install")
    broker.bind_frontend("test.provider", [("test.values", 1, "read")])
    broker.activate("test.provider")
    broker.activate("test.caller")
    tokens = broker.bootstrap()["plugins"]
    caller, owner = tokens["test.caller"]["callerLease"], tokens["test.provider"]["ownerLease"]
    async def run():
        grant(broker)
        invocation = broker.begin(caller, request())
        broker.dispatch_frontend(owner, invocation)
        broker.complete_frontend(owner, invocation, "secret", failed=True)
        with pytest.raises(InteropError, match="handler_failed"):
            await broker.result(caller, invocation)
        invocation = broker.begin(caller, request())
        broker.dispatch_frontend(owner, invocation)
        broker.complete_frontend(owner, invocation, "secret")
        broker.set_decision("test.caller", "test.provider", "test.values", 1, "read", "revoke")
        with pytest.raises(InteropError, match="revoked"):
            await broker.result(caller, invocation)
    asyncio.run(run())


def test_result_can_only_have_one_waiter(broker):
    from lens.plugin.interop import InteropError
    async def run():
        finish = asyncio.Event()
        async def handler(args, ctx):
            await finish.wait()
            return "once"
        lease = ready(broker, handler)["test.caller"]["callerLease"]
        grant(broker)
        invocation = broker.begin(lease, request())
        first = asyncio.create_task(broker.result(lease, invocation))
        await asyncio.sleep(0)
        second = asyncio.create_task(broker.result(lease, invocation))
        await asyncio.sleep(0)
        finish.set()
        assert await first == "once"
        with pytest.raises(InteropError, match="already_waiting"):
            await second
    asyncio.run(run())


def test_replacement_retires_old_lease_and_grants(broker):
    from lens.plugin.interop import InteropError
    tokens = ready(broker)
    grant(broker)
    identity = broker.catalog()[1]["installationId"]
    broker.retire("test.provider")
    broker.install(manifest("test.provider", provider=True), "provider-install")
    assert broker.catalog()[1]["installationId"] != identity
    ready(broker)
    with pytest.raises(InteropError, match="denied"):
        asyncio.run(broker.invoke(tokens["test.caller"]["callerLease"], request()))
    broker.install(manifest("test.caller"), "replacement-caller-install")
    broker.activate("test.caller")
    with pytest.raises(InteropError, match="invalid_lease"):
        asyncio.run(broker.invoke(tokens["test.caller"]["callerLease"], request()))


@pytest.mark.parametrize("result,code", [(3, "invalid_output"), ("x" * 70000, "payload_too_large")])
def test_backend_output_validation(broker, result, code):
    from lens.plugin.interop import InteropError
    tokens = ready(broker, lambda args, ctx: result)
    grant(broker)
    with pytest.raises(InteropError, match=code):
        asyncio.run(broker.invoke(tokens["test.caller"]["callerLease"], request()))


def test_exception_text_never_crosses_public_boundary(broker):
    from lens.plugin.interop import InteropError
    def explode(args, ctx):
        raise RuntimeError("secret-token-and-private-path")
    tokens = ready(broker, explode)
    grant(broker)
    with pytest.raises(InteropError) as error:
        asyncio.run(broker.invoke(tokens["test.caller"]["callerLease"], request()))
    assert str(error.value) == "handler_failed"
    assert error.value.outcome_unknown


def test_unrelated_version_or_operation_addition_preserves_existing_grant(broker):
    tokens = ready(broker)
    grant(broker)
    provider = manifest("test.provider", provider=True)
    provider["version"] = "2.0.0"
    provider["interop"]["exports"][0]["title"] = "Renamed display title"
    broker.install(provider, "provider-install")
    ready(broker)
    assert asyncio.run(broker.invoke(tokens["test.caller"]["callerLease"], request())) == "hello"


def test_catalog_pagination_and_bootstrap_bounds(broker):
    import json
    from lens.plugin.interop import InteropError
    broker.metadata_byte_limit = 700
    first = broker.catalog_page(None)
    assert first["nextCursor"] == "1"
    second = broker.catalog_page(first["nextCursor"])
    assert second["nextCursor"] is None
    assert len(json.dumps(first).encode()) < 1100
    with pytest.raises(InteropError, match="invalid_cursor"):
        broker.catalog_page("NaN")
    broker.installation_limit = 2
    with pytest.raises(InteropError, match="capacity"):
        broker.install(manifest("test.third"), "third-install")


def test_selected_provider_dependency_and_missing_capability(broker):
    from lens.plugin.interop import InteropError
    caller = manifest("test.caller")
    dep = caller["interop"]["dependencies"][0]
    del dep["pluginId"]
    dep["provider"] = "select"
    broker.install(caller, "caller-install")
    tokens = ready(broker)
    grant(broker)
    assert asyncio.run(broker.invoke(tokens["test.caller"]["callerLease"], request())) == "hello"
    caller["capabilities"] = []
    broker.install(caller, "caller-install")
    broker.activate("test.caller")
    tokens = broker.bootstrap()["plugins"]
    with pytest.raises(InteropError, match="missing_capability"):
        asyncio.run(broker.invoke(tokens["test.caller"]["callerLease"], request()))


def test_global_capacity_across_callers_and_cancel_before_dispatch(broker):
    from lens.plugin.interop import InteropError
    async def run():
        calls = []
        tokens = ready(broker, lambda args, ctx: calls.append(args))
        grant(broker)
        broker.install(manifest("test.other"), "other")
        broker.activate("test.other")
        broker.set_decision("test.other", "test.provider", "test.values", 1, "read", "allow")
        other = broker.bootstrap()["plugins"]["test.other"]["callerLease"]
        broker.global_limit = 1
        lease = tokens["test.caller"]["callerLease"]
        invocation = broker.begin(lease, request())
        with pytest.raises(InteropError, match="capacity"):
            broker.begin(other, request())
        broker.cancel(lease, invocation)
        with pytest.raises(InteropError, match="cancelled"):
            await broker.result(lease, invocation)
        await asyncio.sleep(0)
        assert calls == []
    asyncio.run(run())


@pytest.mark.parametrize("cause", ["cancel", "timeout", "retire"])
def test_frontend_running_capacity_retained_until_provider_settles(broker, cause):
    from lens.plugin.interop import InteropError
    broker.install(manifest("test.provider", provider=True, handler="frontend"), "provider-install")
    broker.bind_frontend("test.provider", [("test.values", 1, "read")])
    broker.activate("test.provider")
    broker.activate("test.caller")
    tokens = broker.bootstrap()["plugins"]
    caller, owner = tokens["test.caller"]["callerLease"], tokens["test.provider"]["ownerLease"]
    broker.per_caller_limit = 1
    broker.deadline_seconds = .02
    grant(broker)
    async def run():
        invocation = broker.begin(caller, request())
        assert broker.dispatch_frontend(owner, invocation)["callerPluginId"] == "test.caller"
        if cause == "cancel":
            broker.cancel(caller, invocation)
        elif cause == "retire":
            broker.retire("test.provider")
        with pytest.raises(InteropError):
            await broker.result(caller, invocation)
        assert invocation in broker.invocations
        assert broker.status(owner, invocation)["cancelled"]
        if cause != "retire":
            with pytest.raises(InteropError, match="capacity"):
                broker.begin(caller, request())
        with pytest.raises(InteropError):
            broker.complete_frontend(owner, invocation, "never disclose")
        assert invocation not in broker.invocations
    asyncio.run(run())


def test_management_distinguishes_pending_explicit_deny_and_revoke(broker):
    assert broker.decisions("test.caller", "test.provider")[0]["decision"] == "pending"
    for decision in ("deny", "allow", "revoke"):
        broker.set_decision("test.caller", "test.provider", "test.values", 1, "read", decision)
        assert broker.decisions("test.caller", "test.provider")[0]["decision"] == decision
    changed = manifest("test.provider", provider=True)
    changed["interop"]["exports"][0]["operations"][0]["permission"]["description"] = "Changed access description"
    broker.install(changed, "provider-install")
    assert broker.decisions("test.caller", "test.provider")[0]["decision"] == "pending"


def test_loader_capacity_and_oversize_fail_only_one_plugin(tmp_path):
    import json
    from lens.plugin.interop import InteropBroker
    from lens.plugin.loader import load_bundled_plugins
    root = tmp_path / "plugins"
    for name in ("test.aoversize", "test.bvalid", "test.ccapacity"):
        raw = manifest(name)
        if name == "test.aoversize":
            raw["name"] = "x" * 300000
        folder = root / name
        folder.mkdir(parents=True)
        (folder / "lens-plugin.json").write_text(json.dumps(raw))
    b = InteropBroker(tmp_path / "store.sqlite3")
    b.installation_limit = 1
    registry = load_bundled_plugins(root, interop=b)
    assert not registry.get("test.aoversize").ok
    assert registry.get("test.bvalid").ok
    assert not registry.get("test.ccapacity").ok
    b.close()


def test_sync_handler_rechecks_abort_when_executor_queue_starts(broker):
    from concurrent.futures import ThreadPoolExecutor
    import threading
    from lens.plugin.interop import InteropError
    async def run():
        loop = asyncio.get_running_loop()
        loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
        hold, started = threading.Event(), threading.Event()
        def blocker():
            started.set()
            hold.wait(2)
        blocked = asyncio.create_task(asyncio.to_thread(blocker))
        while not started.is_set():
            await asyncio.sleep(0)
        calls = []
        lease = ready(broker, lambda args, ctx: calls.append(args))["test.caller"]["callerLease"]
        grant(broker)
        invocation = broker.begin(lease, request())
        await asyncio.sleep(0)
        broker.set_decision("test.caller", "test.provider", "test.values", 1, "read", "revoke")
        hold.set()
        await blocked
        with pytest.raises(InteropError, match="revoked"):
            await broker.result(lease, invocation)
        while invocation in broker.invocations:
            await asyncio.sleep(0)
        assert calls == []
    asyncio.run(run())


def test_non_ascii_leases_are_sanitized(broker):
    from lens.plugin.interop import InteropError
    from lens.plugin.interop_commands import InteropService, Discovery, ListPlugins
    service = InteropService(broker)
    async def run():
        assert (await service.interop_list(ListPlugins(callerLease="é")))["error"]["code"] == "invalid_lease"
        body = Discovery(managementLease="é", callerPluginId="test.caller", decision="allow")
        assert (await service.interop_set_discovery(body))["error"]["code"] == "invalid_lease"
    asyncio.run(run())
    tokens = ready(broker)
    grant(broker)
    async def owner():
        invocation = broker.begin(tokens["test.caller"]["callerLease"], request())
        with pytest.raises(InteropError, match="wrong_owner"):
            broker.status("é", invocation)
        broker.cancel(tokens["test.caller"]["callerLease"], invocation)
    asyncio.run(owner())


def test_frontend_failure_wire_projects_failed_and_recovers_after_fresh_bind(broker, monkeypatch):
    from lens.plugin.interop import InteropError
    from lens.plugin.interop_commands import InteropService
    from lens.runtime.command import _REGISTRY, _ipc_wrap, dispatch
    service = InteropService(broker)
    for name, declaration in vars(type(service)).items():
        if getattr(declaration, "_command", False):
            wire = f"plugins.{name}"
            monkeypatch.setitem(_REGISTRY, wire, _ipc_wrap(wire, getattr(service, name)))
    broker.install(manifest("test.provider", provider=True, handler="frontend"), "provider-install")
    broker.bind_frontend("test.provider", [("test.values", 1, "read")])
    broker.activate("test.provider")
    broker.activate("test.caller")
    tokens = broker.bootstrap()["plugins"]
    owner = tokens["test.provider"]["ownerLease"]
    caller = tokens["test.caller"]["callerLease"]
    grant(broker)
    async def run():
        invocation = broker.begin(caller, request())
        broker.dispatch_frontend(owner, invocation)
        reply = await dispatch("plugins.interop_deactivate", {"ownerLease": owner, "failed": True}, None)
        assert reply["ok"]
        assert broker.catalog()[1]["status"] == "failed"
        assert broker.status(owner, invocation)["cancelled"]
        with pytest.raises(InteropError, match="retired"):
            broker.poll_result(caller, invocation)
        with pytest.raises(InteropError, match="retired"):
            broker.complete_frontend(owner, invocation, "late")
        assert invocation not in broker.invocations
        assert (await dispatch("plugins.interop_activate", {"ownerLease": owner}, None))["error"]["code"] == "registration_gap"
        assert (await dispatch("plugins.interop_deactivate", {"ownerLease": owner}, None))["ok"]
        assert broker.catalog()[1]["status"] == "failed"
        assert (await dispatch("plugins.interop_bind_frontend", {"ownerLease": owner, "operations": [{"contract": "test.values", "version": 1, "operation": "read"}]}, None))["ok"]
        assert broker.catalog()[1]["status"] == "failed"
        assert (await dispatch("plugins.interop_activate", {"ownerLease": owner}, None))["ok"]
        assert broker.catalog()[1]["status"] == "active"
    asyncio.run(run())


def test_frontend_failure_without_exports_requires_fresh_empty_bind(broker, monkeypatch):
    from lens.plugin.interop_commands import InteropService
    from lens.runtime.command import _REGISTRY, _ipc_wrap, dispatch
    service = InteropService(broker)
    for name in ("interop_deactivate", "interop_bind_frontend", "interop_activate"):
        monkeypatch.setitem(_REGISTRY, f"plugins.{name}", _ipc_wrap(f"plugins.{name}", getattr(service, name)))
    broker.activate("test.caller")
    owner = broker.bootstrap()["plugins"]["test.caller"]["ownerLease"]
    async def run():
        assert (await dispatch("plugins.interop_deactivate", {"ownerLease": owner, "failed": True}, None))["ok"]
        assert broker.catalog()[0]["status"] == "failed"
        assert (await dispatch("plugins.interop_activate", {"ownerLease": owner}, None))["error"]["code"] == "registration_gap"
        assert (await dispatch("plugins.interop_bind_frontend", {"ownerLease": owner, "operations": []}, None))["ok"]
        assert (await dispatch("plugins.interop_activate", {"ownerLease": owner}, None))["ok"]
        assert broker.catalog()[0]["status"] == "active"
    asyncio.run(run())


def test_owner_deactivation_never_reactivates_backend_failure_and_failed_is_strict(broker, monkeypatch):
    from pydantic import ValidationError
    from lens.plugin.interop_commands import InteropService
    from lens.runtime.command import _REGISTRY, _ipc_wrap, dispatch
    service = InteropService(broker)
    for name in ("interop_deactivate", "interop_bind_frontend", "interop_activate"):
        monkeypatch.setitem(_REGISTRY, f"plugins.{name}", _ipc_wrap(f"plugins.{name}", getattr(service, name)))
    tokens = ready(broker)
    owner = tokens["test.provider"]["ownerLease"]
    async def run():
        for invalid in ("true", 1, None):
            with pytest.raises(ValidationError):
                await dispatch("plugins.interop_deactivate", {"ownerLease": owner, "failed": invalid}, None)
        assert broker.catalog()[1]["status"] == "active"
        bad = await dispatch("plugins.interop_deactivate", {"ownerLease": tokens["test.caller"]["callerLease"]}, None)
        assert bad["error"]["code"] == "invalid_lease"
        broker.set_unavailable("test.provider", "failed")
        assert (await dispatch("plugins.interop_deactivate", {"ownerLease": owner}, None))["ok"]
        assert broker.catalog()[1]["status"] == "failed"
        assert (await dispatch("plugins.interop_bind_frontend", {"ownerLease": owner, "operations": []}, None))["ok"]
        assert (await dispatch("plugins.interop_activate", {"ownerLease": owner}, None))["error"]["code"] == "unavailable"
        assert (await dispatch("plugins.interop_deactivate", {"ownerLease": owner, "failed": True}, None))["ok"]
        assert (await dispatch("plugins.interop_activate", {"ownerLease": owner}, None))["error"]["code"] == "unavailable"
    asyncio.run(run())


def test_bundled_plugin_grants_auto_derive_from_manifests_across_releases(tmp_path):
    import json
    from lens.plugin.interop import InteropBroker, InteropError
    from lens.plugin.loader import load_bundled_plugins

    def write_release(root, *, extra_prop: bool = False):
        caller_dir = root / "test.caller"
        provider_dir = root / "test.provider"
        caller_dir.mkdir(parents=True)
        provider_dir.mkdir(parents=True)
        (caller_dir / "lens-plugin.json").write_text(json.dumps(manifest("test.caller")))
        p = manifest("test.provider", provider=True, handler="frontend")
        if extra_prop:
            p["interop"]["exports"][0]["operations"][0]["inputSchema"]["properties"]["extra"] = {"type": "string"}
        (provider_dir / "lens-plugin.json").write_text(json.dumps(p))

    db_path = tmp_path / "authority.sqlite3"
    rel_a = tmp_path / "release-a" / "plugins"
    rel_b = tmp_path / "release-b" / "plugins"
    rel_c = tmp_path / "release-c" / "plugins"
    write_release(rel_a)
    write_release(rel_b)
    write_release(rel_c, extra_prop=True)

    # Fresh install from release-a: declared bundled operation is granted automatically from manifests.
    broker_a = InteropBroker(db_path)
    load_bundled_plugins(rel_a, interop=broker_a)
    assert broker_a.decisions("test.caller", "test.provider")[0]["decision"] == "allow"
    broker_a.bind_frontend("test.provider", [("test.values", 1, "read")])
    broker_a.activate("test.provider")
    caller_lease_a = broker_a.bootstrap()["plugins"]["test.caller"]["callerLease"]

    async def check_begin(broker, lease):
        inv_id = broker.begin(lease, request())
        assert inv_id
        broker.cancel(lease, inv_id)

    asyncio.run(check_begin(broker_a, caller_lease_a))
    broker_a.close()

    # Upgrade to release-b (new build-hash directory, unchanged contract): grant persists.
    broker_b = InteropBroker(db_path)
    load_bundled_plugins(rel_b, interop=broker_b)
    assert broker_b.decisions("test.caller", "test.provider")[0]["decision"] == "allow"
    broker_b.bind_frontend("test.provider", [("test.values", 1, "read")])
    broker_b.activate("test.provider")
    asyncio.run(check_begin(broker_b, broker_b.bootstrap()["plugins"]["test.caller"]["callerLease"]))
    broker_b.close()

    # Upgrade to release-c (contract inputSchema changed): re-derived from bundled manifests automatically.
    broker_c = InteropBroker(db_path)
    load_bundled_plugins(rel_c, interop=broker_c)
    assert broker_c.decisions("test.caller", "test.provider")[0]["decision"] == "allow"
    broker_c.bind_frontend("test.provider", [("test.values", 1, "read")])
    broker_c.activate("test.provider")
    asyncio.run(check_begin(broker_c, broker_c.bootstrap()["plugins"]["test.caller"]["callerLease"]))

    # Explicit user deny is preserved across reload and never overwritten by bundled defaults.
    broker_c.set_decision("test.caller", "test.provider", "test.values", 1, "read", "deny")
    broker_c.close()

    broker_d = InteropBroker(db_path)
    load_bundled_plugins(rel_c, interop=broker_d)
    assert broker_d.decisions("test.caller", "test.provider")[0]["decision"] == "deny"
    broker_d.bind_frontend("test.provider", [("test.values", 1, "read")])
    broker_d.activate("test.provider")
    with pytest.raises(InteropError, match="denied"):
        broker_d.begin(broker_d.bootstrap()["plugins"]["test.caller"]["callerLease"], request())
    broker_d.close()
