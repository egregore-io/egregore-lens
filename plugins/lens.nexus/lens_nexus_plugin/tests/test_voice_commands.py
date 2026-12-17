import asyncio
import base64
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from pydantic import ValidationError

from lens.plugin import PluginCommandError
from lens_nexus_plugin.voice_commands import Choose, Listen, Models, Speak, VoiceCommands


class Store(dict):
    set = dict.__setitem__


def entry(kind="speech-to-text", **overrides):
    return {"name": "whisper", "endpoint": "http://127.0.0.1:8000/v1/", "type": kind, **overrides}


def test_fresh_profile_uses_local_voice_until_explicitly_configured():
    calls = []

    def ready(request):
        calls.append((request.method, str(request.url)))
        return httpx.Response(204)

    async def run():
        host = SimpleNamespace(storage=Store())
        v = VoiceCommands(host, httpx.MockTransport(ready))
        models = (await v.voice_models()).models
        local = "http://127.0.0.1:8131/v1"
        assert [(m.type, m.name, m.endpoint, m.keyRef) for m in models] == [
            ("speech-to-text", "large-v3-turbo", local, None),
            ("text-to-speech", "kokoro", local, None),
        ]
        assert not calls and not host.storage
        for model in models:
            assert not (await v.voice_binding(Choose(type=model.type))).warming
        assert calls == [("POST", local + "/ready")] * 2
        for saved in [Models(models=[]), Models(models=[entry()])]:
            await v.voice_configure(saved)
            assert await VoiceCommands(host).voice_models() == saved
            with pytest.raises(PluginCommandError):
                await v.voice_binding(Choose(type="text-to-speech"))
        assert len(calls) == 2

    asyncio.run(run())


def test_cold_start_probes_only_the_local_voice_supervisor():
    def ready(request):
        assert request.url.path == "/v1/ready" and not request.content
        return httpx.Response(202)

    async def run():
        v = VoiceCommands(SimpleNamespace(storage=Store()), httpx.MockTransport(ready))
        await v.voice_configure(Models(models=[entry(endpoint="http://127.0.0.1:8131")]))
        assert (await v.voice_binding(Choose(type="speech-to-text"))).warming
    asyncio.run(run())


def test_round_trip_and_dispatch():
    calls = []
    def serve(request):
        calls.append(request.url.path)
        if len(calls) == 1:
            assert b"whisper" in request.content and b"fixture-audio" in request.content
            return httpx.Response(200, json={"text": "draft"})
        assert b"read this" in request.content and b"kokoro" in request.content
        return httpx.Response(200, content=b"RIFF0000WAVEfixture", headers={"content-type": "audio/wav"})

    async def run():
        host = SimpleNamespace(storage=Store())
        v = VoiceCommands(host, httpx.MockTransport(serve))
        await v.voice_configure(Models(models=[entry(), entry("text-to-speech", name="kokoro")]))
        assert (await VoiceCommands(host).voice_models()).models[1].name == "kokoro"
        mic = await v.voice_binding(Choose(type="speech-to-text"))
        speaker = await v.voice_binding(Choose(type="text-to-speech"))
        answer = await v.voice_transcribe(Listen(binding=mic.binding, mimeType="audio/webm",
            audioBase64=base64.b64encode(b"fixture-audio").decode()))
        assert answer.text == "draft"
        audio = await v.voice_speak(Speak(text="read this", binding=speaker.binding))
        await v.voice_configure(Models(models=[entry("text-to-speech", endpoint="https://other.test")]))
        with pytest.raises(PluginCommandError, match="Voice unavailable"):
            await v.voice_speak(Speak(text="changed endpoint", binding=speaker.binding))
        assert base64.b64decode(audio.audioBase64) == b"RIFF0000WAVEfixture"
        assert calls == ["/v1/audio/transcriptions", "/v1/audio/speech"]
    asyncio.run(run())


@pytest.mark.parametrize("bad", [
    {"endpoint": "http://public.example"}, {"endpoint": "https://a:b@node.example"},
    {"endpoint": "https://voice.example/?key=bad"}, {"keyRef": "raw-key"}, {"type": "chat"},
])
def test_invalid_settings(bad):
    with pytest.raises(ValidationError):
        Models(models=[entry(**bad)])


def test_unavailable_never_falls_back():
    calls = []
    def serve(request):
        calls.append(request.url.path)
        return httpx.Response(503, text="private error")
    async def run():
        v = VoiceCommands(SimpleNamespace(storage=Store()), httpx.MockTransport(serve))
        cases = [
            ([], "no text-to-speech model is enabled"),
            ([entry("text-to-speech", keyRef="secret://voice")], "API key"),
            ([entry("text-to-speech")], "speech service failed to respond"),
        ]
        for models, expected in cases:
            await v.voice_configure(Models(models=models))
            with pytest.raises(PluginCommandError, match=f"^Voice unavailable: .*{expected}") as exc_info:
                speaker = await v.voice_binding(Choose(type="text-to-speech"))
                await v.voice_speak(Speak(text="test", binding=speaker.binding))
            assert "private error" not in str(exc_info.value)
            assert "secret://voice" not in str(exc_info.value)
        assert calls == ["/v1/audio/speech"]
    asyncio.run(run())


@pytest.mark.loopback
def test_voice_commands_through_local_worker(monkeypatch):
    from aiohttp.test_utils import TestServer
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "voice-server"))
    from voice_server import create_app

    def listen(f, model):
        assert model == "large-v3-turbo" and f.read() == b"fixture"
        return "draft only"

    def speak(text, model, voice):
        assert model == "kokoro-82m" and text == "draft only"
        return b"RIFF0000WAVEfixture"

    async def run():
        v = VoiceCommands(SimpleNamespace(storage=Store()))
        async with TestServer(create_app(transcribe=listen, speak=speak)) as server:
            base = str(server.make_url("/v1"))
            await v.voice_configure(Models(models=[
                entry(name="large-v3-turbo", endpoint=base),
                entry("text-to-speech", name="kokoro-82m", endpoint=base),
            ]))
            mic = await v.voice_binding(Choose(type="speech-to-text"))
            speaker = await v.voice_binding(Choose(type="text-to-speech"))
            reply = await v.voice_transcribe(Listen(binding=mic.binding, mimeType="audio/webm",
                audioBase64=base64.b64encode(b"fixture").decode()))
            assert reply.text == "draft only"
            wave = await v.voice_speak(Speak(text=reply.text, binding=speaker.binding))
            assert base64.b64decode(wave.audioBase64) == b"RIFF0000WAVEfixture"

    asyncio.run(run())
