import asyncio
import base64
import io
import wave
from types import SimpleNamespace

import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin.voice_commands import VoiceCommands
from lens_nexus_plugin.model_hub import ModelHub, Sentence, Upload, Route, Stream, Dictation


@pytest.mark.parametrize("mode", ["missing", "failure", "ok", "partial", "mismatch"])
def test_codex_managed_route(mode):
    calls = []

    async def speak(text):
        calls.append(text)
        if mode == "failure":
            raise TimeoutError
        yield bytes(100)
        if mode == "mismatch":
            provider.mismatched = True
            raise ValueError
        if mode == "partial":
            raise OSError

    def serve(request):
        calls.append(request.url.path)
        if request.url.path.endswith("ready"):
            return httpx.Response(204)
        wav = io.BytesIO()
        with wave.open(wav, "wb") as writer:
            writer.setparams((1, 2, 24000, 0, "NONE", ""))
            writer.writeframes(bytes(200))
        return httpx.Response(200, content=wav.getvalue())

    provider = SimpleNamespace(available=lambda: mode != "missing", ready=lambda: True, speak=speak)

    async def run():
        hub = ModelHub(VoiceCommands(SimpleNamespace(storage={})), httpx.MockTransport(serve), provider)
        entry = (await hub.model_registry()).models[1]
        assert entry.name == ("kokoro" if mode == "missing" else "Codex realtime")
        route = Route(name=entry.name, type=entry.type, revision=entry.revision)
        assert not (await hub.model_ready(route)).warming
        ref = await hub.model_speak(Sentence(**route.model_dump(), text="hello"))
        frame = await hub.model_pull(ref)
        with wave.open(io.BytesIO(base64.b64decode(frame.audioBase64))) as wav:
            assert wav.getframerate() == 24000
            assert wav.getnframes() == (100 if mode in ("missing", "failure") else 50)
        end = await hub.model_pull(ref)
        assert end.done and not end.failed
        assert calls == {
            "missing": ["/v1/ready", "/v1/audio/speech"],
            "ok": ["hello"], "partial": ["hello"], "mismatch": ["hello"],
            "failure": ["hello", "/v1/ready", "/v1/audio/speech"],
        }[mode]
        if mode == "mismatch":
            hub._retry_at = 0
            assert (await hub.model_registry()).models[1].location == "kokoro"
            next_ref = await hub.model_speak(Sentence(**route.model_dump(), text="next"))
            assert (await hub.model_pull(next_ref)).audioBase64
            assert (await hub.model_pull(next_ref)).done
            assert calls == ["hello", "/v1/ready", "/v1/audio/speech"]
    asyncio.run(run())


def test_old_renderer_cleanup_is_passthrough():
    from lens_nexus_plugin.model_hub import TextCleanup
    hub = ModelHub(VoiceCommands(SimpleNamespace(storage={})))
    voice = TextCleanup(text="raw dictation")
    assert asyncio.run(hub.model_cleanup(voice)).text == voice.text


def test_frames_stay_whole_and_registry_is_authoritative():
    async def run():
        wav = io.BytesIO()
        samples = bytes(540000)
        with wave.open(wav, "wb") as w:
            w.setparams((1, 2, 24000, 0, "NONE", ""))
            w.writeframes(samples)
        calls = []

        def respond(req):
            calls.append(req.url.path)
            if req.url.path.endswith("ready"):
                return httpx.Response(204)
            if req.url.path.endswith("transcriptions"):
                assert b"firstlast" in req.content
                return httpx.Response(200, json={"text": "test"})
            return httpx.Response(200, content=wav.getvalue())

        host = SimpleNamespace(storage={"speechCleanup": "off"})
        hub = ModelHub(VoiceCommands(host), httpx.MockTransport(respond))
        stt, tts = (await hub.model_registry()).models
        assert tts.location == "colab" and "endpoint" not in tts.model_dump()
        route = Route(name=tts.name, type=tts.type, revision=tts.revision)
        assert not (await hub.model_ready(route)).warming
        row = await hub.model_speak(Sentence(**route.model_dump(), text="hello"))
        output = bytearray()
        while True:
            frame = await hub.model_pull(row)
            if frame.done:
                break
            assert len(frame.audioBase64) < 500000
            with wave.open(io.BytesIO(base64.b64decode(frame.audioBase64))) as part:
                output.extend(part.readframes(part.getnframes()))
        assert output == samples
        row = await hub.model_listen(Dictation(name=stt.name, type=stt.type, revision=stt.revision))
        for i, chunk in enumerate([b"first", b"last"]):
            body = Upload(stream=row.stream, index=i, mimeType="audio/webm",
                          audioBase64=base64.b64encode(chunk).decode())
            await hub.model_upload(body)
            with pytest.raises(PluginCommandError):
                await hub.model_upload(body)
        await hub.model_finish(row)
        assert (await hub.model_pull(row)).text == "test"
        host.storage["speechModels"] = []
        with pytest.raises(PluginCommandError):
            await hub.model_ready(route)
        assert calls == ["/v1/ready", "/v1/audio/speech", "/v1/audio/transcriptions"]
    asyncio.run(run())


def test_whisper_returns_raw_without_running_cleanup(monkeypatch):
    requests = []

    def serve(req):
        if req.url.path.endswith("/transcriptions"):
            assert b"firstlast" in req.content and b"T-1311" in req.content and b"Nexus" in req.content
            return httpx.Response(200, json={"text": "hello sorry hallo"})
        raise AssertionError("Unexpected HTTP endpoint")

    async def cleanup(provider, messages):
        requests.append((provider, messages))
        if len(requests) == 2:
            raise TimeoutError()
        return "Hallo."

    monkeypatch.setattr("lens_nexus_plugin.subscription_cleanup.cleanup", cleanup)

    async def run():
        storage = {"speechModels": [
            {"name": "base", "type": "speech-to-text", "endpoint": "http://127.0.0.1:8131/v1"},
        ]}
        hub = ModelHub(VoiceCommands(SimpleNamespace(storage=storage)), httpx.MockTransport(serve))
        m = (await hub.model_registry()).models[0]
        row = await hub.model_listen(Dictation(name=m.name, type=m.type, revision=m.revision,
            before="Ask translator", selection="old", after="please", recent="T-1311"))
        await hub.model_upload(Upload(stream=row.stream, index=0, mimeType="audio/ogg",
            audioBase64=base64.b64encode(b"firstlast").decode()))
        await hub.model_finish(row)
        assert (await hub.model_pull(row)).text == "hello sorry hallo"
        assert requests == []
    asyncio.run(run())


def test_cancel_interrupts_provider_and_releases_handle():
    async def run():
        started, stopped = asyncio.Event(), asyncio.Event()

        async def slow(req):
            started.set()
            try:
                await asyncio.Future()
            finally:
                stopped.set()

        hub = ModelHub(VoiceCommands(SimpleNamespace(storage={})), httpx.MockTransport(slow))
        model = (await hub.model_registry()).models[1]
        row = await hub.model_speak(Sentence(name=model.name, type=model.type, revision=model.revision, text="hello"))
        await asyncio.wait_for(started.wait(), 1)
        await hub.model_cancel(Stream(stream=row.stream))
        await asyncio.wait_for(stopped.wait(), 1)
        assert not hub.streams
    asyncio.run(run())
