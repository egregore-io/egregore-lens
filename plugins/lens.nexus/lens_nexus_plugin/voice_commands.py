"""Nexus speech adapter. The phone never contacts the inference host."""
import asyncio
import base64
import hashlib
import json
from typing import Literal
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator

from lens.plugin import PluginCommandError


class Wire(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)


class Choose(Wire):
    type: Literal["speech-to-text", "text-to-speech"]


class Model(Choose):
    name: str = Field(min_length=1, max_length=128, pattern=r"^[\w./:-]+$")
    endpoint: str = Field(max_length=512)
    keyRef: str | None = Field(default=None, pattern=r"^secret://[A-Za-z0-9_.-]{1,100}$")
    enabled: bool = True

    @field_validator("endpoint")
    @classmethod
    def check_endpoint(cls, value: str) -> str:
        url = urlsplit(value)
        local = url.scheme == "http" and url.hostname in ("127.0.0.1", "::1", "localhost")
        if (not url.hostname or url.username is not None or url.query or url.fragment or
                url.port == 0 or "\\" in value or any(c.isspace() for c in value) or
                not (local or url.scheme == "https")):
            raise ValueError("Use an HTTPS endpoint without credentials, query or fragment.")
        return value.rstrip("/")


class Models(Wire):
    cleanupModel: Literal["codex", "claude", "off"] = "codex"
    models: list[Model] = Field(max_length=16)


class SetEnabled(Wire):
    id: str = Field(min_length=1, max_length=128)
    type: Literal["speech-to-text", "text-to-speech"] | None = None
    enabled: bool


class Binding(Wire):
    binding: str = Field(pattern=r"^[0-9a-f]{64}$")


class Selection(Binding):
    warming: bool = False


class Listen(Binding):
    audioBase64: str = Field(min_length=4, max_length=8 * 1024 * 1024)
    mimeType: Literal["audio/webm", "audio/ogg", "audio/mp4", "audio/wav"]


class Speak(Binding):
    text: str = Field(min_length=1, max_length=4096)


class Transcript(Wire):
    text: str = Field(max_length=65536)


class Audio(Wire):
    mimeType: Literal["audio/wav"] = "audio/wav"
    audioBase64: str


class VoiceCommands:
    def __init__(self, host, transport=None):
        self.host = host
        self.transport = transport

    async def voice_models(self) -> Models:
        # Explicitly removing all entries disables voice. Only a missing
        # setting inherits the local supervisor; reading it never wakes it.
        local = "http://127.0.0.1:8131/v1"
        return Models(cleanupModel=self.host.storage.get("speechCleanup", "codex"), models=self.host.storage.get("speechModels", [
            {"type": "speech-to-text", "name": "large-v3-turbo", "endpoint": local},
            {"type": "text-to-speech", "name": "kokoro", "endpoint": local},
        ]))

    async def voice_configure(self, body: Models) -> Models:
        self.host.storage.set("speechModels", body.model_dump()["models"])
        self.host.storage.set("speechCleanup", body.cleanupModel)
        if hasattr(self.host, "lanes"):
            self.host.lanes.set_now("lens.nexus/models", "registry.changed", "registry", {"changed": True})
        return body

    async def voice_model_set_enabled(self, body: SetEnabled) -> Models:
        """Turn one stored voice model on or off by name (T-1532)."""
        current = await self.voice_models()
        found = False
        models = []
        for model in current.models:
            if model.name == body.id and body.type in (None, model.type):
                model = model.model_copy(update={"enabled": body.enabled})
                found = True
            models.append(model)
        if not found:
            raise PluginCommandError("Voice model not found")
        return await self.voice_configure(Models(cleanupModel=current.cleanupModel, models=models))

    async def _select(self, kind: str) -> tuple[Model, str]:
        models = (await self.voice_models()).models
        model = next((m for m in models if m.type == kind and m.enabled), None)
        # No resolver until T-908. Never use a reference as a bearer or
        # fall back to anonymous service or a disabled model.
        if not model or model.keyRef:
            raise PluginCommandError("Voice unavailable")
        return model, hashlib.sha256(model.model_dump_json().encode()).hexdigest()

    async def voice_binding(self, body: Choose) -> Selection:
        model, binding = await self._select(body.type)
        # Only the local supervisor has a cold-start contract. Plain OpenAI
        # providers never receive probes, and no recording is buffered on boot.
        local = "http://127.0.0.1:8131"
        if model.endpoint in (local, local + "/v1"):
            try:
                async with httpx.AsyncClient(transport=self.transport, timeout=4, trust_env=False) as client:
                    response = await client.post(local + "/v1/ready")
                if response.status_code == 202:
                    return Selection(binding=binding, warming=True)
                if response.status_code != 204:
                    raise PluginCommandError("Voice unavailable")
            except httpx.HTTPError:
                raise PluginCommandError("Voice unavailable") from None
        return Selection(binding=binding)

    async def _post(self, binding, kind, route, limit, **kwargs):
        try:
            model, current = await self._select(kind)
            if binding != current:
                raise PluginCommandError("Voice unavailable")
            root = model.endpoint
            if not root.endswith("/v1"):
                root += "/v1"
            kwargs.setdefault("json" if "json" in kwargs else "data", {})["model"] = model.name
            async with asyncio.timeout(55), httpx.AsyncClient(
                transport=self.transport, timeout=httpx.Timeout(50, connect=5),
                trust_env=False, follow_redirects=False,
            ) as client:
                async with client.stream("POST", root + route, **kwargs) as response:
                    response.raise_for_status()
                    data = bytearray()
                    async for chunk in response.aiter_bytes():
                        if len(data) + len(chunk) > limit:
                            raise ValueError
                        data.extend(chunk)
                    return data
        except (OSError, TimeoutError, httpx.HTTPError, ValueError):
            raise PluginCommandError("Voice unavailable") from None

    async def voice_transcribe(self, body: Listen) -> Transcript:
        try:
            audio = base64.b64decode(body.audioBase64, validate=True)
            name = "voice." + body.mimeType.split("/")[1]
            reply = await self._post(body.binding, "speech-to-text", "/audio/transcriptions", 256 * 1024,
                                     files={"file": (name, audio, body.mimeType)})
            return Transcript(text=json.loads(reply)["text"])
        except (ValueError, KeyError, TypeError):
            raise PluginCommandError("Voice unavailable") from None

    async def voice_speak(self, body: Speak) -> Audio:
        audio = await self._post(body.binding, "text-to-speech", "/audio/speech", 8 * 1024 * 1024,
                                 json={"input": body.text, "response_format": "wav"})
        if audio[:4] != b"RIFF" or audio[8:12] != b"WAVE":
            raise PluginCommandError("Voice unavailable")
        return Audio(audioBase64=base64.b64encode(audio).decode("ascii"))
