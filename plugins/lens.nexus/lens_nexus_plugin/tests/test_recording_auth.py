"""Recording-only credentials: synthetic identities and fake HTTP exclusively."""
import asyncio
import json
import time
from collections import deque
from types import SimpleNamespace

import httpx
import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.tests import require_history_sdk
from lens_nexus_plugin.bridge_models import NexusSessionTranscriptArgs


GATEWAY = "http://localhost:19999"
BINDING = {"gateway": GATEWAY, "agentId": "a_exact", "sessionId": "s_exact"}
SCOPES = ["message:read", "agent:read"]
LOGIN = {"mode": "local", "name": "operator", "project": "test-project"}
WHOAMI = {"name": "operator", "project": "test-project", "sessionId": "local-operator",
          "kind": "human", "locality": "local", "tier": "admin"}
REAL_CLIENT = httpx.AsyncClient


def token(now=None, **changes):
    now = int(time.time() * 1000) if now is None else now
    return {"tokenId": "bt_one", "familyId": "bf_one", "accessToken": "read-only-access",
            "refreshToken": "read-only-refresh", "expiresAt": now + 900_000,
            "refreshExpiresAt": now + 3_600_000, "scopes": SCOPES, "tier": "admin", **changes}


def history_response(request):
    value = {"version": 1, "binding": BINDING, "recordingId": "recording", "nativeVersion": None,
             "records": [], "before": None, "after": None, "has_before": False, "has_after": False}
    if request.url.path.endswith("/recording"):
        value = {"version": 1, "binding": BINDING, "state": "recording", "error": None}
    return httpx.Response(200, json=value, headers={"x-nexus-agent-id": "a_exact", "x-nexus-session-id": "s_exact"})


@pytest.fixture(autouse=True)
def isolated_environment(monkeypatch, tmp_path):
    from lens_nexus_plugin import daemon_ipc, recording_auth
    monkeypatch.setattr(recording_auth, "_MINT_ATTEMPTS", deque())
    async def _default_ipc_token(*, force_refresh: bool = False, **_kwargs):
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_test", daemon_boot_id="boot-test", name="operator", project="test-project"
        )
    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _default_ipc_token)
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": GATEWAY, "pid": backend_module.os.getpid()},
    )
    def forbidden(*_args, **_kwargs):
        raise AssertionError("test attempted unconfigured HTTP")
    monkeypatch.setattr(httpx, "AsyncClient", forbidden)


def make_backend(monkeypatch, handler, values=None):
    values = {} if values is None else values
    host = SimpleNamespace(storage=SimpleNamespace(get=lambda key, *_args: values.get(key)))
    backend = backend_module.NexusBackend(host)
    async def resolve():
        return GATEWAY, "storage"
    monkeypatch.setattr(backend, "_resolve_gateway", resolve)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: REAL_CLIENT(
        **{**kwargs, "transport": httpx.MockTransport(handler)}))
    return backend


def read(backend):
    return backend.session_transcript(NexusSessionTranscriptArgs(name="display-only", **{
        "agentId": BINDING["agentId"], "sessionId": BINDING["sessionId"], "expectedGatewayUrl": GATEWAY,
    }), None)


def test_no_bearer_backend_mints_isolated_read_credentials_and_uses_actual_sdk(monkeypatch):
    require_history_sdk()
    requests = []
    def handler(request):
        requests.append(request)
        if request.url.path == "/api/v1/auth/tokens":
            assert request.headers.get("x-nexus-operator-token") == "nx_op_test"
            assert json.loads(request.content) == {"scopes": SCOPES, "ttlMs": 900_000, "refreshTtlMs": 3_600_000}
            return httpx.Response(201, json=token())
        assert request.url.path in {"/api/v1/agent-sessions/s_exact/history", "/api/v1/agent-sessions/s_exact/recording"}
        assert request.headers["authorization"] == "Bearer read-only-access"
        assert "cookie" not in request.headers
        return history_response(request)
    backend = make_backend(monkeypatch, handler)
    assert not backend._write_authenticated(GATEWAY)
    result = asyncio.run(read(backend))
    assert result["events"] == [] and result["recording_warning"] is None
    assert len(requests) == 3
    assert not backend._write_authenticated(GATEWAY)
    assert backend._scoped_bearer(GATEWAY) is None


def scope(**changes):
    from lens_nexus_plugin.recording_auth import RecordingAuthScope
    return RecordingAuthScope(gateway=GATEWAY, source="storage", generation="one", **changes)


async def current():
    return True


def manager(handler, clock=None):
    from lens_nexus_plugin.recording_auth import RecordingAuth
    clock = [1_000_000] if clock is None else clock
    return RecordingAuth(client_factory=lambda: REAL_CLIENT(transport=httpx.MockTransport(handler),
        auth=("ambient", "password"), cookies={"ambient": "secret"}, follow_redirects=True,
        trust_env=False), now_ms=lambda: clock[0], monotonic=lambda: clock[0] / 1000,
        mint_attempts=deque())


@pytest.mark.parametrize("credentials,expected", [
    ({"bearer": "broad-admin"}, {"authorization": "Bearer broad-admin"}),
    ({"cookie": "human", "csrf": "csrf"}, {"cookie": "nexus_human=human; nexus_csrf=csrf", "x-nexus-csrf": "csrf"}),
    ({"cookie": "human", "csrf": "csrf", "bearer": "read-only-existing"},
     {"cookie": "nexus_human=human; nexus_csrf=csrf", "x-nexus-csrf": "csrf"}),
])
def test_exchange_uses_existing_authority_only_with_cookie_precedence(credentials, expected):
    calls = []
    def handler(request):
        calls.append(request)
        assert request.url.path == "/api/v1/auth/tokens"
        assert {key: request.headers[key] for key in ("authorization", "cookie", "x-nexus-csrf")
                if key in request.headers} == expected
        assert json.loads(request.content) == {"scopes": SCOPES, "ttlMs": 900_000, "refreshTtlMs": 3_600_000}
        return httpx.Response(201, json=token(1_000_000))
    auth = manager(handler)
    captured = scope(**credentials)
    result = asyncio.run(auth.acquire(captured, current))
    assert result.access_token == "read-only-access" and len(calls) == 1
    for secret in [*credentials.values(), result.access_token, result.refresh_token]:
        assert secret not in repr(captured) and secret not in repr(result)


@pytest.mark.parametrize("status", [401, 403, 302, 503])
def test_denied_exchange_is_terminal_without_unsigned_fallback(status):
    from lens_nexus_plugin.recording_auth import RecordingAuthError
    calls = []
    def handler(request):
        calls.append(request.url.path)
        return httpx.Response(status, headers={"location": "http://localhost:19998/steal"}, json={"error": "secret"})
    with pytest.raises(RecordingAuthError) as error:
        asyncio.run(manager(handler).acquire(scope(bearer="read-only-existing"), current))
    assert "secret" not in str(error.value)
    assert calls == ["/api/v1/auth/tokens"]


@pytest.mark.parametrize("bad_identity", [
    None,
    ("", "operator", "test-project"),
    ("nx_op_test", "", "test-project"),
    ("nx_op_test", "operator", ""),
    ("nx_op_test", " ", "test-project"),
])
def test_unsigned_local_proof_must_be_explicit_and_identity_consistent(monkeypatch, bad_identity):
    from lens_nexus_plugin import daemon_ipc
    from lens_nexus_plugin.recording_auth import RecordingAuthError
    async def _bad_ipc(**_kwargs):
        if bad_identity is None:
            raise daemon_ipc.DaemonIpcUnavailable("unavailable")
        tok, name, project = bad_identity
        return daemon_ipc.DaemonOperatorToken(token=tok, daemon_boot_id="boot-test", name=name, project=project)
    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _bad_ipc)
    with pytest.raises(RecordingAuthError):
        asyncio.run(manager(lambda _: pytest.fail("HTTP must not be issued without valid daemon IPC")).acquire(scope(), current))


def test_local_proof_never_inherits_ambient_or_response_credentials():
    calls = []
    def handler(request):
        calls.append(request.url.path)
        assert all(key not in request.headers for key in ("authorization", "cookie", "x-nexus-csrf"))
        assert request.headers.get("x-nexus-operator-token") == "nx_op_test"
        return httpx.Response(201, json=token(1_000_000),
                              headers={"set-cookie": "nexus_human=unsolicited; Path=/"})
    asyncio.run(manager(handler).acquire(scope(), current))
    assert calls == ["/api/v1/auth/tokens"]


@pytest.mark.parametrize("url", ["http://remote.example", "http://user@localhost", "http://localhost/path",
    "http://localhost?x=1", "http://localhost#fragment", "ftp://localhost", "http://127.1", "http://localhost\\@remote.example"])
def test_origin_must_be_canonical_loopback_from_trusted_resolution(url):
    from lens_nexus_plugin.recording_auth import RecordingAuthScope, RecordingAuthError
    with pytest.raises(RecordingAuthError):
        asyncio.run(manager(lambda _: pytest.fail("HTTP forbidden")).acquire(
            RecordingAuthScope(gateway=url, source="storage", generation="one"), current))


@pytest.mark.parametrize("suffix", ["/#", "/?"])
@pytest.mark.parametrize("credentials", [{}, {"bearer": "admin"}, {"cookie": "human", "csrf": "csrf"}])
def test_empty_fragment_or_query_delimiter_never_dispatches_authentication(suffix, credentials):
    from lens_nexus_plugin.recording_auth import RecordingAuthScope, RecordingAuthError
    captured = RecordingAuthScope(gateway=GATEWAY + suffix, source="storage", generation="one", **credentials)
    with pytest.raises(RecordingAuthError):
        asyncio.run(manager(lambda _: pytest.fail("malformed origin must not issue HTTP"))
                    .acquire(captured, current))


@pytest.mark.parametrize("changes", [{"source": "renderer"}, {"configured_unbound": True}, {"cookie": "half"}, {"csrf": "half"}])
def test_untrusted_source_or_unbound_or_incomplete_credentials_never_bootstrap(changes):
    from lens_nexus_plugin.recording_auth import RecordingAuthScope, RecordingAuthError
    captured = RecordingAuthScope(**{"gateway": GATEWAY, "source": "storage", "generation": "one", **changes})
    with pytest.raises(RecordingAuthError):
        asyncio.run(manager(lambda _: pytest.fail("HTTP forbidden")).acquire(captured, current))


@pytest.mark.parametrize("changes", [
    {"accessToken": ""}, {"refreshToken": ""}, {"tokenId": ""}, {"familyId": ""},
    {"accessToken": "x" * 4097}, {"accessToken": "line\nbreak"},
    {"accessToken": "read-only-refresh"},
    {"expiresAt": True}, {"expiresAt": 1_900_000.0}, {"refreshExpiresAt": True},
    {"expiresAt": 999_999}, {"expiresAt": 9_000_000}, {"refreshExpiresAt": 9_000_000},
    {"scopes": ["message:read"]}, {"scopes": SCOPES + ["admin:*"]}, {"scopes": SCOPES + ["agent:read"]},
])
def test_token_response_is_strict_and_bounded(changes):
    from lens_nexus_plugin.recording_auth import RecordingAuthError
    with pytest.raises(RecordingAuthError):
        asyncio.run(manager(lambda _: httpx.Response(201, json=token(1_000_000, **changes)))
                    .acquire(scope(bearer="admin"), current))


@pytest.mark.parametrize("phase", ["daemon_ipc", "/api/v1/auth/tokens"])
def test_redirects_and_stale_sources_stop_each_proof_or_mint_phase(monkeypatch, phase):
    from lens_nexus_plugin import daemon_ipc
    from lens_nexus_plugin.recording_auth import RecordingAuthError
    for redirected in (True, False):
        if phase == "daemon_ipc" and redirected:
            continue
        active = [True]
        calls = []
        async def is_current():
            return active[0]
        async def _ipc(**_kwargs):
            calls.append("daemon_ipc")
            if phase == "daemon_ipc":
                active[0] = False
            return daemon_ipc.DaemonOperatorToken(token="nx_op_test", daemon_boot_id="b1", name="operator", project="test-project")
        monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _ipc)
        def handler(request):
            calls.append(request.url.path)
            if request.url.path == phase:
                if redirected:
                    return httpx.Response(307, headers={"location": "http://localhost:19998/steal"})
                active[0] = False
            return httpx.Response(201, json=token(1_000_000))
        with pytest.raises(RecordingAuthError):
            asyncio.run(manager(handler).acquire(scope(), is_current))
        assert calls[-1] == phase


def test_auth_response_byte_limit_is_enforced():
    from lens_nexus_plugin.recording_auth import RecordingAuthError
    with pytest.raises(RecordingAuthError):
        asyncio.run(manager(lambda _: httpx.Response(201, content=b" " * 32769))
                    .acquire(scope(bearer="admin"), current))


def test_refresh_rotates_once_for_concurrent_reads_and_preserves_family_horizon():
    clock = [1_000_000]
    calls = []
    async def handler(request):
        calls.append(request)
        if request.url.path.endswith("/refresh"):
            assert "authorization" not in request.headers and "cookie" not in request.headers
            assert json.loads(request.content) == {"refreshToken": "read-only-refresh"}
            await asyncio.sleep(0)
            return httpx.Response(201, json=token(clock[0], tokenId="bt_two", accessToken="access-two",
                refreshToken="refresh-two", refreshExpiresAt=4_600_000))
        return httpx.Response(201, json=token(clock[0]))
    auth = manager(handler, clock)
    async def run():
        initial = await auth.acquire(scope(bearer="admin"), current)
        clock[0] += 890_000
        values = await asyncio.gather(*(auth.acquire(scope(bearer="admin"), current) for _ in range(5)))
        assert all(value is values[0] for value in values)
        assert values[0].family_id == initial.family_id
        assert values[0].refresh_expires_at == initial.refresh_expires_at
        assert values[0].access_token == "access-two"
    asyncio.run(run())
    assert len(calls) == 2


@pytest.mark.parametrize("failure", ["ambiguous", "cancelled", "redirect", "family", "expiry", "same-secret", "cross-secret"])
def test_failed_refresh_is_consumed_without_replay_or_mint_inside_failed_call(failure):
    from lens_nexus_plugin.recording_auth import RecordingAuthError
    clock = [1_000_000]
    calls = []
    def handler(request):
        calls.append(request.url.path)
        if request.url.path.endswith("/refresh"):
            if failure == "ambiguous": raise httpx.ReadError("secret detail")
            if failure == "cancelled": raise asyncio.CancelledError()
            if failure == "redirect": return httpx.Response(302, headers={"location": "/again"})
            changes = {"tokenId": "bt_two", "accessToken": "access-two", "refreshToken": "refresh-two", "refreshExpiresAt": 4_600_000}
            changes.update({"family": {"familyId": "bf_other"}, "expiry": {"refreshExpiresAt": 4_600_001},
                            "same-secret": {"refreshToken": "read-only-refresh"},
                            "cross-secret": {"accessToken": "read-only-refresh", "refreshToken": "read-only-access"}}[failure])
            return httpx.Response(201, json=token(clock[0], **changes))
        return httpx.Response(201, json=token(clock[0]))
    auth = manager(handler, clock)
    async def run():
        await auth.acquire(scope(bearer="admin"), current)
        clock[0] += 890_000
        with pytest.raises(asyncio.CancelledError if failure == "cancelled" else RecordingAuthError):
            await auth.acquire(scope(bearer="admin"), current)
        assert calls == ["/api/v1/auth/tokens", "/api/v1/auth/tokens/refresh"]
        await auth.acquire(scope(bearer="admin"), current)
        assert calls[-1] == "/api/v1/auth/tokens"
        assert calls.count("/api/v1/auth/tokens/refresh") == 1
    asyncio.run(run())


def test_process_mint_budget_survives_scope_changes_invalidation_and_ambiguous_attempts():
    from lens_nexus_plugin.recording_auth import RecordingAuthError, RecordingAuthScope
    calls = []
    clock = [1_000_000]
    def handler(request):
        calls.append(request)
        raise httpx.ReadError("ambiguous")
    auth = manager(handler, clock)
    async def run():
        for number in range(9):
            auth.invalidate()
            with pytest.raises(RecordingAuthError):
                await auth.acquire(RecordingAuthScope(GATEWAY, "storage", str(number), bearer="admin"), current)
        assert len(calls) == 8
        clock[0] += 3_600_001
        with pytest.raises(RecordingAuthError):
            await auth.acquire(scope(bearer="admin"), current)
        assert len(calls) == 9
    asyncio.run(run())


@pytest.mark.parametrize("binding", [None, "http://localhost:19998"])
def test_raw_foreign_or_unbound_env_credentials_cannot_become_anonymous(monkeypatch, binding):
    monkeypatch.setenv("LENS_NEXUS_BEARER", "foreign")
    if binding:
        monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", binding)
    backend = make_backend(monkeypatch, lambda _: pytest.fail("unsigned request forbidden"), {})
    with pytest.raises(Exception, match="LENS_NEXUS_GATEWAY_URL"):
        asyncio.run(read(backend))


@pytest.mark.parametrize("material", ["stored", "legacy", "cookie", "csrf"])
@pytest.mark.parametrize("binding", [None, "http://localhost:19998"])
def test_raw_foreign_or_unbound_configured_credentials_cannot_become_anonymous_off_discovered_gateway(monkeypatch, tmp_path, material, binding):
    # When the active Gateway does NOT match daemon discovery, stored/legacy leftovers are never ignored.
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": "http://localhost:19997", "pid": backend_module.os.getpid()},
    )
    values = {}
    if material == "legacy":
        path = tmp_path / "legacy.json"
        # Test data lives only in the disposable pytest directory.
        path.write_text(json.dumps({"bearer": "foreign", "gatewayUrl": binding}))
        monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: path)
    else:
        key, bound_key = {"stored": ("bearer", "bearerGatewayUrl"),
                          "cookie": ("humanCookie", "authGatewayUrl"), "csrf": ("csrfToken", "authGatewayUrl")}[material]
        values.update({key: "foreign", bound_key: binding})
    backend = make_backend(monkeypatch, lambda _: pytest.fail("unsigned request forbidden"), values)
    with pytest.raises(Exception, match="not bound"):
        asyncio.run(read(backend))


@pytest.mark.parametrize("material", ["stored", "legacy", "cookie", "csrf"])
@pytest.mark.parametrize("value", [0, False, [], {}, ""])
@pytest.mark.parametrize("bound", [None, GATEWAY])
def test_falsey_configured_auth_is_not_absent_authority_off_discovered_gateway(monkeypatch, tmp_path, material, value, bound):
    # Off the proven local discovered Gateway, malformed/falsey credentials remain strict.
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": "http://localhost:19997", "pid": backend_module.os.getpid()},
    )
    values = {}
    if material == "legacy":
        path = tmp_path / "legacy.json"
        path.write_text(json.dumps({"bearer": value, "gatewayUrl": bound}))
        monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: path)
    else:
        key, bound_key = {"stored": ("bearer", "bearerGatewayUrl"),
                          "cookie": ("humanCookie", "authGatewayUrl"), "csrf": ("csrfToken", "authGatewayUrl")}[material]
        values.update({key: value, bound_key: bound})
    backend = make_backend(monkeypatch, lambda _: pytest.fail("configured malformed auth must not issue HTTP"), values)
    with pytest.raises(Exception, match="recording unavailable"):
        asyncio.run(read(backend))


@pytest.mark.parametrize("material", ["stored", "legacy", "cookie", "csrf"])
def test_stored_and_legacy_leftovers_ignored_on_proven_local_gateway(monkeypatch, tmp_path, material):
    require_history_sdk()
    values = {}
    if material == "legacy":
        path = tmp_path / "legacy.json"
        path.write_text("{corrupt json")
        monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: path)
    else:
        key, bound_key = {"stored": ("bearer", "bearerGatewayUrl"),
                          "cookie": ("humanCookie", "authGatewayUrl"), "csrf": ("csrfToken", "authGatewayUrl")}[material]
        values.update({key: "stale-leftover", bound_key: None})

    def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            assert request.headers.get("x-nexus-operator-token") == "nx_op_test"
            return httpx.Response(201, json=token())
        return history_response(request)

    backend = make_backend(monkeypatch, handler, values)
    result = asyncio.run(read(backend))
    assert result["events"] == [] and result["recording_warning"] is None


def test_another_local_port_gets_no_recording_operator_token(monkeypatch):
    from lens_nexus_plugin import daemon_ipc
    from lens_nexus_plugin.recording_auth import LocalOperatorUnavailable

    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": "http://localhost:19997", "pid": backend_module.os.getpid()},
    )
    ipc_calls = []

    async def _forbid_ipc(**_kwargs):
        ipc_calls.append("called")
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_secret", daemon_boot_id="boot-test", name="operator", project="test-project"
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _forbid_ipc)
    with pytest.raises(LocalOperatorUnavailable):
        asyncio.run(manager(lambda _: pytest.fail("HTTP must not be issued to unproven local port")).acquire(scope(), current))
    assert ipc_calls == []


def test_empty_env_bearer_is_rejected_with_clear_message(monkeypatch):
    monkeypatch.setenv("LENS_NEXUS_BEARER", "")
    backend = make_backend(monkeypatch, lambda _: pytest.fail("empty env bearer must not issue HTTP"), {})
    with pytest.raises(Exception, match="LENS_NEXUS_BEARER"):
        asyncio.run(read(backend))


@pytest.mark.parametrize("change", ["gateway", "generation", "credentials", "resolved_source"])
@pytest.mark.parametrize("phase", ["proof", "mint", "history"])
def test_backend_discards_stale_source_at_each_awaited_boundary(monkeypatch, change, phase):
    from lens_nexus_plugin import daemon_ipc
    values = {}
    async def replacement():
        return ("http://localhost:19998" if change == "gateway" else GATEWAY,
                "env" if change == "resolved_source" else "storage")
    def mutate_scope():
        if change == "generation": backend._invalidate_session_sources()
        elif change == "credentials": values.update(bearer="new", bearerGatewayUrl=GATEWAY)
        else: monkeypatch.setattr(backend, "_resolve_gateway", replacement)
    def handler(request):
        target = {"mint": "/api/v1/auth/tokens",
                  "history": "/api/v1/agent-sessions/s_exact/history"}.get(phase)
        if target and request.url.path == target:
            mutate_scope()
        if request.url.path == "/api/v1/auth/tokens": return httpx.Response(201, json=token())
        return history_response(request)
    backend = make_backend(monkeypatch, handler, values)
    if phase == "proof":
        async def _ipc(**_kwargs):
            mutate_scope()
            return daemon_ipc.DaemonOperatorToken(token="nx_op_test", daemon_boot_id="b1", name="operator", project="test-project")
        monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _ipc)
    with pytest.raises(Exception, match="scope changed"):
        asyncio.run(read(backend))


@pytest.mark.parametrize("resource", ["history", "recording"])
@pytest.mark.parametrize("status", [301, 302, 307, 308, 401])
def test_sdk_redirects_never_follow_and_only_history_401_invalidates_captured_family(monkeypatch, resource, status):
    requests = []
    minted = []
    fail = [True]
    def handler(request):
        requests.append(request)
        if request.url.path == "/api/v1/auth/tokens":
            minted.append(request)
            return httpx.Response(201, json=token(tokenId=f"bt_{len(minted)}", familyId=f"bf_{len(minted)}"))
        assert request.url.path.startswith("/api/v1/agent-sessions/")
        if fail[0] and request.url.path.endswith("/" + resource):
            return httpx.Response(status, headers={"location": "http://localhost:19998/steal"})
        return history_response(request)
    backend = make_backend(monkeypatch, handler)
    async def run():
        if resource == "history":
            with pytest.raises(Exception, match="history") as error:
                await read(backend)
            if status == 401:
                from lens_nexus_plugin.gateway_recording import RecordingReadAuthError
                assert isinstance(error.value.__cause__, RecordingReadAuthError)
        else:
            result = await read(backend)
            assert result["events"] == [] and "status unavailable" in result["recording_warning"]
        fail[0] = False
        await read(backend)
    asyncio.run(run())
    assert len(minted) == (2 if resource == "history" and status == 401 else 1)
    assert all(request.url.port == 19999 for request in requests)


def test_stale_refresh_cannot_replace_successor_family_and_old_401_cannot_clear_it():
    from lens_nexus_plugin.recording_auth import RecordingAuthError
    clock = [1_000_000]
    started = asyncio.Event()
    finish = asyncio.Event()
    minted = []
    async def handler(request):
        if request.url.path.endswith("/refresh"):
            started.set()
            await finish.wait()
            return httpx.Response(201, json=token(clock[0], tokenId="bt_rotated", accessToken="rotated-access",
                refreshToken="rotated-refresh", refreshExpiresAt=4_600_000))
        minted.append(request)
        return httpx.Response(201, json=token(clock[0], tokenId=f"bt_{len(minted)}", familyId=f"bf_{len(minted)}"))
    auth = manager(handler, clock)
    async def run():
        captured = scope(bearer="admin")
        original = await auth.acquire(captured, current)
        clock[0] += 890_000
        pending = asyncio.create_task(auth.acquire(captured, current))
        await started.wait()
        auth.invalidate()
        successor = await auth.acquire(captured, current)
        finish.set()
        with pytest.raises(RecordingAuthError, match="scope changed"):
            await pending
        auth.invalidate_family(captured, original)
        assert await auth.acquire(captured, current) is successor
        assert len(minted) == 2
    asyncio.run(run())


def test_cache_hit_revalidates_epoch_even_when_credentials_are_unchanged():
    from lens_nexus_plugin.recording_auth import RecordingAuthError
    auth = manager(lambda _: httpx.Response(201, json=token(1_000_000)))
    async def run():
        await auth.acquire(scope(bearer="admin"), current)
        async def invalidate_during_check():
            auth.invalidate()
            return True
        with pytest.raises(RecordingAuthError, match="scope changed"):
            await auth.acquire(scope(bearer="admin"), invalidate_during_check)
    asyncio.run(run())


@pytest.mark.parametrize("failure", ["cancelled", "stale"])
def test_mint_attempt_budget_counts_cancelled_and_stale_results(failure):
    from lens_nexus_plugin.recording_auth import RecordingAuthError
    active = [True]
    calls = []
    async def is_current():
        return active[0]
    def handler(request):
        calls.append(request)
        if failure == "cancelled": raise asyncio.CancelledError()
        active[0] = False
        return httpx.Response(201, json=token(1_000_000))
    auth = manager(handler)
    async def run():
        for _ in range(8):
            active[0] = True
            auth.invalidate()
            with pytest.raises(asyncio.CancelledError if failure == "cancelled" else RecordingAuthError):
                await auth.acquire(scope(bearer="admin"), is_current)
        active[0] = True
        with pytest.raises(RecordingAuthError, match="budget"):
            await auth.acquire(scope(bearer="admin"), is_current)
        assert len(calls) == 8
    asyncio.run(run())


def test_near_horizon_refresh_keeps_absolute_family_expiry_independent_of_access_expiry():
    clock = [1_000_000]
    def handler(request):
        if request.url.path.endswith("/refresh"):
            return httpx.Response(201, json=token(clock[0], tokenId="bt_two", accessToken="access-two",
                refreshToken="refresh-two", refreshExpiresAt=4_600_000))
        return httpx.Response(201, json=token(clock[0]))
    auth = manager(handler, clock)
    async def run():
        await auth.acquire(scope(bearer="admin"), current)
        clock[0] = 4_590_000
        result = await auth.acquire(scope(bearer="admin"), current)
        assert result.expires_at > result.refresh_expires_at == 4_600_000
    asyncio.run(run())


def test_local_identity_proof_preserves_unicode_and_internal_spaces(monkeypatch):
    from lens_nexus_plugin import daemon_ipc
    identity = {"name": "Local Opérator", "project": "My project"}
    async def _unicode_ipc(**_kwargs):
        return daemon_ipc.DaemonOperatorToken(token="nx_op_uni", daemon_boot_id="b1", **identity)
    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _unicode_ipc)
    def handler(request):
        assert request.url.path == "/api/v1/auth/tokens"
        assert request.headers.get("x-nexus-operator-token") == "nx_op_uni"
        return httpx.Response(201, json=token(1_000_000))
    cred = asyncio.run(manager(handler).acquire(scope(), current))
    assert cred.access_token == "read-only-access"
    assert cred.local_identity == (identity["name"], identity["project"])


def test_stale_history_401_cannot_invalidate_a_successor_backend_family(monkeypatch):
    minted = []
    started = asyncio.Event()
    finish = asyncio.Event()
    async def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            minted.append(request)
            return httpx.Response(201, json=token(tokenId=f"bt_{len(minted)}", familyId=f"bf_{len(minted)}",
                accessToken=f"access-{len(minted)}", refreshToken=f"refresh-{len(minted)}"))
        if request.url.path.endswith("/history") and request.headers["authorization"] == "Bearer access-1":
            started.set()
            await finish.wait()
            return httpx.Response(401)
        return history_response(request)
    backend = make_backend(monkeypatch, handler)
    async def run():
        pending = asyncio.create_task(read(backend))
        await asyncio.wait_for(started.wait(), timeout=2.0)
        backend._invalidate_session_sources()
        await read(backend)
        finish.set()
        with pytest.raises(Exception, match="scope changed"):
            await pending
        await read(backend)
        assert len(minted) == 2
    asyncio.run(run())


@pytest.mark.parametrize("values,headers", [
    ({"bearer": "admin-existing", "bearerGatewayUrl": GATEWAY}, {"authorization": "Bearer admin-existing"}),
    ({"humanCookie": "human", "csrfToken": "csrf", "authGatewayUrl": GATEWAY},
     {"cookie": "nexus_human=human; nexus_csrf=csrf", "x-nexus-csrf": "csrf"}),
])
def test_backend_exchange_does_not_change_generic_write_auth_or_storage(monkeypatch, values, headers):
    before = values.copy()
    def handler(request):
        if request.url.path == "/api/v1/auth/tokens":
            assert {key: request.headers[key] for key in ("authorization", "cookie", "x-nexus-csrf") if key in request.headers} == headers
            return httpx.Response(201, json=token())
        assert request.headers["authorization"] == "Bearer read-only-access"
        return history_response(request)
    backend = make_backend(monkeypatch, handler, values)
    assert backend._write_authenticated(GATEWAY)
    asyncio.run(read(backend))
    assert backend._write_authenticated(GATEWAY)
    assert values == before
