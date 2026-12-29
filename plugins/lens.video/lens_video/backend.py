"""Project-scoped CAS, chunked plugin-private media copies, offline captions, and local ffmpeg rendering."""
import asyncio
import base64
import hashlib
import json
import math
import os
import stat
import struct
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

CHUNK = 96 * 1024
LIMIT = 128 * 1024 * 1024
# Expanded state ceiling so multi-project libraries with captions/keyframes/queue history stay safe.
STATE_LIMIT = 1024 * 1024
HEADER = struct.Struct(">I24s")


class Request(BaseModel):
    scope: str = Field(default="", max_length=256)
    model_config = ConfigDict(strict=True, extra="forbid")


class Caption(Request):
    # Up to 120 seconds of mono 16 kHz 16-bit PCM encoded as base64.
    pcm: str = Field(min_length=4, max_length=5_200_000)
    model: str = Field(default="openai/whisper-base", max_length=128)


class Save(Request):
    state: dict[str, Any]
    expectedRevision: int = Field(ge=0)


class Begin(Request):
    size: int = Field(gt=0, le=LIMIT)
    mime: Literal[
        "video/webm", "video/mp4", "video/ogg", "video/quicktime",
        "audio/wav", "audio/mpeg", "audio/ogg", "audio/webm", "audio/mp4", "audio/x-wav",
    ]


class Media(Request):
    id: str = Field(pattern="^[a-f0-9]{32}$")


class Read(Media):
    offset: int = Field(ge=0, lt=LIMIT)


class Append(Read):
    data: str = Field(min_length=1, max_length=CHUNK * 4 // 3)


class RenderJobRef(Request):
    jobId: str = Field(pattern="^[A-Za-z0-9_-]{1,64}$")


class RenderClip(BaseModel):
    start: int = Field(ge=0)
    end: int = Field(gt=0)
    model_config = ConfigDict(strict=True, extra="forbid")


class RenderStem(BaseModel):
    id: str = Field(pattern="^[a-f0-9]{32}$")
    muted: bool = False
    level: int = Field(default=100, ge=0, le=100)
    model_config = ConfigDict(strict=True, extra="forbid")


class RenderCropSpan(BaseModel):
    start: int = Field(ge=0)
    end: int = Field(gt=0)
    crop: str = Field(default="", max_length=16)
    model_config = ConfigDict(strict=True, extra="forbid")


class RenderPictureOverlay(BaseModel):
    mediaId: str | None = Field(default=None, pattern="^[a-f0-9]{32}$")
    start: int = Field(ge=0)
    end: int = Field(gt=0)
    sourceStart: int = Field(default=0, ge=0)
    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.0, le=1.0)
    w: float = Field(gt=0.0, le=1.0)
    h: float = Field(gt=0.0, le=1.0)
    model_config = ConfigDict(strict=True, extra="forbid")


class RenderTextOverlay(BaseModel):
    text: str = Field(min_length=1, max_length=240)
    start: int = Field(ge=0)
    end: int = Field(gt=0)
    bottomPct: float = Field(default=6.0, ge=0.0, le=90.0)
    style: str = Field(default="Quiet title", max_length=32)
    model_config = ConfigDict(strict=True, extra="forbid")


class RenderChannelSections(BaseModel):
    eq: bool = False
    comp: bool = False
    noise: bool = False
    room: bool = False
    model_config = ConfigDict(strict=True, extra="forbid")


class RenderChannelStrip(BaseModel):
    db: float = Field(default=0.0, ge=-60.0, le=12.0)
    gain: float = Field(default=0.0, ge=-24.0, le=24.0)
    pan: float = Field(default=0.0, ge=-100.0, le=100.0)
    eq: list[float] = Field(default_factory=lambda: [0.0, 0.0, 0.0, 0.0], min_length=4, max_length=4)
    threshold: float = Field(default=-18.0, ge=-60.0, le=0.0)
    ratio: float = Field(default=3.0, ge=1.0, le=20.0)
    makeup: float = Field(default=0.0, ge=0.0, le=24.0)
    noise: float = Field(default=0.0, ge=0.0, le=100.0)
    deEss: float = Field(default=0.0, ge=0.0, le=100.0)
    reverb: float = Field(default=0.0, ge=0.0, le=100.0)
    delay: float = Field(default=0.0, ge=0.0, le=100.0)
    enabled: RenderChannelSections = Field(default_factory=RenderChannelSections)
    model_config = ConfigDict(strict=True, extra="forbid")

    @model_validator(mode="after")
    def _validate_eq(self) -> "RenderChannelStrip":
        for band in self.eq:
            if not math.isfinite(band) or band < -18.0 or band > 18.0:
                raise ValueError("channel eq band must be between -18 and 18 dB")
        return self


class RenderSoundLayer(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    mediaId: str = Field(pattern="^[a-f0-9]{32}$")
    muted: bool = False
    level: int = Field(default=100, ge=0, le=100)
    role: str = Field(default="", max_length=32)
    channel: RenderChannelStrip | None = None
    model_config = ConfigDict(strict=True, extra="forbid")


class RenderSoundClip(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    layerId: str = Field(min_length=1, max_length=64)
    mediaId: str = Field(pattern="^[a-f0-9]{32}$")
    start: int = Field(ge=0)
    end: int = Field(gt=0)
    sourceStart: int = Field(default=0, ge=0)
    fadeIn: float = Field(default=0.0, ge=0.0, le=3600.0)
    fadeOut: float = Field(default=0.0, ge=0.0, le=3600.0)
    level: int = Field(default=100, ge=0, le=150)
    role: str = Field(default="", max_length=32)
    channel: RenderChannelStrip | None = None
    model_config = ConfigDict(strict=True, extra="forbid")

    @model_validator(mode="after")
    def _validate_span(self) -> "RenderSoundClip":
        if self.end <= self.start:
            raise ValueError("soundClip end must be greater than start")
        return self


class RenderStart(RenderJobRef):
    mediaId: str | None = Field(default=None, pattern="^[a-f0-9]{32}$")
    basePictureHidden: bool = False
    width: int = Field(ge=16, le=4096)
    height: int = Field(ge=16, le=4096)
    fps: int = Field(default=30, ge=1, le=120)
    start: int = Field(ge=0)
    end: int = Field(gt=0)
    clips: list[RenderClip] = Field(min_length=1, max_length=256)
    speed: float = Field(default=1.0, ge=0.25, le=2.0)
    crop: str = Field(default="", max_length=16)
    cropSpans: list[RenderCropSpan] | None = Field(default=None, max_length=256)
    pictureOverlays: list[RenderPictureOverlay] | None = Field(default=None, max_length=64)
    textOverlays: list[RenderTextOverlay] | None = Field(default=None, max_length=128)
    soundLayers: list[RenderSoundLayer] | None = Field(default=None, max_length=64)
    soundClips: list[RenderSoundClip] | None = Field(default=None, max_length=256)
    masterDb: float | None = Field(default=None, ge=-60.0, le=12.0)
    filter: str = Field(default="Original", max_length=32)
    contrast: int = Field(default=100, ge=0, le=200)
    saturation: int = Field(default=100, ge=0, le=200)
    brightness: int = Field(default=100, ge=0, le=200)
    volume: int = Field(default=100, ge=0, le=100)
    fadeIn: int = Field(default=0, ge=0, le=108000)
    fadeOut: int = Field(default=0, ge=0, le=108000)
    captionsMode: Literal["Burn in", "Sidecar", "None"] = "Burn in"
    subtitlesVtt: str | None = Field(default=None, max_length=256 * 1024)
    stems: dict[Literal["Voice", "Music", "Effects"], RenderStem] | None = None
    duck: bool = False
    reduceNoise: bool = False


@contextmanager
def _file(path, mode):
    flags = {
        "rb": os.O_RDONLY,
        "xb": os.O_CREAT | os.O_EXCL | os.O_WRONLY,
        "ab": os.O_WRONLY | os.O_APPEND,
        "lock": os.O_RDWR | os.O_CREAT,
    }
    if path.is_symlink():
        raise ValueError("Invalid video storage entry")
    fd = os.open(
        path,
        flags[mode] | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0),
        0o600,
    )
    with os.fdopen(fd, "r+b" if mode == "lock" else mode) as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Invalid video storage entry")
        locked_nt = False
        if mode == "lock":
            if os.name == "nt":
                import msvcrt
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
                locked_nt = True
            else:
                import fcntl
                fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield stream
        finally:
            if locked_nt:
                import msvcrt
                os.lseek(fd, 0, os.SEEK_SET)
                try:
                    msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
                except OSError:
                    pass


def _replace_file(src: Path, dst: Path) -> None:
    if os.name != "nt":
        os.replace(src, dst)
        return
    for attempt in range(6):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if attempt == 5:
                raise
            time.sleep(0.015 * (attempt + 1))


def _read(root: Path):
    try:
        with _file(root / "library.json", "rb") as stream:
            data = stream.read(STATE_LIMIT + 128)
    except FileNotFoundError:
        return {"revision": 0, "state": None}
    value = json.loads(data)
    if type(value["revision"]) is not int or not isinstance(value["state"], dict):
        raise ValueError("Invalid video library")
    return value


def _save(root, body):
    state = json.dumps(body.state, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    if len(state) > STATE_LIMIT:
        raise ValueError("Video library exceeds 1 MiB")
    with _file(root / ".lock", "lock"):
        revision = _read(root)["revision"]
        if revision != body.expectedRevision:
            return {"revision": revision, "conflict": True}
        revision += 1
        temp = root / (uuid.uuid4().hex + ".tmp")
        try:
            with _file(temp, "xb") as stream:
                stream.write(b'{"revision":' + str(revision).encode() + b',"state":' + state + b'}')
                stream.flush()
                os.fsync(stream.fileno())
            _replace_file(temp, root / "library.json")
        finally:
            temp.unlink(missing_ok=True)
        return {"revision": revision, "conflict": False}


def _begin(root, body):
    key = uuid.uuid4().hex
    with _file(root / (key + ".part"), "xb") as stream:
        stream.write(HEADER.pack(body.size, body.mime.encode()))
    return {"id": key}


def _transfer(root, body, operation):
    part = root / (body.id + ".part")
    media = root / (body.id + ".media")
    if operation == "abort":
        part.unlink(missing_ok=True)
        return {}
    with _file(media if operation == "read" else part, "rb") as stream:
        size, mime = HEADER.unpack(stream.read(HEADER.size))
        actual = os.fstat(stream.fileno()).st_size - HEADER.size
        if not 0 < size <= LIMIT or not 0 <= actual <= size:
            raise ValueError("Invalid video length")
        if operation == "read":
            if actual != size or body.offset >= size:
                raise ValueError("Incomplete video")
            stream.seek(HEADER.size + body.offset)
            return {
                "size": size,
                "mime": mime.rstrip(b"\0").decode(),
                "data": base64.b64encode(stream.read(CHUNK)).decode(),
            }
    if operation == "append":
        payload = base64.b64decode(body.data, validate=True)
        if body.offset != actual or not payload or actual + len(payload) > size:
            raise ValueError("Unexpected video chunk")
        with _file(part, "ab") as out:
            out.write(payload)
    elif operation == "commit":
        if actual != size:
            raise ValueError("Incomplete video")
        with _file(part, "ab") as out:
            os.fsync(out.fileno())
        _replace_file(part, media)
    return {}


def _write_media(root, body, operation):
    with _file(root / ".lock", "lock"):
        return _transfer(root, body, operation)


def register(host):
    root = host.space("projects")
    try:
        runtime_root = host.space("runtime")
    except Exception:
        runtime_root = root / ".runtime"
        runtime_root.mkdir(mode=0o700, exist_ok=True)

    from .renderer import RenderManager
    renders = RenderManager(runtime_root)

    def space(body):
        if not body.scope:
            return root
        path = root / hashlib.sha256(body.scope.encode()).hexdigest()
        path.mkdir(mode=0o700, exist_ok=True)
        if path.is_symlink() or not path.is_dir():
            raise ValueError("Invalid video project space")
        return path

    async def library_load(body: Request):
        return await asyncio.to_thread(_read, space(body))

    async def library_save(body: Save):
        return await asyncio.to_thread(_save, space(body), body)

    async def media_begin(body: Begin):
        return await asyncio.to_thread(_begin, space(body), body)

    async def media_append(body: Append):
        return await asyncio.to_thread(_write_media, space(body), body, "append")

    async def media_commit(body: Media):
        return await asyncio.to_thread(_write_media, space(body), body, "commit")

    async def media_abort(body: Media):
        return await asyncio.to_thread(_write_media, space(body), body, "abort")

    async def media_read(body: Read):
        return await asyncio.to_thread(_transfer, space(body), body, "read")

    caption_lock = asyncio.Lock()

    async def speech_models(body: Request):
        from .captions import list_models
        return await asyncio.to_thread(list_models)

    async def caption_clip(body: Caption):
        from .captions import transcribe
        async with caption_lock:
            pcm = base64.b64decode(body.pcm, validate=True)
            return {"cues": await asyncio.to_thread(transcribe, pcm, body.model)}

    async def ffmpeg_status(body: Request):
        return await asyncio.to_thread(renders.ffmpeg_status)

    async def ffmpeg_ensure(body: Request):
        return await asyncio.to_thread(renders.ffmpeg_ensure)

    async def render_start(body: RenderStart):
        return await asyncio.to_thread(renders.start, space(body), body.model_dump())

    async def render_status(body: RenderJobRef):
        return await asyncio.to_thread(renders.status, space(body), body.jobId)

    async def render_cancel(body: RenderJobRef):
        return await asyncio.to_thread(renders.cancel, space(body), body.jobId)

    for command in (
        speech_models,
        caption_clip,
        ffmpeg_status,
        ffmpeg_ensure,
        render_start,
        render_status,
        render_cancel,
        library_load,
        library_save,
        media_begin,
        media_append,
        media_commit,
        media_abort,
        media_read,
    ):
        host.command(command)
