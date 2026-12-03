"""T-661 per-agent and per-harness memory limit bridge tests."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.bridge_models import (
    NexusAgentMemorySettingsGetArgs,
    NexusAgentMemorySettingsSetArgs,
    NexusGlobalMemorySettings,
    NexusMemoryProfileOverride,
)

GATEWAY = "http://localhost:19999"
REAL_CLIENT = httpx.AsyncClient

SAMPLE_SETTINGS = {
    "defaults": {
        "memoryHigh": "2G",
        "memoryMax": "3G",
        "harnesses": {"agy": {"env": {"GOMEMLIMIT": "1500MiB", "GOGC": "50"}}},
    },
    "global": {"memoryHigh": "2G", "memoryMax": "3G"},
    "harnesses": {"agy": {"env": {"GOMEMLIMIT": "1500MiB", "GOGC": "50"}}},
    "agents": {"a_alpha": {"memoryHigh": "4G", "memoryMax": "6G"}},
    "applyPolicy": "next_natural_restart",
}


def _make_backend(monkeypatch, handler):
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
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: REAL_CLIENT(
            **{**kwargs, "transport": httpx.MockTransport(handler)}
        ),
    )
    return backend


def test_agent_memory_settings_get_and_set_roundtrip(monkeypatch):
    seen: list[tuple[str, str, dict | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content) if request.content else None
        seen.append((request.method, request.url.path, body))
        if request.url.path == "/api/v1/admin/settings/agent-memory":
            if request.method == "GET":
                return httpx.Response(200, json=SAMPLE_SETTINGS)
            if request.method == "PUT":
                assert request.headers.get("Authorization") == "Bearer test-admin-token"
                updated = dict(SAMPLE_SETTINGS)
                updated["global"] = body["global"]
                updated["harnesses"] = body["harnesses"]
                updated["agents"] = body["agents"]
                return httpx.Response(200, json=updated)
        return httpx.Response(404, json={"error": "not found"})

    backend = _make_backend(monkeypatch, handler)

    got = asyncio.run(
        backend.agent_memory_settings_get(
            NexusAgentMemorySettingsGetArgs(expectedGatewayUrl=GATEWAY),
            None,
        )
    )
    assert got.global_settings.memory_high == "2G"
    assert got.global_settings.memory_max == "3G"
    assert got.agents["a_alpha"].memory_max == "6G"
    assert got.apply_policy == "next_natural_restart"

    saved = asyncio.run(
        backend.agent_memory_settings_set(
            NexusAgentMemorySettingsSetArgs(
                expectedGatewayUrl=GATEWAY,
                **{
                    "global": NexusGlobalMemorySettings(
                        memoryHigh="2.5G", memoryMax="4G"
                    ),
                    "harnesses": {
                        "agy": NexusMemoryProfileOverride(
                            env={"GOMEMLIMIT": "1800MiB", "GOGC": "100"}
                        )
                    },
                    "agents": {
                        "a_alpha": NexusMemoryProfileOverride(
                            memoryHigh="5G", memoryMax="7G"
                        )
                    },
                },
            ),
            None,
        )
    )
    assert saved.global_settings.memory_high == "2.5G"
    assert saved.harnesses["agy"].env["GOGC"] == "100"
    assert saved.agents["a_alpha"].memory_max == "7G"
    assert seen[0][0] == "GET"
    assert seen[1][0] == "PUT"
    assert seen[1][2] == {
        "global": {"memoryHigh": "2.5G", "memoryMax": "4G"},
        "harnesses": {"agy": {"env": {"GOMEMLIMIT": "1800MiB", "GOGC": "100"}}},
        "agents": {"a_alpha": {"memoryHigh": "5G", "memoryMax": "7G"}},
    }


def test_agent_memory_settings_set_rejects_mismatched_gateway(monkeypatch):
    called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal called
        called = True
        return httpx.Response(200, json=SAMPLE_SETTINGS)

    backend = _make_backend(monkeypatch, handler)

    with pytest.raises(PluginCommandError):
        asyncio.run(
            backend.agent_memory_settings_set(
                NexusAgentMemorySettingsSetArgs(
                    expectedGatewayUrl="http://localhost:9999",
                    **{
                        "global": NexusGlobalMemorySettings(
                            memoryHigh="2G", memoryMax="3G"
                        ),
                    },
                ),
                None,
            )
        )
    assert not called
