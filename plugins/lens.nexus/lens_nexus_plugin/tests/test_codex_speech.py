"""App-server protocol fixtures. No real subscription or network needed."""
import asyncio
import base64
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens_nexus_plugin import codex_speech as speech


def test_probe_requires_browser_sdp_and_both_appends(monkeypatch):
    methods = ["thread/realtime/start", "thread/realtime/appendSpeech"]
    events = []

    def generate(*cmd, **kwargs):
        assert "--experimental" in cmd[0]
        for name, entries in (("ClientRequest", methods), ("ServerNotification", events)):
            (Path(cmd[0][-1]) / f"{name}.json").write_text(json.dumps({
                "oneOf": [{"properties": {"method": {"enum": [m]}}} for m in entries]
            }))
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(speech.subprocess, "run", generate)
    monkeypatch.setattr(speech.shutil, "which", lambda name: name)
    assert not speech.available()
    events.append("thread/realtime/sdp")
    assert not speech.available()
    methods.append("thread/realtime/appendText")
    assert speech.available()
    monkeypatch.setattr(speech, "_chrome", lambda: None)
    assert not speech.available()


class Fixture:
    def __init__(self, output):
        self.output = output
        self.stdout = asyncio.StreamReader()
        self.stdin = self
        self.calls = {}
        self.returncode = None
        self.account = "chatgpt"
        self.answer_thread = "ours"

    def send(self, **obj):
        self.stdout.feed_data(json.dumps(obj).encode() + b"\n")

    def notify(self, method, **params):
        self.send(method="thread/realtime/" + method, params={"threadId": "ours", **params})

    def audio(self):
        self.browser.send(pcm=base64.b64encode(b"\x01\x02" * 2048).decode())

    def write(self, line):
        call = json.loads(line)
        method = call["method"]
        self.calls[method] = call.get("params", {})
        if method == "initialized":
            return
        result = {}
        if method == "account/read":
            result = {"account": {"type": self.account}}
        if method == "thread/start":
            result = {"thread": {"id": "ours"}}
        if method == "thread/realtime/start":
            self.notify("sdp", threadId=self.answer_thread, sdp="answer")
        if method == "thread/realtime/appendText":
            self.output(self)  # notifications may beat the RPC response
        self.send(id=call["id"], result=result)
        if method == "thread/realtime/start":
            self.notify("started", version="v3")

    async def drain(self):
        pass

    def close(self):
        self.returncode = 0
        self.stdout.feed_eof()

    async def wait(self):
        return self.returncode


class Browser(Fixture):
    def __init__(self):
        super().__init__(None)
        self.send(offer="offer")

    def write(self, line):
        if line == b"play\n":
            self.send(armed=True)
        else:
            assert json.loads(line) == "answer"
            self.send(ready=True)

    async def communicate(self):
        return b"", b""


def install(monkeypatch, output):
    proc = Fixture(output)
    proc.browser = Browser()
    proc.pid, proc.browser.pid = 101, 102
    monkeypatch.setattr(speech.os, "killpg", lambda *_: None)

    async def spawn(*args, **kwargs):
        assert "OPENAI_API_KEY" not in kwargs["env"]
        assert "secret paragraph" not in str(args)
        if args[0] == "node":
            assert set(kwargs["env"]) == {"HOME", "PATH"}
            assert kwargs["env"]["HOME"] == kwargs["cwd"]
            return proc.browser
        assert args[0] == "codex"
        return proc

    monkeypatch.setenv("OPENAI_API_KEY", "fixture")
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    monkeypatch.setattr(speech, "_chrome", lambda: "chromium")
    return proc


async def warmed():
    provider = speech.Provider()
    provider.warm()
    task = provider._connecting
    provider.warm()
    assert provider._connecting is task
    await asyncio.wait_for(task, 1)
    assert provider.ready()
    return provider


@pytest.mark.asyncio
async def test_unused_warm_session_expires_without_text(monkeypatch):
    p = install(monkeypatch, None)
    provider = await warmed()
    provider._expiry.cancel()
    provider._expire()
    async with asyncio.timeout(1):
        while p.returncode is None or p.browser.returncode is None:
            await asyncio.sleep(.01)
    assert not provider.ready()
    assert "thread/realtime/stop" in p.calls
    assert "thread/realtime/appendSpeech" not in p.calls
    assert "thread/realtime/appendText" not in p.calls


@pytest.mark.asyncio
async def test_slow_reader_does_not_lose_pcm_at_transcript_done(monkeypatch):
    def output(p):
        for _ in range(12):
            p.audio()
        p.notify("transcript/done", role="assistant", text="Second paragraph.")

    install(monkeypatch, output)
    provider = await warmed()
    stream = provider.speak("Second paragraph.")
    await anext(stream)
    await asyncio.sleep(.55)  # another paragraph is still playing
    assert len([part async for part in stream]) == 11
    await provider.shutdown()


@pytest.mark.asyncio
async def test_stream(monkeypatch):
    def output(p):
        p.notify("transcript/done", threadId="another", role="assistant")
        p.audio()
        p.audio()
        p.notify("transcript/done", role="user", text="ignored")
        p.notify("transcript/done", role="assistant", text="Secret paragraph.")

    p = install(monkeypatch, output)
    provider = await warmed()
    assert "thread/realtime/appendSpeech" not in p.calls
    assert [chunk async for chunk in provider.speak("secret paragraph")] == [b"\x01\x02" * 2048] * 2
    await provider.shutdown()
    assert not provider.ready()
    assert p.calls["initialize"]["capabilities"]["experimentalApi"]
    assert p.calls["thread/start"]["ephemeral"]
    assert p.calls["thread/start"]["sandbox"] == "read-only"
    assert not p.calls["thread/realtime/start"]["includeStartupContext"]
    assert p.calls["thread/realtime/start"]["transport"] == {"type": "webrtc", "sdp": "offer"}
    assert p.calls["thread/realtime/appendSpeech"] == {
        "text": '<passage>"secret paragraph"</passage>', "threadId": "ours",
    }
    assert p.calls["thread/realtime/appendText"]["text"] == speech.speech_wording.prompt("secret paragraph")
    assert "thread/realtime/stop" in p.calls
    assert p.returncode == p.browser.returncode == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("output", [
    lambda p: p.notify("error", message="secret paragraph"),
    lambda p: p.browser.send(pcm="invalid!"),
    lambda p: p.browser.send(pcm="AQ=="),
    lambda p: p.browser.send(pcm=""),
    lambda p: p.notify("transcript/done", role="assistant"),
    lambda p: p.send(id=99, method="item/commandExecution/requestApproval"),
    lambda p: p.notify("closed"),
])
async def test_fallback(monkeypatch, output):
    p = install(monkeypatch, output)
    provider = await warmed()
    with pytest.raises(ValueError) as exc:
        await anext(provider.speak("secret paragraph"))
    assert "secret paragraph" not in str(exc.value)
    assert p.returncode == p.browser.returncode == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("key,value", [("account", "apiKey"), ("answer_thread", "other")])
async def test_failed_handshake_closes_both_and_backs_off(monkeypatch, key, value):
    p = install(monkeypatch, None)
    setattr(p, key, value)
    provider = speech.Provider()
    provider.warm()
    await asyncio.wait_for(provider._connecting, 1)
    assert not provider.ready()
    provider.warm()
    assert provider._connecting is None
    with pytest.raises(RuntimeError):
        await anext(provider.speak("unused"))
    assert "thread/realtime/appendSpeech" not in p.calls
    assert p.returncode == p.browser.returncode == 0


@pytest.mark.asyncio
async def test_cancel(monkeypatch):
    received = asyncio.Event()
    p = install(monkeypatch, lambda _: received.set())
    provider = await warmed()
    task = asyncio.create_task(anext(provider.speak("hello")))
    await asyncio.wait_for(received.wait(), 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert "thread/realtime/stop" in p.calls
    assert p.returncode == p.browser.returncode == 0


@pytest.mark.asyncio
async def test_mismatch_disables_realtime_for_session(monkeypatch, caplog):
    p = install(monkeypatch, lambda p: p.notify("transcript/done", role="assistant", text="private answer"))
    provider = await warmed()
    with pytest.raises(speech.TranscriptMismatch):
        await anext(provider.speak("secret paragraph"))
    assert "transcript mismatch" in caplog.text
    assert "private" not in caplog.text and "secret" not in caplog.text
    provider.warm()
    assert provider.mismatched and not provider.ready() and not provider._connecting
    assert p.returncode == p.browser.returncode == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["warm", "active", "connecting"])
async def test_backend_shutdown(monkeypatch, state):
    from lens_nexus_plugin.backend import NexusBackend
    backend = NexusBackend.__new__(NexusBackend)
    p = install(monkeypatch, lambda p: p.audio())
    if state == "connecting":
        provider = speech.Provider()
        p.answer_thread = None
        p.browser.stdout = asyncio.StreamReader()
        provider.warm()
        async with asyncio.timeout(1):
            while "thread/start" not in p.calls:
                await asyncio.sleep(0)
    else:
        provider = await warmed()
        if state == "active":
            stream = provider.speak("hello")
            await anext(stream)
    backend._speech_provider = provider
    await backend.shutdown()
    provider.warm()
    assert not provider.ready() and not provider._connecting
    assert p.returncode == p.browser.returncode == 0
    if state == "active":
        await stream.aclose()
