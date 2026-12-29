"""The Gateway-bound roster door, `channel_roster`, at the plugin boundary.

It reads one Gateway's members only through the client captured for
`expectedGatewayUrl`: a foreign Gateway reads nothing, the captured one is
read once with its own credentials, a source change before the request or
during the read is refused, and nothing is subscribed. The ordinary ambient
`members` route is untouched. Only the HTTP transport is mocked.
"""
import asyncio
import tempfile
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin import bridge_models as bridge_models_module
from lens_nexus_plugin.backend import NexusBackend

_A = "http://localhost:19999"
_B = "http://localhost:20000"
_ROSTER = {
    "members": [
        {"name": "translator", "agentId": "a_translator", "sessionId": "s_translator", "agent": "claude", "kind": "agent", "presence": "online"},
        {"name": "director", "sessionId": "s_director", "kind": "human", "presence": "online"},
        {"name": "sleeping", "agentId": "a_sleeping", "sessionId": "s_sleeping", "kind": "agent", "presence": "offline"},
    ]
}


class _Host:
    def __init__(self):
        self._temporary_storage = tempfile.TemporaryDirectory(prefix="nexus-roster-test-")
        self.storage_dir = Path(self._temporary_storage.name)
        self.storage = None


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _fenced_backend(monkeypatch, tmp_path, auth_kind="bearer"):
    """A signed-in backend (bearer or cookie pair bound to Gateway A) whose
    resolution and credentials a test can change between awaits."""
    backend = NexusBackend(_Host())
    credentials = (
        {"bearer": "test-only", "bearerGatewayUrl": _A}
        if auth_kind == "bearer" else
        {"humanCookie": "human", "csrfToken": "csrf", "authGatewayUrl": _A}
    )
    backend._host.storage = SimpleNamespace(get=credentials.get, set=credentials.__setitem__)
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    state = {"gateway": _A, "resolutions": 0, "on_resolve": {}}

    async def resolve_gateway():
        state["resolutions"] += 1
        change = state["on_resolve"].pop(state["resolutions"], None)
        if change == "gateway":
            state["gateway"] = _B
        elif change == "auth":
            credentials["bearer" if auth_kind == "bearer" else "csrfToken"] = "replacement"
        return state["gateway"], "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    readers = []
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args, **kwargs: readers.append(args))
    requests = []

    def receive(request):
        requests.append(request)
        return httpx.Response(200, json={"members": [row for row in _ROSTER["members"]
            if row["presence"] != "offline" or request.url.params.get("includeOffline") == "true"]})

    real_client = backend_module.httpx.AsyncClient

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(receive)
        return real_client(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", factory)
    return backend, state, requests, readers


def _assert_captured_auth(request, auth_kind):
    if auth_kind == "bearer":
        assert request.headers["authorization"] == "Bearer test-only"
        assert "cookie" not in request.headers
    else:
        assert request.headers["cookie"] == "nexus_human=human; nexus_csrf=csrf"
        assert request.headers["x-nexus-csrf"] == "csrf"
        assert "authorization" not in request.headers


def _args(selector):
    return bridge_models_module.NexusChannelRosterArgs(expectedGatewayUrl=selector)


@pytest.mark.parametrize("selector", [None, "", " \t", 3, False, {}])
def test_the_selector_is_required_and_well_formed(selector):
    with pytest.raises(ValueError):
        _args(selector)
    with pytest.raises(ValueError):
        bridge_models_module.NexusChannelRosterArgs.model_validate({})


def test_the_door_is_typed_by_its_own_args():
    assert backend_module.NexusBackend.channel_roster.__annotations__["body"] in (
        "NexusChannelRosterArgs", bridge_models_module.NexusChannelRosterArgs,
    )


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
def test_a_foreign_gateway_reads_nothing_and_subscribes_nothing(monkeypatch, tmp_path, auth_kind):
    backend, state, requests, readers = _fenced_backend(monkeypatch, tmp_path, auth_kind)
    state["gateway"] = _B  # the channel was read from A; the connection is now B
    with pytest.raises(backend_module.PluginCommandError, match="gateway no longer matches") as error:
        _run(backend.channel_roster(_args(_A), object()))
    assert error.value.kind == "user"
    assert requests == []
    assert readers == []


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
@pytest.mark.parametrize("selector", [_A, _A + "/"])
def test_a_matching_gateway_is_read_once_through_the_captured_source(monkeypatch, tmp_path, auth_kind, selector):
    backend, state, requests, readers = _fenced_backend(monkeypatch, tmp_path, auth_kind)
    result = _run(backend.channel_roster(_args(selector), object()))
    assert len(requests) == 1
    assert str(requests[0].url) == _A + "/api/v1/members?includeOffline=true"
    _assert_captured_auth(requests[0], auth_kind)
    # the entry resolution, the captured request's check, the post-read currency check
    assert state["resolutions"] == 3
    assert readers == []
    members = result.model_dump(by_alias=True)["members"]
    assert [(row["name"], row["kind"]) for row in members] == [("translator", "agent"), ("director", "human"), ("sleeping", "agent")]


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
@pytest.mark.parametrize("changed", ["gateway", "auth"])
def test_a_source_change_before_the_request_reads_nothing(monkeypatch, tmp_path, auth_kind, changed):
    backend, state, requests, _readers = _fenced_backend(monkeypatch, tmp_path, auth_kind)
    state["on_resolve"][2] = changed  # after the check, before the HTTP request
    with pytest.raises(backend_module.PluginCommandError, match="scope"):
        _run(backend.channel_roster(_args(_A), object()))
    assert requests == []


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
@pytest.mark.parametrize("changed", ["gateway", "auth"])
def test_a_roster_read_while_the_source_changed_is_discarded(monkeypatch, tmp_path, auth_kind, changed):
    backend, state, requests, _readers = _fenced_backend(monkeypatch, tmp_path, auth_kind)
    state["on_resolve"][3] = changed  # the response arrived; the source moved meanwhile
    with pytest.raises(backend_module.PluginCommandError, match="scope changed"):
        _run(backend.channel_roster(_args(_A), object()))
    assert len(requests) == 1
    assert str(requests[0].url).startswith(_A + "/")
    _assert_captured_auth(requests[0], auth_kind)


def test_the_ambient_members_route_is_unchanged(monkeypatch, tmp_path):
    backend, state, requests, readers = _fenced_backend(monkeypatch, tmp_path)
    assert backend_module.NexusBackend.members.__annotations__["body"] in (
        "NexusMembersArgs", bridge_models_module.NexusMembersArgs,
    )
    monkeypatch.setattr(backend, "_enrich_member_affordances", lambda member, captured=None, *, stats=None: asyncio.sleep(0))
    result = _run(backend.members(bridge_models_module.NexusMembersArgs(), object()))
    assert len(requests) == 1
    assert len(readers) == 1  # the ordinary route still starts its fleet reader
    assert [row.name for row in result.members] == ["translator", "director", "sleeping"]


@pytest.mark.parametrize("switch_at", [1, 2, 3])
def test_display_roster_checks_its_gateway_before_and_after_read(monkeypatch, tmp_path, switch_at):
    backend, state, requests, readers = _fenced_backend(monkeypatch, tmp_path, "bearer")
    state["on_resolve"][switch_at] = "gateway"
    with pytest.raises(backend_module.PluginCommandError):
        _run(backend.members(bridge_models_module.NexusMembersArgs(expectedGatewayUrl=_A), object()))
    assert all(str(request.url).startswith(_A + "/") for request in requests)
    assert readers == []
