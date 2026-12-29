"""Phase 0 gate: CommandService registration is construction; no egregore needed."""

import types

import pytest

from lens.runtime import command as cmd

# C4 wire-naming contract: fixture domains must be admitted explicitly.
for _fixture_domain in ("foo", "s", "q", "t", "p", "l"):
    cmd.register_wire_domain(_fixture_domain, owner="test_command_registry fixtures")


def test_construction_registers_namespaced(monkeypatch):
    monkeypatch.setattr(cmd, "_REGISTRY", {})

    class FooService(cmd.CommandService):
        name = "foo"

        @cmd.register_command
        async def bar(self, app_handle):
            return {"ok": 1}

        @cmd.register_command
        async def baz(self, body, app_handle):
            return body

        async def _internal(self):  # not decorated -> not a command
            return "nope"

    FooService()
    assert set(cmd._REGISTRY) == {"foo.bar", "foo.baz"}


def test_missing_name_is_rejected_at_class_creation():
    with pytest.raises(TypeError):

        class Bad(cmd.CommandService):  # no `name`
            @cmd.register_command
            async def x(self, app_handle):
                return None


def test_setdefault_does_not_clobber(monkeypatch):
    monkeypatch.setattr(cmd, "_REGISTRY", {})

    class S(cmd.CommandService):
        name = "s"

        @cmd.register_command
        async def m(self, app_handle):
            return 1

    S()
    first = cmd._REGISTRY["s.m"]
    S()  # a second (e.g. for_root/test) instance must not overwrite the singleton's binding
    assert cmd._REGISTRY["s.m"] is first


def test_ipc_signature_normalizes_body_param(monkeypatch):
    monkeypatch.setattr(cmd, "_REGISTRY", {})

    class Q(cmd.CommandService):
        name = "q"

        @cmd.register_command
        async def run(self, payload, app_handle):  # `payload` -> normalized to `body`
            return payload

    Q()
    wrapped = cmd._REGISTRY["q.run"]
    params = list(wrapped.__signature__.parameters)
    assert "body" in params and "payload" not in params and "app_handle" in params


def test_ipc_signature_resolves_app_handle_from_pytauri(monkeypatch):
    monkeypatch.setattr(cmd, "_REGISTRY", {})
    fake_pytauri = types.ModuleType("pytauri")
    fake_pytauri.AppHandle = object
    monkeypatch.setitem(__import__("sys").modules, "pytauri", fake_pytauri)

    class T(cmd.CommandService):
        name = "t"

        @cmd.register_command
        async def ping(self, app_handle: "AppHandle"):
            return None

    T()
    wrapped = cmd._REGISTRY["t.ping"]
    assert wrapped.__signature__.parameters["app_handle"].annotation is object


def test_resolve_annotation_handles_future_quoted_app_handle(monkeypatch):
    fake_pytauri = types.ModuleType("pytauri")
    fake_pytauri.AppHandle = object
    monkeypatch.setitem(__import__("sys").modules, "pytauri", fake_pytauri)

    assert cmd._resolve_annotation("'AppHandle'", {}) is object


def test_wrapper_jsonables_plain_results(monkeypatch):
    monkeypatch.setattr(cmd, "_REGISTRY", {})

    class P(cmd.CommandService):
        name = "p"

        @cmd.register_command
        async def ping(self, app_handle):
            return {"ok": True}

    P()
    import asyncio

    loop = asyncio.new_event_loop()
    try:
        out = loop.run_until_complete(cmd._REGISTRY["p.ping"](app_handle=object()))
    finally:
        loop.close()
    assert out == {"ok": True}


def test_wrapper_attaches_frontend_log_handler(monkeypatch):
    monkeypatch.setattr(cmd, "_REGISTRY", {})
    from lens import log_bridge

    calls = []
    monkeypatch.setattr(log_bridge, "install_frontend_log_handler", calls.append)

    class L(cmd.CommandService):
        name = "l"

        @cmd.register_command
        async def ping(self, app_handle):
            return {"ok": True}

    L()
    app_handle = object()

    import asyncio

    loop = asyncio.new_event_loop()
    try:
        out = loop.run_until_complete(cmd._REGISTRY["l.ping"](app_handle=app_handle))
    finally:
        loop.close()

    assert out == {"ok": True}
    assert calls == [app_handle]


def test_to_pytauri_registers_bare_aliases_with_ipc_signature(monkeypatch):
    monkeypatch.setattr(cmd, "_REGISTRY", {})
    monkeypatch.setattr(cmd, "_NAME_INDEX_SIZE", -1)

    class FakeCommands:
        def __init__(self):
            self.registered = {}

        def command(self):
            def _decorator(fn):
                self.registered[fn.__name__] = fn
                return fn

            return _decorator

    class Profile(cmd.CommandService):
        name = "profile"

        @cmd.register_command
        async def get_active_profile(self, app_handle):
            return {"ok": True}

    Profile()
    commands = cmd.to_pytauri(FakeCommands())

    assert {"profile.get_active_profile", "get_active_profile"} <= set(commands.registered)
    assert (
        commands.registered["get_active_profile"].__signature__
        == commands.registered["profile.get_active_profile"].__signature__
    )


def test_to_pytauri_registers_rename_aliases(monkeypatch):
    monkeypatch.setattr(cmd, "_REGISTRY", {})
    monkeypatch.setattr(cmd, "_NAME_INDEX_SIZE", -1)

    class FakeCommands:
        def __init__(self):
            self.registered = {}

        def command(self):
            def _decorator(fn):
                self.registered[fn.__name__] = fn
                return fn

            return _decorator

    class Scaffolds(cmd.CommandService):
        name = "scaffolds"

        @cmd.register_command
        async def list(self, app_handle):
            return []

    Scaffolds()
    commands = cmd.to_pytauri(FakeCommands())

    assert {"scaffolds.list", "list_scaffolds"} <= set(commands.registered)


def test_none_app_handle_does_not_detach_or_reattach_frontend_log_bridge(monkeypatch, caplog):
    from lens import log_bridge

    fresh = log_bridge._FrontendLogHandler()
    monkeypatch.setattr(log_bridge, "_handler", fresh)
    emitted: list[tuple[object, str, str]] = []
    monkeypatch.setattr(log_bridge.Emitter, "emit_str", lambda handle, event, payload: emitted.append((handle, event, payload)))

    live_handle = object()
    with caplog.at_level("INFO", logger="lens.log_bridge"):
        log_bridge.install_frontend_log_handler(live_handle)
        # Background scheduler calls with app_handle=None must not detach the live handle.
        log_bridge.install_frontend_log_handler(None)
        assert fresh._app_handle is live_handle
        # Subsequent live command with the same handle must not re-log "attached".
        log_bridge.install_frontend_log_handler(live_handle)

    attached_logs = [r.message for r in caplog.records if "Frontend log bridge attached" in r.message]
    assert len(attached_logs) == 1


def test_name_index_rebuilds_when_wire_set_changes_with_same_size(monkeypatch):
    monkeypatch.setattr(cmd, "_REGISTRY", {})
    monkeypatch.setattr(cmd, "_NAME_INDEX", {})
    monkeypatch.setattr(cmd, "_NAME_INDEX_SIZE", -1)
    monkeypatch.setattr(cmd, "_NAME_INDEX_KEYS", frozenset())

    async def noop(**_kwargs):
        return None

    cmd._REGISTRY["foo.alpha"] = noop
    assert cmd.resolve_wire("foo.alpha") == "foo.alpha"

    # Replace with a different wire of identical registry size: cache must not serve stale keys.
    del cmd._REGISTRY["foo.alpha"]
    cmd._REGISTRY["foo.beta"] = noop
    assert cmd.resolve_wire("foo.beta") == "foo.beta"
    with pytest.raises(KeyError):
        cmd.resolve_wire("foo.alpha")
