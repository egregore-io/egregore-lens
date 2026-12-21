"""DM history and DM sends bound to one Gateway, at the plugin boundary.

Answers to an agent's list items in a direct chat go only to the Gateway the
DM was read from, as in a channel. With `expectedGatewayUrl`, `dm_history`
reads, and `dm` sends, only through the client captured for that Gateway: a
foreign Gateway reads or sends nothing and subscribes nothing, the captured one
is used once with its own credentials, and the DM topic is recorded for that
Gateway alone. Without it, both routes are unchanged. Only the HTTP transport
is mocked.
"""
import asyncio
import json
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
_HISTORY = {"entries": [{"messageId": "m_dm", "from": "translator", "when": 1, "body": "- one\n- two"}]}


class _Host:
    def __init__(self):
        self._temporary_storage = tempfile.TemporaryDirectory(prefix="nexus-dm-selector-test-")
        self.storage_dir = Path(self._temporary_storage.name)
        self.storage = None


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _fenced_backend(monkeypatch, tmp_path, auth_kind="bearer"):
    backend = NexusBackend(_Host())
    credentials = (
        {"bearer": "test-only", "bearerGatewayUrl": _A}
        if auth_kind == "bearer" else
        {"humanCookie": "human", "csrfToken": "csrf", "authGatewayUrl": _A}
    )
    backend._host.storage = SimpleNamespace(get=credentials.get, set=credentials.__setitem__)
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(backend_module, "_local_operator_display_name", lambda: "Director One")
    state = {"gateway": _A}

    async def resolve_gateway():
        return state["gateway"], "test"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    readers = []
    monkeypatch.setattr(backend, "_ensure_fleet_reader", lambda *args, **kwargs: readers.append(args))
    requests = []

    def receive(request):
        requests.append(request)
        if request.method == "GET":
            return httpx.Response(200, json=_HISTORY)
        return httpx.Response(200, json={"ok": True})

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


def _history(**selector):
    return bridge_models_module.NexusDmHistoryArgs(name="translator", limit=200, **selector)


def _dm(**selector):
    return bridge_models_module.NexusDmArgs(name="translator", message="> quoted\n\nanswer", **selector)


def test_both_routes_are_typed_by_args_that_carry_the_selector():
    assert backend_module.NexusBackend.dm_history.__annotations__["body"] in (
        "NexusDmHistoryArgs", bridge_models_module.NexusDmHistoryArgs,
    )
    assert "expected_gateway_url" in bridge_models_module.NexusDmHistoryArgs.model_fields
    assert "expected_gateway_url" in bridge_models_module.NexusDmArgs.model_fields
    # The shared history args stay selector-free for any other reader.
    assert "expected_gateway_url" not in bridge_models_module.NexusHistoryArgs.model_fields


@pytest.mark.parametrize("selector", [None, "", " \t", 3, False, {}])
def test_a_malformed_selector_is_refused(selector):
    with pytest.raises(ValueError):
        _history(expectedGatewayUrl=selector)
    with pytest.raises(ValueError):
        _dm(expectedGatewayUrl=selector)


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
def test_a_foreign_gateway_reads_and_sends_nothing_and_subscribes_nothing(monkeypatch, tmp_path, auth_kind):
    backend, state, requests, readers = _fenced_backend(monkeypatch, tmp_path, auth_kind)
    state["gateway"] = _B  # the DM was read from A; the connection is now B
    with pytest.raises(backend_module.PluginCommandError, match="gateway no longer matches") as error:
        _run(backend.dm_history(_history(expectedGatewayUrl=_A), object()))
    assert error.value.kind == "user"
    with pytest.raises(backend_module.PluginCommandError, match="gateway no longer matches"):
        _run(backend.dm(_dm(expectedGatewayUrl=_A), object()))
    assert requests == []
    assert readers == []
    assert backend._source_topics == ()


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
def test_a_matching_gateway_reads_once_through_the_captured_source_and_records_the_topic_for_it(monkeypatch, tmp_path, auth_kind):
    backend, _state, requests, readers = _fenced_backend(monkeypatch, tmp_path, auth_kind)
    result = _run(backend.dm_history(_history(expectedGatewayUrl=_A + "/"), object()))
    assert len(requests) == 1
    assert str(requests[0].url).startswith(_A + "/api/v1/dms/translator/history")
    _assert_captured_auth(requests[0], auth_kind)
    assert result.model_dump(by_alias=True)["entries"][0]["messageId"] == "m_dm"
    # The DM topic is recorded for Gateway A alone, never the ambient list.
    assert ("sys.dm.Director One", _A) in backend._source_topics
    assert "sys.dm.Director One" not in backend._bus_topics
    assert len(readers) == 1 and readers[0][0] == _A


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
def test_a_matching_gateway_sends_once_through_the_captured_source(monkeypatch, tmp_path, auth_kind):
    backend, _state, requests, _readers = _fenced_backend(monkeypatch, tmp_path, auth_kind)
    _run(backend.dm(_dm(expectedGatewayUrl=_A), object()))
    assert len(requests) == 1
    assert requests[0].method == "POST"
    assert str(requests[0].url) == _A + "/api/v1/messages"
    _assert_captured_auth(requests[0], auth_kind)
    assert json.loads(requests[0].content) == {"to": {"verb": "dm", "name": "translator"}, "body": "> quoted\n\nanswer"}


def _assert_anonymous(request):
    # A view-as read carries no identity at all: no bearer, no cookie and no
    # CSRF token (the token alone names the signed-in human's session).
    for header in ("authorization", "cookie", "x-nexus-csrf"):
        assert header not in request.headers, header


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
def test_an_agent_viewpoint_read_sends_no_identity_header(monkeypatch, tmp_path, auth_kind):
    backend, _state, requests, _readers = _fenced_backend(monkeypatch, tmp_path, auth_kind)
    _run(backend.dm_history(_history(me="integrator"), object()))
    assert len(requests) == 1
    assert requests[0].url.params["me"] == "integrator"
    _assert_anonymous(requests[0])


@pytest.mark.parametrize("auth_kind", ["bearer", "cookie"])
def test_a_fenced_agent_viewpoint_read_succeeds_with_no_identity_header(monkeypatch, tmp_path, auth_kind):
    backend, _state, requests, _readers = _fenced_backend(monkeypatch, tmp_path, auth_kind)
    result = _run(backend.dm_history(_history(me="integrator", expectedGatewayUrl=_A), object()))
    assert result.model_dump(by_alias=True)["entries"][0]["messageId"] == "m_dm"
    assert len(requests) == 1
    assert str(requests[0].url).startswith(_A + "/api/v1/dms/translator/history")
    _assert_anonymous(requests[0])


def test_without_a_selector_both_routes_are_unchanged(monkeypatch, tmp_path):
    backend, _state, requests, _readers = _fenced_backend(monkeypatch, tmp_path)
    _run(backend.dm_history(_history(), object()))
    _run(backend.dm(_dm(), object()))
    assert [str(request.url).split("?")[0] for request in requests] == [
        _A + "/api/v1/dms/translator/history", _A + "/api/v1/messages",
    ]
    assert "sys.dm.Director One" in backend._bus_topics
    assert backend._source_topics == ()
