"""One ephemeral Codex app-server session per read-aloud sentence.

Only explicit speech and its verbatim turn trigger receive the sentence. Never issue a turn or accept a server
request. Codex owns its login; Lens sees neither auth tokens nor stderr.
"""
import asyncio
import atexit
import base64
from contextlib import aclosing
import json
import logging
import os
from pathlib import Path
import re
import signal
import shutil
import subprocess
from tempfile import TemporaryDirectory


from . import speech_wording


class TranscriptMismatch(ValueError):
    pass


_groups = set()


def _kill_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    finally:
        _groups.discard(pid)


@atexit.register
def _exit_cleanup():
    for pid in tuple(_groups):
        _kill_group(pid)


async def _spawn(*args, **kwargs):
    # Cancellation during create_subprocess_exec must not lose the handle.
    launch = asyncio.create_task(asyncio.create_subprocess_exec(*args, **kwargs))
    try:
        proc = await asyncio.shield(launch)
    except asyncio.CancelledError:
        proc = await launch
        _kill_group(proc.pid)
        await proc.wait()
        raise
    _groups.add(proc.pid)
    return proc


_PREFIX = "thread/realtime/"
_PEER = Path(__file__).with_name("speech_peer.cjs")


def _chrome():
    return shutil.which("google-chrome") or shutil.which("chromium")


def _env():
    names = ("HOME", "PATH", "LANG", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "CODEX_HOME")
    return {key: os.environ[key] for key in names if key in os.environ}


_MCP_SECTION_RE = re.compile(
    r'^\s*\[\s*mcp_servers\s*\.\s*(?:"((?:[^"\\]|\\.)+)"|\'([^\']+)\'|([A-Za-z0-9_-]+))(?:\s*\.|\s*\])',
    re.MULTILINE,
)


def _configured_mcp_server_names(codex_home: Path | None = None) -> list[str]:
    """Return configured [mcp_servers.<name>] keys from Codex config.toml.

    Reads only config.toml server names (never auth.json) so Read Aloud can
    disable every user MCP server via `-c mcp_servers={...}` while leaving
    CODEX_HOME and Codex's own auth.json refresh untouched (T-1874).
    """
    home = codex_home or Path(os.environ.get("CODEX_HOME") or (Path.home() / ".codex"))
    config_path = home / "config.toml"
    try:
        raw = config_path.read_text(encoding="utf-8")
    except OSError:
        return []
    try:
        import tomllib

        parsed = tomllib.loads(raw)
        servers = parsed.get("mcp_servers")
        if isinstance(servers, dict):
            return sorted(str(name) for name in servers.keys() if str(name))
        return []
    except Exception:
        # Fallback for Python < 3.11 or partial TOML: extract table headers only.
        seen: list[str] = []
        for match in _MCP_SECTION_RE.finditer(raw):
            name = match.group(1) or match.group(2) or match.group(3)
            if name:
                if match.group(1):
                    try:
                        name = json.loads(f'"{name}"')
                    except ValueError:
                        pass
                if name not in seen:
                    seen.append(name)
        return sorted(seen)


def _disable_mcp_servers_override(codex_home: Path | None = None) -> tuple[str, list[str]]:
    """Build a Codex `-c` inline-TOML override that disables all user MCP servers.

    Passing `-c mcp_servers={}` deep-merges an empty table and leaves user
    servers enabled; setting `<name>.enabled=false` for each configured server
    stops codex app-server from spawning MCP sidecars (lens-mcp + graphify =
    ~275 MB PSS spike, T-1874) without replacing CODEX_HOME.
    """
    names = _configured_mcp_server_names(codex_home)
    if not names:
        return "mcp_servers={}", []
    entries = ",".join(f"{json.dumps(name)}={{enabled=false}}" for name in names)
    return f"mcp_servers={{{entries}}}", names


def _emit_mcp_override_log(disabled_servers: list[str]) -> None:
    """Emit structured log for the Read Aloud Codex MCP disable override (T-1874)."""
    summary = f"Read Aloud Codex launching with {len(disabled_servers)} MCP server(s) disabled"
    logging.getLogger(__name__).info(
        "%s: %s", summary, ",".join(disabled_servers) if disabled_servers else "none"
    )
    try:
        from lens.trace_context import emit_lens_nexus_event

        emit_lens_nexus_event(
            event="lens.speech.codex_mcp_override",
            summary=summary,
            level="info",
            component="lens.nexus.speech",
            outcome="ok",
            data={
                "disabled_mcp_server_count": len(disabled_servers),
                "disabled_mcp_servers": disabled_servers,
            },
        )
    except Exception:
        pass


def _methods(path):
    schema = json.loads(path.read_bytes())
    return {method for variant in schema["oneOf"]
            for method in variant["properties"]["method"]["enum"]}


def available() -> bool:
    """Offline capability check at hub startup, not on the playback path."""
    if not _chrome() or not shutil.which("node") or not _PEER.is_file():
        return False
    try:
        with TemporaryDirectory(prefix="lens-voice-schema-") as cwd:
            subprocess.run(
                ["codex", "app-server", "generate-json-schema", "--experimental", "--out", cwd],
                env=_env(), cwd=cwd, timeout=5, check=True, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            methods = _methods(Path(cwd) / "ClientRequest.json")
            return ({_PREFIX + "start", _PREFIX + "appendSpeech", _PREFIX + "appendText"} <= methods
                    and _PREFIX + "sdp" in _methods(Path(cwd) / "ServerNotification.json"))
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        return False


def _write(proc, method, params, request_id=None):
    msg = {"method": method, "params": params}
    if request_id is not None:
        msg["id"] = request_id
    proc.stdin.write(json.dumps(msg).encode() + b"\n")


async def _shutdown(proc, thread):
    try:
        async with asyncio.timeout(0.35):
            if thread and proc.returncode is None:
                _write(proc, _PREFIX + "stop", {"threadId": thread}, 7)
                await proc.stdin.drain()
            proc.stdin.close()
            await proc.wait()
    except (TimeoutError, OSError):
        pass
    finally:
        _kill_group(proc.pid)
        await proc.wait()


class Peer:
    thread = proc = browser = answer = _closing = None

    async def close(self):
        if self._closing is None:
            self._closing = asyncio.create_task(self._close())
        await asyncio.shield(self._closing)

    async def _close(self):
        try:
            if self.browser:
                try:
                    self.browser.stdin.close()
                    await asyncio.wait_for(self.browser.wait(), 2)
                except (TimeoutError, OSError):
                    pass
                finally:
                    _kill_group(self.browser.pid)
                    await self.browser.wait()
        finally:
            try:
                if self.proc:
                    await _shutdown(self.proc, self.thread)
            finally:
                self.directory.cleanup()

    async def event(self):
        msg = json.loads(await self.proc.stdout.readline())
        if ("error" in msg or ("id" in msg and "method" in msg)
                or msg.get("method") in (_PREFIX + "error", _PREFIX + "closed", "turn/started")):
            raise ValueError
        if msg.get("method") == _PREFIX + "sdp":
            self.answer = msg["params"]
        return msg

    async def call(self, method, params, index):
        _write(self.proc, method, params, index)
        await self.proc.stdin.drain()
        while True:
            msg = await self.event()
            if msg.get("id") == index:
                return msg["result"]

    async def open(self):
        self.directory = TemporaryDirectory(prefix="lens-read-aloud-")
        cwd = self.directory.name
        options = dict(cwd=cwd, start_new_session=True, limit=512 * 1024,
                       stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                       stderr=asyncio.subprocess.DEVNULL)
        mcp_override, disabled_servers = _disable_mcp_servers_override()
        _emit_mcp_override_log(disabled_servers)
        self.browser = await _spawn(
            "node", str(_PEER), _chrome(), env={"HOME": cwd, "PATH": os.environ["PATH"]}, **options)
        self.proc = await _spawn(
            "codex", "app-server", "--stdio", "-c", 'web_search="disabled"',
            "-c", mcp_override, "-c", 'model_provider="openai"',
            "--disable", "hooks", "--disable", "shell_tool", "--disable", "unified_exec",
            "--disable", "apps", "--disable", "plugins", env=_env(), **options)
        await self.call("initialize", {
            "clientInfo": {"name": "lens_voice", "version": "1"},
            "capabilities": {"experimentalApi": True},
        }, 1)
        _write(self.proc, "initialized", {})
        result = await self.call("account/read", {"refreshToken": False}, 2)
        if (result.get("account") or {}).get("type") != "chatgpt":
            raise ValueError
        result = await self.call("thread/start", {
            "ephemeral": True, "cwd": cwd, "approvalPolicy": "never",
            "sandbox": "read-only", "environments": [], "dynamicTools": [],
        }, 3)
        self.thread = result["thread"]["id"]
        offer = json.loads(await self.browser.stdout.readline())["offer"]
        await self.call(_PREFIX + "start", {
            "threadId": self.thread, "outputModality": "audio", "version": "v3",
            "transport": {"type": "webrtc", "sdp": offer}, "includeStartupContext": False,
            "clientManagedHandoffs": True, "delegationAckFiller": False,
            "prompt": "Speak only the supplied speech verbatim. No greeting, response, tools or delegation.",
        }, 4)
        while not self.answer:
            await self.event()
        if self.answer["threadId"] != self.thread:
            raise ValueError
        self.browser.stdin.write(json.dumps(self.answer["sdp"]).encode() + b"\n")
        if not json.loads(await self.browser.stdout.readline())["ready"]:
            raise ValueError

    async def _completion(self, text):
        while True:
            msg = await self.event()
            if (msg.get("method") == _PREFIX + "transcript/done"
                    and msg["params"]["threadId"] == self.thread
                    and msg["params"]["role"] == "assistant"):
                if not speech_wording.matches(text, msg["params"].get("text")):
                    raise TranscriptMismatch
                await asyncio.sleep(.45)
                return

    async def frames(self, text):
        # WebRTC cannot be paused by the reader. Drain it while the preceding
        # passage plays, otherwise transcript/done overtakes unread PCM.
        # Same 60 s bound as capture: 703 full frames plus the end marker.
        queue = asyncio.Queue(maxsize=60 * 48000 // 4096 + 1)

        async def pump():
            try:
                async for data in self._capture(text):
                    queue.put_nowait(data)
            finally:
                queue.put_nowait(None)

        task = asyncio.create_task(pump())
        try:
            while (data := await queue.get()) is not None:
                yield data
            await task
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def _capture(self, text):
        self.browser.stdin.write(b"play\n")
        if not json.loads(await self.browser.stdout.readline())["armed"]:
            raise ValueError
        # V3 acknowledges appendSpeech as context but needs a turn trigger.
        _write(self.proc, _PREFIX + "appendSpeech", {
            "threadId": self.thread, "text": speech_wording.passage(text),
        }, 5)
        _write(self.proc, _PREFIX + "appendText", {
            "threadId": self.thread,
            "text": speech_wording.prompt(text),
        }, 6)
        completion = asyncio.create_task(self._completion(text))
        read = None
        try:
            received = 0
            while True:
                read = asyncio.create_task(self.browser.stdout.readline())
                done, _ = await asyncio.wait((read, completion), timeout=3,
                                             return_when=asyncio.FIRST_COMPLETED)
                if completion in done:
                    completion.result()
                    if not received:
                        raise ValueError
                    return
                if not done:
                    raise TimeoutError
                data = base64.b64decode(json.loads(read.result())["pcm"], validate=True)
                received += len(data)
                if len(data) != 4096 or received > 60 * 48000:
                    raise ValueError
                yield data
        finally:
            tasks = [t for t in (completion, read) if t]
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


class Provider:
    available = staticmethod(available)
    _ready = _connecting = _expiry = None
    _retry = 0

    mismatched = _closed = False

    def __init__(self):
        self._peers = set()
        self._retiring = set()

    async def shutdown(self):
        self._closed = True
        if self._expiry:
            self._expiry.cancel()
        self._ready = None
        if task := self._connecting:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await asyncio.gather(*(peer.close() for peer in self._peers))
        await asyncio.gather(*self._retiring, return_exceptions=True)
        self._peers.clear()

    def warm(self):
        if self._closed or self.mismatched:
            return
        loop = asyncio.get_running_loop()
        if not self._ready and not self._connecting and loop.time() >= self._retry:
            self._connecting = loop.create_task(self._prepare())

    async def _prepare(self):
        peer = Peer()
        loop = asyncio.get_running_loop()
        try:
            async with asyncio.timeout(12):
                await peer.open()
            self._peers.add(peer)
            self._ready = peer
            self._expiry = loop.call_later(45, self._expire)
        except (Exception, asyncio.CancelledError):
            self._retry = loop.time() + 60
            await peer.close()
        finally:
            self._connecting = None

    def _expire(self):
        peer, self._ready = self._ready, None
        if peer:
            asyncio.create_task(peer.close()).add_done_callback(lambda _: self._peers.discard(peer))

    def ready(self):
        return self._ready is not None

    async def wait_pending(self):
        # A successor may arrive while the peer requested on first PCM is
        # still negotiating. Never launch another or cancel shared warm-up.
        if task := self._connecting:
            await asyncio.wait({task}, timeout=8)

    async def speak(self, text):
        peer, self._ready = self._ready, None
        if not peer:
            raise RuntimeError("Not warm")
        self._expiry.cancel()
        complete = False
        try:
            async with asyncio.timeout(65), aclosing(peer.frames(text)) as frames:
                async for data in frames:
                    yield data
            complete = True
        except TranscriptMismatch:
            self.mismatched = True
            logging.getLogger(__name__).warning("Read-aloud transcript mismatch; using Kokoro for this session")
            await self.shutdown()
            raise
        finally:
            if complete:
                # Process teardown must not delay the next buffered turn.
                task = asyncio.create_task(self._retire(peer))
                self._retiring.add(task)
                task.add_done_callback(self._retiring.discard)
            else:
                await self._retire(peer)

    async def _retire(self, peer):
        try:
            await peer.close()
        finally:
            self._peers.discard(peer)
