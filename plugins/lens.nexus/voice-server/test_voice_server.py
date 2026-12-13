"""Offline HTTP contract checks: loopback socket, no model imports or recordings."""
import asyncio
import io
import sys
import threading
import unittest
import wave
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np
from aiohttp import FormData
from aiohttp.test_utils import TestClient, TestServer

import providers
import voice_server as server


def upload(data=b"placeholder", model="whisper-1"):
    body = FormData()
    if model is not None:
        body.add_field("model", model)
    body.add_field("file", data, filename="clip.webm", content_type="audio/webm")
    return body


def silence():
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setparams((1, 2, 24000, 0, "NONE", ""))
        wav.writeframes(b"\x00" * 16)
    return output.getvalue()


STT = "/v1/audio/transcriptions"
TTS = "/v1/audio/speech"
REQUEST = {"model": "tts-1", "input": "Read this", "response_format": "wav"}


class SpeechHTTP(unittest.IsolatedAsyncioTestCase):
    async def connect(self, **kwargs):
        client = TestClient(TestServer(server.create_app(**kwargs)))
        await client.start_server()
        self.addAsyncCleanup(client.close)
        return client

    async def test_transcription_uses_a_temporary_file_and_closes_it(self):
        transcribe = Mock(side_effect=lambda file, model: f"{model}: {file.read().decode()}")
        client = await self.connect(transcribe=transcribe)
        response = await client.post(STT, data=upload())
        self.assertEqual(response.status, 200)
        self.assertEqual(await response.json(), {"text": "whisper-1: placeholder"})
        self.assertTrue(transcribe.call_args.args[0].closed)

    async def test_speech_context_is_bounded_private_and_per_recording(self):
        transcribe = Mock(return_value="done")
        client = await self.connect(transcribe=transcribe)
        hint = "Project: Lens. Terms: T-1311, Kokoro, naïve, 音声. "
        data = upload()
        data.add_field("prompt", hint)
        reply = await client.post(STT, data=data)
        self.assertEqual(reply.status, 200)
        self.assertEqual(await reply.json(), {"text": "done"})
        self.assertEqual(transcribe.call_args.kwargs, {"initial_prompt": hint})
        self.assertEqual((await client.post(STT, data=upload())).status, 200)
        self.assertEqual(transcribe.call_args.kwargs, {})
        data = upload()
        data.add_field("prompt", "語" * 1024)
        self.assertEqual((await client.post(STT, data=data)).status, 200)
        for prompts in ((hint, hint), (hint + "x" * 1024,)):
            data = upload()
            for text in prompts:
                data.add_field("prompt", text)
            reply = await client.post(STT, data=data)
            self.assertEqual(reply.status, 400)
            self.assertNotIn(hint, await reply.text())
        self.assertEqual(transcribe.call_count, 3)

    async def test_failure_cleans_up_and_does_not_expose_provider_details(self):
        transcribe = Mock(side_effect=RuntimeError("private provider details"))
        client = await self.connect(transcribe=transcribe)
        response = await client.post(STT, data=upload())
        self.assertEqual(response.status, 500)
        self.assertTrue((await response.json())["error"]["message"])
        self.assertNotIn("private", await response.text())
        file = transcribe.call_args.args[0]
        self.assertTrue(file.closed)
        self.assertFalse(Path(file.name).exists())

    async def test_wav_and_optional_voice(self):
        wav = silence()
        speak = Mock(return_value=wav)
        client = await self.connect(speak=speak)
        for extra in ({}, {"voice": "af_heart"}):
            response = await client.post(TTS, json={**REQUEST, **extra})
            self.assertEqual(response.status, 200)
            self.assertEqual(response.content_type, "audio/wav")
            self.assertEqual(await response.read(), wav)
            speak.assert_called_with(REQUEST["input"], REQUEST["model"], extra.get("voice"))

    async def test_optional_key_applies_to_both_routes(self):
        speak = Mock(return_value=silence())
        client = await self.connect(api_key="fixture", speak=speak)
        for route in (STT, TTS):
            response = await client.post(route, json=REQUEST)
            self.assertEqual(response.status, 401)
        speak.assert_not_called()
        response = await client.post(TTS, json=REQUEST, headers={"Authorization": "Bearer fixture"})
        self.assertEqual(response.status, 200)

    async def test_invalid_or_excessive_input_never_reaches_providers(self):
        provider = Mock()
        client = await self.connect(transcribe=provider, speak=provider)
        for data in (upload(b""), upload(model=None), upload(model=" ")):
            self.assertEqual((await client.post(STT, data=data)).status, 400)
        for data in ({}, [], {"input": "x"}, {**REQUEST, "input": "  "},
                     {**REQUEST, "input": "x" * 4097}, {**REQUEST, "response_format": "mp3"}):
            self.assertEqual((await client.post(TTS, json=data)).status, 400)
        with patch.object(server, "MAX_UPLOAD", 64):
            self.assertEqual((await client.post(STT, data=upload())).status, 413)
        provider.assert_not_called()

    async def test_unconfigured_tts_does_not_import_a_model(self):
        client = await self.connect()
        self.assertEqual((await client.post(TTS, json=REQUEST)).status, 503)

    async def test_oversized_responses_are_rejected(self):
        client = await self.connect(transcribe=lambda *_: "x" * 65537, speak=lambda *_: silence())
        self.assertEqual((await client.post(STT, data=upload())).status, 413)
        with patch.object(server, "MAX_WAV", 10):
            self.assertEqual((await client.post(TTS, json=REQUEST)).status, 413)

    async def test_whisper_and_kokoro_have_independent_slots(self):
        entered, release = threading.Event(), threading.Event()

        def transcribe(file, model):
            entered.set()
            release.wait(timeout=3)
            return "done"

        client = await self.connect(transcribe=transcribe, speak=lambda *_: silence())
        request = asyncio.create_task(client.post(STT, data=upload()))
        try:
            self.assertTrue(await asyncio.to_thread(entered.wait, 2))
            self.assertEqual((await client.post(TTS, json=REQUEST)).status, 200)
            self.assertEqual((await client.post(STT, data=upload())).status, 429)
        finally:
            release.set()
            self.assertEqual((await request).status, 200)

    async def test_two_overlapping_sentences_and_bounded_inference(self):
        overlap, release = threading.Barrier(3), threading.Event()
        def speak(*_):
            overlap.wait(timeout=3)
            release.wait(timeout=3)
            return silence()

        client = await self.connect(speak=speak)
        calls = [asyncio.create_task(client.post(TTS, json=REQUEST)) for _ in range(2)]
        try:
            await asyncio.to_thread(overlap.wait, 2)
            self.assertEqual((await client.post(TTS, json=REQUEST)).status, 429)
        finally:
            release.set()
            self.assertEqual([reply.status for reply in await asyncio.gather(*calls)], [200, 200])


class ProviderAdapters(unittest.TestCase):
    def test_whisper_defaults_to_cpu_int8_and_respects_explicit_turbo(self):
        model = Mock()
        self.addCleanup(providers._whisper.cache_clear)
        with patch.dict(sys.modules, faster_whisper=SimpleNamespace(WhisperModel=model)):
            for env, expected in (
                ({}, ("base", "cpu", "int8")),
                ({"VOICE_WHISPER_MODEL": "small"}, ("small", "cpu", "int8")),
                ({"VOICE_WHISPER_DEVICE": "cuda", "VOICE_WHISPER_MODEL": "large-v3-turbo"},
                 ("large-v3-turbo", "cuda", "default")),
            ):
                with self.subTest(env=env), patch.dict(providers.os.environ, env, clear=True):
                    providers._whisper.cache_clear()
                    providers._whisper()
                    name, device, compute = expected
                    model.assert_called_with(name, device=device, compute_type=compute)

    def test_kokoro_defaults_to_cpu_with_whisper_on_gpu(self):
        pipeline = Mock()
        providers._kokoro.cache_clear()
        self.addCleanup(providers._kokoro.cache_clear)
        with patch.dict(sys.modules, kokoro=SimpleNamespace(KPipeline=pipeline)), patch.dict(
            providers.os.environ, {"VOICE_WHISPER_DEVICE": "cuda"}, clear=True
        ):
            providers._kokoro()
            pipeline.assert_called_once_with(lang_code="a", device="cpu")

    def test_whisper_joins_lazy_segments_and_caps_resampler_flush(self):
        av = Mock()
        av.open.return_value = nullcontext(SimpleNamespace(decode=lambda **_: iter([object()])))
        frame = SimpleNamespace(samples=2, to_ndarray=lambda: np.zeros(2))
        av.AudioResampler.return_value.resample.side_effect = [[frame], [frame]]
        with patch.dict(sys.modules, {"av": av}), patch.object(providers, "_whisper") as model:
            model.return_value.transcribe.return_value = (iter([SimpleNamespace(text=" Hello"), SimpleNamespace(text=" world")]), None)
            self.assertEqual(providers.whisper(io.BytesIO(), "whisper-1"), "Hello world")
            self.assertEqual(model.return_value.transcribe.call_args.args[0].size, 4)
            av.AudioResampler.return_value.resample.side_effect = [[frame], [frame]]
            providers.whisper(io.BytesIO(), "base", initial_prompt="Lens, Kai, T-1311")
            self.assertEqual(model.return_value.transcribe.call_args.kwargs,
                             {"initial_prompt": "Lens, Kai, T-1311"})
            av.AudioResampler.return_value.resample.side_effect = [[frame], [SimpleNamespace(samples=16000 * 120)]]
            with self.assertRaises(providers.AudioLimit):
                providers.whisper(io.BytesIO(), "whisper-1")

    def test_optional_kokoro_merges_chunks_into_a_single_wav(self):
        with patch.object(providers, "_kokoro") as pipeline:
            pipeline.return_value.return_value = [(None, None, [0., 0.]), (None, None, [0.])]
            result = providers.kokoro("Hello", "tts-1", None)
            pipeline.return_value.assert_called_once_with("Hello", voice="af_heart")
            with wave.open(io.BytesIO(result), "rb") as wav:
                self.assertEqual((wav.getframerate(), wav.getnchannels(), wav.getnframes()), (24000, 1, 3))
            with self.assertRaises(providers.InvalidVoice):
                providers.kokoro("Hello", "tts-1", "custom.pt")
