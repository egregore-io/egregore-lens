"""nexus.voice_cleanup -> POST /api/v1/voice/cleanup over the local-operator link transport."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import httpx
import pydantic
import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.bridge_models import NexusVoiceCleanupArgs

GATEWAY = "http://localhost:19999"
REAL_CLIENT = httpx.AsyncClient
CLEANED = {
    "text": "Hello, fresh words.",
    "changed": True,
    "skipped": False,
    "reason": None,
    "model": "gpt-6-luna",
    "durationMs": 612,
}


def _make_backend(monkeypatch, handler, timeouts: list | None = None):
    monkeypatch.setenv("LENS_NEXUS_BEARER", "test-admin-token")
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", GATEWAY)
    values: dict = {}
    storage = SimpleNamespace(
        get=lambda key, default=None: values.get(key, default),
        set=lambda key, val: values.__setitem__(key, val),
    )
    backend = backend_module.NexusBackend(SimpleNamespace(storage=storage))

    async def resolve():
        return GATEWAY, "storage"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)

    def client(**kwargs):
        if timeouts is not None:
            timeouts.append(kwargs.get("timeout"))
        return REAL_CLIENT(**{**kwargs, "transport": httpx.MockTransport(handler)})

    monkeypatch.setattr(httpx, "AsyncClient", client)
    return backend


def _args(**context):
    return NexusVoiceCleanupArgs.model_validate(
        {"transcript": "um hello fresh words", **({"context": context} if context else {})}
    )


def test_voice_cleanup_posts_exact_body_with_operator_bearer(monkeypatch):
    seen: list[tuple[str, str, dict, str | None]] = []
    timeouts: list = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path, json.loads(request.content),
                     request.headers.get("authorization")))
        return httpx.Response(200, json=CLEANED)

    backend = _make_backend(monkeypatch, handler, timeouts)
    result = asyncio.run(backend.voice_cleanup(
        _args(before="Hi ", selection="", after=" bye", cue="sorry"), None))
    assert result.model_dump() == CLEANED
    assert seen == [(
        "POST", "/api/v1/voice/cleanup",
        {"transcript": "um hello fresh words",
         "context": {"before": "Hi ", "selection": "", "after": " bye", "cue": "sorry"}},
        "Bearer test-admin-token",
    )]
    assert timeouts == [backend_module._VOICE_CLEANUP_TIMEOUT_S] == [4.0]


def test_voice_cleanup_omits_absent_context_and_passes_fail_open_skip(monkeypatch):
    bodies: list[dict] = []
    skipped = {**CLEANED, "text": "um hello fresh words", "changed": False,
               "skipped": True, "reason": "unconfigured", "model": None}

    def handler(request: httpx.Request) -> httpx.Response:
        bodies.append(json.loads(request.content))
        return httpx.Response(200, json=skipped)

    backend = _make_backend(monkeypatch, handler)
    result = asyncio.run(backend.voice_cleanup(_args(), None))
    assert bodies == [{"transcript": "um hello fresh words"}]
    assert result.skipped is True and result.text == "um hello fresh words"


@pytest.mark.parametrize(
    ("status", "kind"),
    [(400, "user"), (401, "auth"), (403, "auth")],
)
def test_voice_cleanup_http_errors_surface(monkeypatch, status, kind):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, json={"error": {"code": "bad", "message": f"HTTP {status}"}})

    backend = _make_backend(monkeypatch, handler)
    with pytest.raises(PluginCommandError) as err:
        asyncio.run(backend.voice_cleanup(_args(), None))
    assert err.value.kind == kind


def test_voice_cleanup_timeout_surfaces(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out", request=request)

    backend = _make_backend(monkeypatch, handler)
    with pytest.raises(PluginCommandError):
        asyncio.run(backend.voice_cleanup(_args(), None))


def test_voice_cleanup_rejects_invalid_bodies_before_the_gateway():
    for bad in ({"transcript": ""}, {"transcript": "a" * 8193},
                {"transcript": "ok", "context": {"cue": "x" * 51}},
                {"transcript": "ok", "extra": True}):
        with pytest.raises(pydantic.ValidationError):
            NexusVoiceCleanupArgs.model_validate(bad)


def test_voice_cleanup_path_is_post_only_exact():
    allowed = backend_module._is_link_admin_path
    assert allowed("/api/v1/voice/cleanup", "POST")
    assert not allowed("/api/v1/voice/cleanup", "GET")
    assert not allowed("/api/v1/voice/cleanup/x", "POST")
    assert not allowed("/api/v1/voice", "POST")
