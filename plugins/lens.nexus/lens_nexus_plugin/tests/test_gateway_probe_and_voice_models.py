from __future__ import annotations

import socket
from types import SimpleNamespace

import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin.gateway_probe import GatewayProbeCommands, GatewayProbeRequest
from lens_nexus_plugin.model_hub import ModelHub, describe
from lens_nexus_plugin.voice_commands import Choose, Model, Models, VoiceCommands


class _MemoryStorage:
    def __init__(self, initial: dict | None = None) -> None:
        self._data = dict(initial or {})

    def get(self, key: str, default=None):
        return self._data.get(key, default)

    def set(self, key: str, value) -> None:
        self._data[key] = value


class _FakeLanes:
    def __init__(self) -> None:
        self.events: list[tuple] = []

    def set_now(self, *args) -> None:
        self.events.append(args)


@pytest.mark.asyncio
async def test_gateway_probe_ok_degraded_and_errors():
    # 1. Reachable 200 ok with name
    def ok_handler(request: httpx.Request) -> httpx.Response:
        assert request.url == httpx.URL("http://127.0.0.1:4100/api/v1/health")
        assert "authorization" not in {k.lower() for k in request.headers.keys()}
        return httpx.Response(200, json={"status": "ok", "name": "workstation"})

    cmds = GatewayProbeCommands(transport=httpx.MockTransport(ok_handler))
    res = await cmds.gateway_probe(GatewayProbeRequest(url="http://127.0.0.1:4100/"))
    dumped = res.model_dump(by_alias=True)
    assert dumped["reachable"] is True
    assert dumped["status"] == "ok"
    assert isinstance(dumped["latencyMs"], int) and dumped["latencyMs"] >= 0
    assert dumped["name"] == "workstation"
    assert dumped["error"] is None
    assert dumped["checkedAt"].endswith("Z")

    # 2. Degraded 503
    degraded_cmds = GatewayProbeCommands(
        transport=httpx.MockTransport(
            lambda _r: httpx.Response(503, json={"status": "degraded", "detail": "store_unavailable"})
        )
    )
    res_deg = await degraded_cmds.gateway_probe(GatewayProbeRequest(url="http://127.0.0.1:4100"))
    assert res_deg.reachable is False
    assert res_deg.status == "degraded"
    assert res_deg.latency_ms is not None
    assert res_deg.error == "store_unavailable"

    # 3. Redirect is not followed
    redir_cmds = GatewayProbeCommands(
        transport=httpx.MockTransport(
            lambda _r: httpx.Response(302, headers={"Location": "https://evil.example"})
        )
    )
    res_redir = await redir_cmds.gateway_probe(GatewayProbeRequest(url="https://gw.example"))
    assert res_redir.reachable is False
    assert res_redir.error == "Unexpected redirect"

    # 4. Timeout
    def timeout_handler(_r: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out")

    res_to = await GatewayProbeCommands(
        transport=httpx.MockTransport(timeout_handler)
    ).gateway_probe(GatewayProbeRequest(url="http://127.0.0.1:4100", timeoutMs=500))
    assert res_to.reachable is False
    assert res_to.status is None
    assert res_to.latency_ms is None
    assert res_to.error == "Timed out"

    # 5. DNS failure
    def dns_handler(_r: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("dns fail") from socket.gaierror(-2, "Name or service not known")

    res_dns = await GatewayProbeCommands(
        transport=httpx.MockTransport(dns_handler)
    ).gateway_probe(GatewayProbeRequest(url="https://nope.invalid"))
    assert res_dns.reachable is False
    assert res_dns.error == "Can't resolve address"

    # 6. Invalid / non-http(s) URL raises PluginCommandError
    with pytest.raises(PluginCommandError):
        await cmds.gateway_probe(GatewayProbeRequest(url="ftp://127.0.0.1:4100"))
    with pytest.raises(PluginCommandError):
        await cmds.gateway_probe(GatewayProbeRequest(url="http://user:pass@127.0.0.1:4100"))


@pytest.mark.asyncio
async def test_voice_model_enabled_flag_roundtrip_and_selection():
    # Legacy stored entry without `enabled` defaults to True.
    storage = _MemoryStorage(
        {
            "speechModels": [
                {"type": "speech-to-text", "name": "whisper-a", "endpoint": "http://127.0.0.1:8131/v1"},
            ]
        }
    )
    lanes = _FakeLanes()
    host = SimpleNamespace(storage=storage, lanes=lanes)
    voice = VoiceCommands(host)

    loaded = await voice.voice_models()
    assert len(loaded.models) == 1
    assert loaded.models[0].enabled is True
    assert describe(loaded.models[0]).enabled is True

    # Disable whisper-a and add enabled whisper-b -> _select picks whisper-b, never disabled whisper-a.
    updated = Models(
        cleanupModel="codex",
        models=[
            Model(type="speech-to-text", name="whisper-a", endpoint="http://127.0.0.1:8131/v1", enabled=False),
            Model(type="speech-to-text", name="whisper-b", endpoint="https://api.example/v1", enabled=True),
            Model(type="text-to-speech", name="kokoro", endpoint="http://127.0.0.1:8131/v1", enabled=False),
            Model(
                type="text-to-speech",
                name="vault-tts",
                endpoint="https://api.example/v1",
                keyRef="secret://tts-key",
                enabled=True,
            ),
        ],
    )
    await voice.voice_configure(updated)
    assert len(lanes.events) == 1

    reread = await voice.voice_models()
    assert [m.enabled for m in reread.models] == [False, True, False, True]

    selected_stt, _ = await voice._select("speech-to-text")
    assert selected_stt.name == "whisper-b"

    # Disabled kokoro is skipped; vault-tts has keyRef so _select raises Voice unavailable.
    with pytest.raises(PluginCommandError, match="Voice unavailable"):
        await voice._select("text-to-speech")

    # ModelHub registry reports enabled = model.enabled and not model.keyRef.
    hub = ModelHub(voice)
    registry = await hub.model_registry()
    by_name = {entry.name: entry.enabled for entry in registry.models}
    assert by_name == {
        "whisper-a": False,
        "whisper-b": True,
        "kokoro": False,
        "vault-tts": False,
    }


@pytest.mark.asyncio
async def test_voice_model_set_enabled_toggles_one_model_by_name():
    from lens_nexus_plugin.voice_commands import SetEnabled

    storage = _MemoryStorage({"speechModels": [
        {"type": "speech-to-text", "name": "whisper", "endpoint": "http://127.0.0.1:8131/v1"},
        {"type": "text-to-speech", "name": "kokoro", "endpoint": "http://127.0.0.1:8131/v1"},
    ]})
    lanes = _FakeLanes()
    voice = VoiceCommands(SimpleNamespace(storage=storage, lanes=lanes))
    got = await voice.voice_model_set_enabled(SetEnabled(id="whisper", enabled=False))
    assert [(m.name, m.enabled) for m in got.models] == [("whisper", False), ("kokoro", True)]
    assert [m["enabled"] for m in storage.get("speechModels")] == [False, True]
    assert len(lanes.events) == 1
    with pytest.raises(PluginCommandError, match="Voice model not found"):
        await voice.voice_model_set_enabled(SetEnabled(id="whisper", type="text-to-speech", enabled=True))
