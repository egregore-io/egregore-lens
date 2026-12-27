"""OpenCode API keys: what goes to Nexus, what comes back, and that a key is never repeated."""
import json
import logging
import traceback

import httpx
import pytest

from lens import electron_bridge
from lens.runtime import command as command_module
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.bridge_models import (
    NexusEmptyArgs,
    NexusOpenCodeKeyArgs,
    NexusOpenCodeKeyRemoveArgs,
)
from lens_nexus_plugin.tests.test_backend_routes import _backend, _run

KEY = "sk-ant-not-a-real-key-0123456789"
KEYS = "/api/v1/accounts/opencode/keys"


def _row(provider="anthropic", *credentials):
    return {
        "providerId": provider, "label": "from Nexus", "configured": bool(credentials),
        "hasApiKey": bool(credentials), "hasOAuth": False,
        "credentials": [{"id": c, "label": KEY, "method": "key", "kind": "api_key"} for c in credentials],
    }


def _gateway(monkeypatch, *replies):
    """A backend whose Gateway answers with `replies` in turn, the last one for good."""
    backend = _backend(monkeypatch)
    calls = []
    left = list(replies)

    def respond(request):
        calls.append(request)
        reply = left.pop(0) if len(left) > 1 else left[0]
        if isinstance(reply, Exception):
            raise reply
        status, payload = reply
        return httpx.Response(status, json=payload)

    client = httpx.AsyncClient
    backend.seen_timeouts = []

    def mocked(**kwargs):
        backend.seen_timeouts.append(kwargs.get("timeout"))
        return client(transport=httpx.MockTransport(respond), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", mocked)
    return backend, calls


def _args(backend, provider="anthropic", key=KEY):
    return NexusOpenCodeKeyArgs(
        providerId=provider, apiKey=key, expectedSourceGeneration=backend._session_source_generation,
    )


def _remove_args(backend):
    return NexusOpenCodeKeyRemoveArgs(
        providerId="anthropic", credentialId="cred_1",
        expectedSourceGeneration=backend._session_source_generation,
    )


def _refusal(coro):
    with pytest.raises(backend_module.PluginCommandError) as error:
        _run(coro)
    said = "".join(traceback.format_exception(error.value))
    assert KEY not in said
    return str(error.value)


def test_the_list_names_makers_and_credentials_but_nothing_nexus_adds(monkeypatch):
    backend, calls = _gateway(monkeypatch, (200, {
        "providers": [_row("anthropic", "cred_1"), _row("openai"), _row("a-later-maker", "cred_9")],
        "otherIntegrations": [_row("other", "cred_2")],
    }))
    result = _run(backend.opencode_keys(NexusEmptyArgs(), None))
    assert result.model_dump() == {
        "sourceGeneration": backend._session_source_generation,
        "installed": True,
        "providers": [
            {"providerId": "anthropic", "configured": True, "credentials": [{"id": "cred_1", "kind": "api_key"}]},
            {"providerId": "openai", "configured": False, "credentials": []},
        ],
    }
    assert [(call.method, call.url.path) for call in calls] == [("GET", KEYS)]


MISSING = {"error": {"code": "opencode_not_installed", "message": "OpenCode is not installed on this machine"}}


def test_an_older_nexus_takes_no_keys(monkeypatch):
    backend, _ = _gateway(monkeypatch, (404, {"error": "not found"}))
    assert _run(backend.opencode_keys(NexusEmptyArgs(), None)) is None


def test_a_nexus_without_opencode_says_that_it_can_be_installed(monkeypatch):
    backend, _ = _gateway(monkeypatch, (409, MISSING))
    assert _run(backend.opencode_keys(NexusEmptyArgs(), None)).model_dump() == {
        "sourceGeneration": backend._session_source_generation, "installed": False, "providers": [],
    }


def test_a_missing_page_elsewhere_is_an_error(monkeypatch):
    backend, calls = _gateway(monkeypatch, (200, {}))

    async def elsewhere(*_args, **_kwargs):
        raise backend_module._gateway_http_error("/api/v1/whoami", httpx.Response(404, text="missing"))

    monkeypatch.setattr(backend, "_get", elsewhere)
    assert _refusal(backend.opencode_keys(NexusEmptyArgs(), None)) == "Lens could not read the OpenCode keys."
    assert not calls


@pytest.mark.parametrize("status,payload,said", [
    (403, {"error": KEY}, "Nexus lets only its owner do this, on the computer it runs on."),
    (502, {"error": KEY}, "Lens could not read the OpenCode keys."),
    (409, {"error": {"code": "another", "message": KEY}}, "Lens could not read the OpenCode keys."),
    (200, {"providers": KEY}, "Lens could not read the OpenCode keys."),
    (200, [KEY], "Lens could not read the OpenCode keys."),
])
def test_a_list_that_cannot_be_read_is_said_in_fixed_words(monkeypatch, status, payload, said):
    backend, _ = _gateway(monkeypatch, (status, payload))
    assert _refusal(backend.opencode_keys(NexusEmptyArgs(), None)) == said


def test_check_asks_nexus_and_keeps_only_the_verdict(monkeypatch):
    backend, calls = _gateway(monkeypatch, (200, {
        "providerId": "anthropic", "verdict": "no_credit", "message": KEY, "checkedAt": "now",
    }))
    result = _run(backend.opencode_key_check(_args(backend), None))
    assert result.model_dump() == {"providerId": "anthropic", "verdict": "no_credit"}
    call, = calls
    assert (call.method, call.url.path) == ("POST", f"{KEYS}/check")
    assert json.loads(call.content) == {"providerId": "anthropic", "apiKey": KEY}
    assert KEY not in str(call.url) and KEY not in str(call.headers)


@pytest.mark.parametrize("status,saved,verdict", [
    (200, True, "works"), (422, False, "refused"), (422, False, "expired"),
    (422, False, "no_credit"), (422, False, "not_reached"),
])
def test_save_is_one_request_with_one_verdict(monkeypatch, status, saved, verdict):
    backend, calls = _gateway(monkeypatch, (status, {
        "saved": saved, "check": {"providerId": "anthropic", "verdict": verdict, "message": KEY},
        "error": {"code": "key_check_failed", "message": KEY}, "providers": [_row("anthropic", "cred_1")],
    }))
    result = _run(backend.opencode_key_save(_args(backend), None))
    assert result.model_dump() == {"saved": saved, "verdict": verdict}
    call, = calls
    assert (call.method, call.url.path) == ("PUT", f"{KEYS}/anthropic")
    assert json.loads(call.content) == {"apiKey": KEY}
    # Asking the maker takes Nexus up to ten seconds, and the bridge gives up after thirty.
    assert 10 < backend.seen_timeouts[-1] < electron_bridge.INVOKE_TIMEOUT_SECONDS


def test_remove_names_the_one_key_and_never_a_sign_in(monkeypatch):
    backend, calls = _gateway(monkeypatch, (200, {"removed": True, "removedIds": ["cred_1"]}))
    assert _run(backend.opencode_key_remove(_remove_args(backend), None)).ok
    call, = calls
    assert (call.method, call.url.path, dict(call.url.params)) == (
        "DELETE", f"{KEYS}/anthropic", {"credentialId": "cred_1"},
    )


@pytest.mark.parametrize("reply,said", [
    ((401, {"error": KEY}), "Nexus lets only its owner do this, on the computer it runs on."),
    ((403, {"error": KEY}), "Nexus lets only its owner do this, on the computer it runs on."),
    ((400, {"error": KEY}), "This does not look like a whole key. Copy it again."),
    ((409, MISSING), "OpenCode is not installed on this computer."),
    ((404, {"error": KEY}), None),
    ((500, {"error": KEY}), None),
    ((200, {"saved": True}), None),
    ((200, {"saved": True, "verdict": "works", "check": {"providerId": "openai", "verdict": "works"}}), None),
    ((422, {"saved": True, "check": {"providerId": "anthropic", "verdict": KEY}}), None),
    ((422, {"saved": True, "check": {"providerId": "anthropic", "verdict": "refused"}}), None),
    (httpx.ReadTimeout(KEY), None),
])
def test_no_failure_repeats_the_key_or_the_answer(monkeypatch, caplog, reply, said):
    caplog.set_level(logging.DEBUG)
    backend, _ = _gateway(monkeypatch, reply)
    assert _refusal(backend.opencode_key_save(_args(backend), None)) == (
        said or "Lens could not confirm that the key was saved."
    )
    assert KEY not in caplog.text


@pytest.mark.parametrize("name", ["opencode_key_check", "opencode_key_save", "opencode_key_remove"])
def test_an_answer_that_was_lost_is_never_sent_again(monkeypatch, name):
    backend, calls = _gateway(monkeypatch, httpx.ReadTimeout("lost"))
    args = _remove_args(backend) if name.endswith("remove") else _args(backend)
    _refusal(getattr(backend, name)(args, None))
    assert len(calls) == 1


def test_an_expired_operator_token_gets_one_fresh_try(monkeypatch):
    works = {"saved": True, "check": {"providerId": "anthropic", "verdict": "works"}}
    backend, calls = _gateway(monkeypatch, (401, {"error": "expired"}), (200, works))
    assert _run(backend.opencode_key_save(_args(backend), None)).saved
    assert len(calls) == 2


@pytest.mark.parametrize("name", ["opencode_key_check", "opencode_key_save", "opencode_key_remove"])
def test_a_key_never_goes_to_a_gateway_the_person_was_not_looking_at(monkeypatch, name):
    backend, calls = _gateway(monkeypatch, (200, {}))
    args = _remove_args(backend) if name.endswith("remove") else _args(backend)
    backend._session_source_generation = "another"
    assert _refusal(getattr(backend, name)(args, None)) == "The connection to Nexus changed. Try again."
    assert not calls


@pytest.mark.parametrize("extra", [
    {}, {"providerId": "another"}, {"apiKey": [KEY]}, {"apiKey": KEY * 200}, {"note": KEY},
])
def test_the_arguments_do_not_show_the_key(extra):
    values = {"providerId": "anthropic", "apiKey": KEY, "expectedSourceGeneration": "one", **extra}
    if not extra:
        args = NexusOpenCodeKeyArgs(**values)
        assert KEY not in repr(args) and KEY not in str(args) and KEY not in str(args.model_dump())
        assert KEY not in args.model_dump_json()
        return
    with pytest.raises(ValueError) as error:
        NexusOpenCodeKeyArgs(**values)
    assert KEY not in str(error.value) and KEY not in repr(error.value)


@pytest.mark.parametrize("reply", [
    (200, {"saved": True, "check": {"providerId": "anthropic", "verdict": "works"}}), (500, {"error": KEY}),
])
@pytest.mark.parametrize("extra", [{}, {"note": KEY}])
def test_the_desktop_bridge_logs_no_arguments_even_when_slow(monkeypatch, caplog, reply, extra):
    caplog.set_level(logging.DEBUG)
    events = []
    monkeypatch.setattr(electron_bridge, "SLOW_INVOKE_THRESHOLD_MS", 0)
    monkeypatch.setattr(electron_bridge, "emit_lens_nexus_event", lambda **event: events.append(event))
    backend, _ = _gateway(monkeypatch, reply)
    lines = []

    class Lines(logging.Handler):
        def emit(self, record):
            lines.append(self.format(record) + repr(record.args))

    # The bridge's own logger, whatever levels an earlier import left behind.
    monkeypatch.setattr(electron_bridge, "logger", logging.Logger("bridge", logging.DEBUG))
    electron_bridge.logger.addHandler(Lines())
    # The name index is rebuilt by registry size, so it has to go back together with the registry.
    monkeypatch.setattr(command_module, "_NAME_INDEX", {})
    monkeypatch.setattr(command_module, "_NAME_INDEX_SIZE", -1)
    wire = "nexus.opencode_key_save"
    monkeypatch.setitem(command_module._REGISTRY, wire, command_module._ipc_wrap(wire, backend.opencode_key_save))
    answer = _run(electron_bridge._invoke_response({"type": "invoke", "id": 1, "command": wire, "args": {
        "providerId": "anthropic", "apiKey": KEY,
        "expectedSourceGeneration": backend._session_source_generation, **extra,
    }}, electron_bridge.ElectronAppHandle()))
    assert answer["ok"] is (reply[0] == 200 and not extra)
    assert events and wire in "".join(lines)
    assert KEY not in "".join(lines) and KEY not in caplog.text and KEY not in repr(events) and KEY not in repr(answer)


@pytest.mark.parametrize("method,path,allowed", [
    ("POST", f"{KEYS}/check", True), ("PUT", f"{KEYS}/openai", True), ("DELETE", f"{KEYS}/openai", True),
    ("GET", KEYS, False), ("POST", f"{KEYS}/openai", False), ("PUT", KEYS, False),
    ("PUT", f"{KEYS}/openai/more", False), ("DELETE", f"{KEYS}/../login", False),
])
def test_the_operator_token_is_used_only_for_changing_keys(method, path, allowed):
    if allowed:
        backend_module._validate_link_admin_request(method, path)
        return
    with pytest.raises(backend_module.PluginCommandError):
        backend_module._validate_link_admin_request(method, path)
