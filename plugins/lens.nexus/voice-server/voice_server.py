"""Standalone, loopback-only HTTP adapter. Model libraries are imported on demand."""
import asyncio
import hmac
import os
import tempfile
from typing import BinaryIO, Callable, Protocol

from aiohttp import BodyPartReader, web

from providers import AudioLimit, InvalidVoice, whisper

MAX_UPLOAD = 16 * 1024 * 1024
MAX_JSON = 32 * 1024
MAX_WAV = 8 * 1024 * 1024


class Transcribe(Protocol):
    def __call__(self, file: BinaryIO, model: str, *, initial_prompt: str | None = None) -> str: ...


Speak = Callable[[str, str, str | None], bytes]


def error(status, message):
    return web.json_response({"error": {"message": message}}, status=status)


def string(value, limit=128):
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ValueError()
    return value


async def read_upload(request, file):
    if request.content_type != "multipart/form-data":
        raise ValueError()
    reader = await request.multipart()
    seen = set()
    model = None
    prompt = None
    async for part in reader:
        if not isinstance(part, BodyPartReader) or part.name in seen:
            raise ValueError()
        seen.add(part.name)
        if part.name == "file":
            while data := await part.read_chunk():
                file.write(data)
        elif part.name == "model":
            model = string(await part.text())
        elif part.name == "prompt":
            raw = bytearray()
            while data := await part.read_chunk():
                if len(raw) + len(data) > 4096:
                    raise ValueError()
                raw.extend(data)
            prompt = raw.decode("utf-8")
            if len(prompt) > 1024:
                raise ValueError()
        elif part.name != "response_format" or await part.text() != "json":
            raise ValueError()
    if not file.tell() or not model:
        raise ValueError()
    file.seek(0)
    return model, prompt


async def read_speech(request):
    if request.content_type != "application/json":
        raise ValueError()
    data = await request.json()
    if not isinstance(data, dict) or data.get("response_format", "wav") != "wav":
        raise ValueError()
    voice = data.get("voice")
    return string(data.get("input"), 4096), string(data.get("model")), string(voice) if voice is not None else None


def create_app(*, transcribe: Transcribe = whisper, speak: Speak | None = None,
               api_key: str | None = None) -> web.Application:
    # Keep Whisper memory bounded independently of Kokoro. At most two
    # sentences may overlap (currently playing + next), including across users.
    whisper_slot = asyncio.Semaphore(1)
    speech_slots = asyncio.Semaphore(2)

    @web.middleware
    async def guard(request, handler):
        if api_key and not hmac.compare_digest(
            request.headers.get("Authorization", "").encode(), f"Bearer {api_key}".encode()
        ):
            return error(401, "Bearer authorization required.")
        if request.headers.get("Content-Encoding"):
            return error(415, "Use an uncompressed request body.")
        if request.content_length is None:
            return error(411, "Content-Length required.")
        limit = MAX_UPLOAD if request.path.endswith("/transcriptions") else MAX_JSON
        if request.content_length > limit:
            return error(413, "Request too large.")
        if request.path == "/ready":
            return await handler(request)
        busy = whisper_slot if request.path.endswith("/transcriptions") else speech_slots
        if busy.locked():
            return error(429, "Voice worker busy.")
        async with busy:
            try:
                return await handler(request)
            except web.HTTPException:
                raise
            except AudioLimit:
                return error(413, "Audio exceeds the worker limit.")
            except InvalidVoice:
                return error(400, "Unsupported voice.")
            except Exception:
                return error(500, "Speech provider failed.")

    async def transcription(request):
        with tempfile.NamedTemporaryFile() as file:
            try:
                model, prompt = await asyncio.wait_for(read_upload(request, file), timeout=30)
            except (ValueError, AssertionError, LookupError, asyncio.TimeoutError):
                return error(400, "Expected multipart file and model.")
            hints = {"initial_prompt": prompt} if prompt and prompt.strip() else {}
            text = await asyncio.to_thread(transcribe, file, model, **hints)
            if len(text) > 65536:
                return error(413, "Transcript too long.")
            return web.json_response({"text": text})

    async def speech(request):
        try:
            args = await asyncio.wait_for(read_speech(request), timeout=30)
        except (ValueError, LookupError, asyncio.TimeoutError):
            return error(400, "Expected model, input (1–4096 characters) and WAV format.")
        if speak is None:
            return error(503, "Speech synthesis is not configured.")
        audio = await asyncio.to_thread(speak, *args)
        if len(audio) > MAX_WAV:
            raise AudioLimit()
        return web.Response(body=audio, content_type="audio/wav")

    app = web.Application(client_max_size=MAX_UPLOAD, handler_args={"auto_decompress": False})
    app.router.add_post("/v1/audio/transcriptions", transcription)
    app.router.add_post("/v1/audio/speech", speech)
    app.middlewares.append(guard)
    return app


if __name__ == "__main__":
    from providers import kokoro

    provider = os.getenv("VOICE_TTS_PROVIDER", "")
    if provider not in ("", "kokoro"):
        raise SystemExit("Unsupported VOICE_TTS_PROVIDER")
    app = create_app(speak=kokoro if provider else None, api_key=os.getenv("VOICE_API_KEY"))
    web.run_app(app, host="127.0.0.1", port=int(os.getenv("VOICE_PORT", "8000")), access_log=None)
