"""Model-hub extension: desktop routing for authenticated Lens plugin calls.

A client sees aliases and revisions, not network endpoints. Streams live only in
the current plugin instance. Each read is flow control for the producer.
"""
import asyncio
from contextlib import aclosing
import base64
import hashlib
import io
import json
from pathlib import Path
import secrets
from typing import ClassVar, Literal
import wave

import httpx
from pydantic import Field

from lens.plugin import PluginCommandError
from .voice_commands import Choose, Model, Transcript, VoiceCommands, Wire


class Route(Choose):
    name: str = Field(min_length=1, max_length=128)
    revision: str = Field(pattern="^[0-9a-f]{64}$")


class Entry(Route):
    location: str
    enabled: bool


class ComposerContext(Wire):
    before: str = Field(default="", max_length=1024)
    selection: str = Field(default="", max_length=1024)
    after: str = Field(default="", max_length=1024)


class TextCleanup(Transcript, ComposerContext):
    cue: ClassVar[str] = "sorry"


class Dictation(Route, ComposerContext):
    recent: str = Field(default="", max_length=800)
    cue: str = Field(default="sorry", max_length=50)


class Registry(Wire):
    cleanupModel: Literal["codex", "claude", "off"]
    models: list[Entry]


class Ready(Wire):
    warming: bool = False


class Readiness(Route):
    prewarm: bool = False


class Sentence(Route):
    text: str = Field(min_length=1, max_length=240)
    more: bool = False


class Stream(Wire):
    stream: str = Field(pattern="^[0-9a-f]{48}$")


class Upload(Stream):
    index: int = Field(ge=0, le=1023)
    mimeType: Literal["audio/webm", "audio/ogg", "audio/mp4", "audio/wav"]
    audioBase64: str = Field(min_length=4, max_length=131072)


class Frame(Wire):
    done: bool = False
    warming: bool = False
    audioBase64: str = ""
    text: str = ""
    failed: bool = False


def managed(model: Model):
    return model.endpoint in ("http://127.0.0.1:8131", "http://127.0.0.1:8131/v1")


def describe(model: Model):
    return Entry(name=model.name, type=model.type, enabled=bool(model.enabled) and not model.keyRef,
                 location="colab" if managed(model) else "custom",
                 revision=hashlib.sha256(model.model_dump_json().encode()).hexdigest())


class Session:
    def __init__(self, route: Route):
        self.route = route
        self.queue = asyncio.Queue(maxsize=3)
        self.task = None
        self.expiry = None
        self.upload = asyncio.Queue(maxsize=8)
        self.received = 0
        self.finished = False
        self.index = 0
        self.mime = ""
        self.reading = False


class ModelHub:
    def __init__(self, voice: VoiceCommands, transport=None, realtime=None):
        self.voice = voice
        self.transport = transport
        self.streams: dict[str, Session] = {}
        self.realtime = realtime
        self._probe = None
        self._retry_at = 0.0
        self._location = "Codex"

    async def _entry(self, model):
        entry = describe(model)
        if (not self.realtime or not entry.enabled or entry.type != "text-to-speech"
                or not managed(model) or model.name != "kokoro"):
            return entry
        if self._probe is None:
            self._probe = asyncio.create_task(asyncio.to_thread(self.realtime.available))
        if not await asyncio.shield(self._probe):
            return entry
        return Entry(name="Codex realtime", type=entry.type, enabled=True,
                     location=self._location,
                     revision=hashlib.sha256(("codex:" + entry.revision).encode()).hexdigest())

    def _cooling(self):
        return (getattr(self.realtime, "mismatched", False) is True
                or asyncio.get_running_loop().time() < self._retry_at)

    def _using(self, provider):
        if self._location != provider:
            self._location = provider
            lanes = getattr(self.voice.host, "lanes", None)
            if lanes is not None:
                lanes.set_now("lens.nexus/models", "registry.changed", "registry", {"changed": True})

    async def model_registry(self) -> Registry:
        settings = await self.voice.voice_models()
        return Registry(models=[await self._entry(m) for m in settings.models], cleanupModel=settings.cleanupModel)

    async def resolve(self, route: Route) -> Model:
        for model in (await self.voice.voice_models()).models:
            entry = await self._entry(model)
            if (entry.type, entry.name) == (route.type, route.name):
                if entry.enabled and entry.revision == route.revision:
                    return model
                break
        raise PluginCommandError("Model changed or unavailable")

    def client(self, model, timeout=120):
        root = model.endpoint
        transport = self.transport
        if managed(model):
            path = Path.home() / ".local/state/egregore-lens/model-hub/voice.sock"
            transport = transport or httpx.AsyncHTTPTransport(uds=str(path))
            root = "http://localhost/v1"
        if not root.endswith("/v1"):
            root += "/v1"
        return httpx.AsyncClient(base_url=root, transport=transport, timeout=timeout,
                                 trust_env=False, follow_redirects=False)

    async def model_ready(self, body: Readiness) -> Ready:
        model = await self.resolve(body)
        if getattr(body, "prewarm", False):
            if body.name != model.name and not self._cooling():
                self.realtime.warm()
            return Ready()
        if not managed(model) or (body.name != model.name and not self._cooling() and self.realtime.ready()):
            return Ready()
        return await self._worker_ready(model)

    async def _worker_ready(self, model):
        try:
            async with self.client(model, 4) as client:
                response = await client.post("ready")
                if response.status_code in (202, 204):
                    return Ready(warming=response.status_code == 202)
        except httpx.HTTPError:
            pass
        raise PluginCommandError("Voice worker unreachable")

    def _open(self, route):
        if len(self.streams) >= 12:
            raise PluginCommandError("Too many voice streams")
        ref = Stream(stream=secrets.token_hex(24))
        self.streams[ref.stream] = Session(route)
        return ref, self._get(ref)

    def _get(self, ref):
        session = self.streams.get(ref.stream)
        if session is None:
            raise PluginCommandError("Voice stream closed")
        if session.expiry:
            session.expiry.cancel()
        session.expiry = asyncio.get_running_loop().call_later(90, self._close, ref.stream)
        return session

    def _close(self, key):
        session = self.streams.pop(key, None)
        if session:
            session.expiry.cancel()
            if session.task:
                session.task.cancel()
            if session.queue.empty():
                session.queue.put_nowait(Frame(done=True, failed=True))

    async def model_cancel(self, body: Stream) -> Frame:
        self._close(body.stream)
        return Frame(done=True)

    async def model_speak(self, body: Sentence) -> Stream:
        if body.type != "text-to-speech":
            raise PluginCommandError("Not a speech model")
        model = await self.resolve(body)
        ref, session = self._open(Route(name=body.name, type=body.type, revision=body.revision))
        session.task = asyncio.create_task(self._produce(session, model, body.text, body.more))
        return ref

    async def model_listen(self, body: Dictation) -> Stream:
        if body.type != "speech-to-text":
            raise PluginCommandError("Not a transcription model")
        await self.resolve(body)
        ref, session = self._open(body)
        return ref

    async def model_upload(self, body: Upload) -> Stream:
        session = self._get(body)
        if (session.finished or session.route.type != "speech-to-text" or body.index != session.index
                or (session.mime and session.mime != body.mimeType)):
            raise PluginCommandError("Unexpected audio frame")
        model = await self.resolve(session.route)
        try:
            data = base64.b64decode(body.audioBase64, validate=True)
            if not data or session.received + len(data) > 6 * 1024 * 1024:
                raise ValueError
        except ValueError:
            self._close(body.stream)
            raise PluginCommandError("Invalid recording") from None
        session.mime = body.mimeType
        session.received += len(data)
        session.index += 1
        if not session.task:
            session.task = asyncio.create_task(self._produce(session, model))
        await self._enqueue(body, session, data)
        return Stream(stream=body.stream)

    async def _enqueue(self, body, session, data):
        try:
            if session.task.done():
                raise TimeoutError
            await asyncio.wait_for(session.upload.put(data), timeout=5)
        except TimeoutError:
            self._close(body.stream)
            raise PluginCommandError("Transcription unavailable") from None

    async def model_finish(self, body: Stream) -> Stream:
        session = self._get(body)
        if session.finished or not session.received:
            raise PluginCommandError("Invalid recording")
        await self.resolve(session.route)
        session.finished = True
        await self._enqueue(body, session, None)
        return body

    async def model_pull(self, body: Stream) -> Frame:
        session = self._get(body)
        if not session.task or session.reading or (session.received and not session.finished):
            raise PluginCommandError("Unexpected stream read")
        session.reading = True
        try:
            try:
                frame = await asyncio.wait_for(session.queue.get(), 8)
            except TimeoutError:
                return Frame()  # Keep a slow inference outside the bridge invoke deadline.
            await self.resolve(session.route)
            if frame.done:
                self._close(body.stream)
            return frame
        except BaseException:
            self._close(body.stream)
            raise
        finally:
            session.reading = False

    async def _realtime(self, session, text, more):
        sent = False
        try:
            async with aclosing(self.realtime.speak(text)) as source:
                async for pcm in source:
                    if not sent:
                        self._using("Codex")
                    if more and not sent:
                        self.realtime.warm()
                    for offset in range(0, len(pcm), 48000):
                        wav = io.BytesIO()
                        with wave.open(wav, "wb") as writer:
                            writer.setparams((1, 2, 24000, 0, "NONE", ""))
                            writer.writeframes(pcm[offset:offset + 48000])
                        await session.queue.put(Frame(audioBase64=base64.b64encode(wav.getvalue()).decode()))
                        sent = True
                if not sent:
                    raise ValueError
        except Exception:
            self._retry_at = asyncio.get_running_loop().time() + 60
            self._using("kokoro")
            # Never replay an audible sentence. Future sentences use Kokoro.
            if not sent:
                return False
        await session.queue.put(Frame(done=True))
        return True

    async def _produce(self, session, model, text=None, more=False):
        try:
            if text is not None and session.route.name != model.name:
                if not self._cooling() and not self.realtime.ready():
                    await self.realtime.wait_pending()
                    await self.resolve(session.route)
                if not self._cooling() and self.realtime.ready() and await self._realtime(session, text, more):
                    return
                self._using("kokoro")
                async with asyncio.timeout(900):
                    while (await self._worker_ready(model)).warming:
                        await session.queue.put(Frame(warming=True))
                        await asyncio.sleep(2)
                        await self.resolve(session.route)
            async with asyncio.timeout(125 if text is not None else 210), self.client(model) as client:
                if text is not None:
                    async with client.stream("POST", "audio/speech", json={
                        "model": model.name, "input": text, "response_format": "wav",
                    }) as response:
                        response.raise_for_status()
                        await stream_wave(response, session.queue)
                    terminal = Frame(done=True)
                else:
                    boundary = secrets.token_hex(24)
                    headers = {"Content-Type": "multipart/form-data; boundary=" + boundary}
                    async with client.stream("POST", "audio/transcriptions", headers=headers,
                                             content=multipart(session, model, boundary)) as response:
                        response.raise_for_status()
                        raw = bytearray()
                        async for block in response.aiter_bytes():
                            raw.extend(block)
                            if len(raw) > 262144:
                                raise ValueError
                    transcript = json.loads(raw)["text"]
                    if not isinstance(transcript, str) or len(transcript) > 65536:
                        raise ValueError
                    terminal = Frame(text=transcript, done=True)
        except Exception:
            terminal = Frame(done=True, failed=True)
        await session.queue.put(terminal)

    async def model_cleanup(self, body: TextCleanup) -> Transcript:
        # Pre-upgrade renderers can still invoke this command until reload.
        # Cleanup now belongs exclusively to the Gateway before_send hook.
        return Transcript(text=body.text)


async def multipart(session, model, boundary):
    # Only finalize a complete recording. The managed worker discards any
    # partial upload when cancellation closes the private connection.
    ext = session.mime.split("/")[1]
    if managed(model) and isinstance(session.route, Dictation):
        hint = ("Egregore, Lens, Nexus, Action Board, Bob, vega, kalman, rudy, trisha, "
                "ticket IDs like T-1311. " + session.route.recent)[-1024:]
        yield (f'--{boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n'
               f'{hint}\r\n').encode()
    yield (f'--{boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n'
           f'{model.name}\r\n--{boundary}\r\n'
           f'Content-Disposition: form-data; name="file"; filename="voice.{ext}"\r\n'
           f'Content-Type: {session.mime}\r\n\r\n').encode()
    while (block := await session.upload.get()) is not None:
        yield block
    yield f"\r\n--{boundary}--\r\n".encode()


async def stream_wave(response, queue):
    # Parse the RIFF header as soon as it arrives. Frame whole PCM samples
    # into small independent WAVs so the bridge never compacts a base64 string.
    pending = bytearray()
    params = None
    total = sent = 0
    async for chunk in response.aiter_bytes():
        total += len(chunk)
        if total > 8 * 1024 * 1024:
            raise ValueError
        pending.extend(chunk)
        if params is None:
            source = io.BytesIO(pending)
            try:
                with wave.open(source) as reader:
                    params = reader.getparams()
            except (EOFError, wave.Error):
                if len(pending) > 65536:
                    raise
                continue
            del pending[:source.tell()]
            stride = params.nchannels * params.sampwidth
            if not params.nframes or not 1 <= stride <= 8:
                raise ValueError
            remaining = params.nframes * stride
        while len(pending) >= min(remaining, 24000 * stride) and remaining:
            length = min(remaining, 24000 * stride)
            output = io.BytesIO()
            with wave.open(output, "wb") as part:
                part.setparams(params._replace(nframes=length // stride))
                part.writeframes(pending[:length])
            await queue.put(Frame(audioBase64=base64.b64encode(output.getvalue()).decode()))
            del pending[:length]
            remaining -= length
            sent += length
    if not sent or remaining:
        raise ValueError
