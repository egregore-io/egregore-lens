"""Phase 6a: turn control — per-session agent registry + stop_send.

Exercises the runtime_registry cache and that ``stop_send`` cancels the in-flight
task and clears it. No live agent needed.
"""
import asyncio
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import pytest

from lens.domains.sessions.service import SessionsService
from lens.runtime.egregore_adapter import agent_factory
from lens.runtime.egregore_adapter import runtime_registry as rr
from lens.schemas import InjectMessageArgs, MediaAttachment, SendArgs, StopSendArgs


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_registry_agent_cache():
    rr.reset()
    assert rr.agent_for("s1") is None
    sentinel = object()
    rr.bind_agent("s1", sentinel)
    assert rr.agent_for("s1") is sentinel
    rr.evict_agent("s1")
    assert rr.agent_for("s1") is None


def test_registry_draft_promotion():
    rr.reset()
    draft = object()
    rr.bind_agent(None, draft)          # draft lane
    assert rr.agent_for(None) is draft
    rr.rebind_draft_as("minted-1")
    assert rr.agent_for("minted-1") is draft
    assert rr.agent_for(None) is None


def test_registry_active_task_ignores_done():
    rr.reset()

    async def _scenario():
        async def _quick():
            return 1
        task = asyncio.create_task(_quick())
        await task
        rr.set_active_task("s1", task)
        return rr.active_task("s1")

    assert _run(_scenario()) is None  # a finished task is not "active"


def test_stop_send_cancels_and_clears(monkeypatch):
    rr.reset()
    svc = SessionsService()

    async def _scenario():
        task = asyncio.create_task(asyncio.sleep(30))
        rr.set_active_task("s1", task)
        res = await svc.stop_send(
            StopSendArgs(session_id="s1", discard_started_turn=True), object()
        )
        await asyncio.sleep(0)  # let the cancellation propagate
        return res, task

    res, task = _run(_scenario())
    assert res.stopped is True
    assert rr.active_task("s1") is None
    if not task.done():
        task.cancel()


def test_stop_send_noop_when_idle(monkeypatch):
    rr.reset()
    svc = SessionsService()
    res = _run(svc.stop_send(StopSendArgs(session_id="idle", discard_started_turn=True), object()))
    assert res.stopped is False


def test_send_message_maps_image_attachments_to_pact_content(monkeypatch, tmp_path: Path):
    """SendArgs.attachments must ride the runtime turn as native PACT image content."""
    from egregore.core.appspace.media import MediaRecord, MediaStore
    monkeypatch.setattr("lens.runtime.egregore_adapter.bus_relay.attach", lambda *a, **k: None)
    rr.reset()

    captured: dict[str, Any] = {}

    class _Turns:
        async def run(self, content, emit, **kwargs):
            captured["content"] = content
            captured["kwargs"] = kwargs

    class _Agent:
        turns = _Turns()

    monkeypatch.setattr(
        "lens.domains.sessions.agent_boot.ensure_session_agent",
        lambda session_id, _store: _Agent(),
    )
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.stream_bridge.attach_agent_stream_bridge",
        lambda *args, **kwargs: None,
    )

    stored_path = tmp_path / "stored-image.png"
    stored_path.write_bytes(b"stored")

    class _Store:
        def store_file(self, path, *, mime_type=None):
            captured["stored"] = {"path": str(path), "mime_type": mime_type}
            return MediaRecord(
                schema="egregore.media.record.v1",
                id="sha256:test-image",
                appspace="egregore-lens",
                session_id="s-media",
                path=str(path),
                stored_path=str(stored_path),
                uri=stored_path.as_uri(),
                mime_type=mime_type,
                bytes=stored_path.stat().st_size,
                sha256="test-image",
                created_at="2026-07-03T00:00:00+00:00",
            )

    monkeypatch.setattr(
        MediaStore,
        "for_session",
        classmethod(lambda cls, session_id, **kwargs: _Store()),
    )

    image_path = tmp_path / "chart.png"
    image_path.write_bytes(b"\x89PNG\r\n\x1a\n")

    async def _scenario():
        svc = SessionsService()
        result = await svc.send_message(
            SendArgs(
                session_id="s-media",
                content="describe this image",
                attachments=[
                    MediaAttachment(
                        path=str(image_path),
                        original_path=str(image_path),
                        thumb_path=str(stored_path),
                        media_kind="image",
                        mime_type="image/png",
                        label="chart",
                    )
                ],
            ),
            object(),
        )
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        return result

    result = _run(_scenario())

    assert result.task_id
    assert captured["stored"] == {"path": str(image_path), "mime_type": "image/png"}
    content = captured["content"]
    assert isinstance(content, list)
    assert content[0] == "describe this image"
    image_part = content[1]
    assert getattr(image_part, "media_kind", None) == "image"
    dumped = image_part.model_dump()
    assert dumped["url"] == stored_path.as_uri()
    assert dumped["mime_type"] == "image/png"
    assert dumped["label"] == "chart"
    assert dumped["external_refs"][0]["data"]["stored_path"] == str(stored_path)
    assert captured["kwargs"]["session_id"] == "s-media"


def test_media_attachment_preserves_storage_metadata(tmp_path: Path):
    image_path = tmp_path / "chart.png"
    thumb_path = tmp_path / "chart-thumb.jpg"

    attachment = MediaAttachment(
        path=str(image_path),
        original_path=str(image_path),
        thumb_path=str(thumb_path),
        media_kind="image",
        mime_type="image/png",
        label="chart",
    )

    assert attachment.model_dump() == {
        "path": str(image_path),
        "media_kind": "image",
        "mime_type": "image/png",
        "label": "chart",
        "bytes": None,
        "original_path": str(image_path),
        "copied_path": None,
        "thumb_path": str(thumb_path),
    }


def test_turn_content_from_send_args_accepts_file_attachments(tmp_path: Path):
    from lens.domains.sessions.service import _turn_content_from_send_args

    audio_path = tmp_path / "voice-note.m4a"
    pdf_path = tmp_path / "brief.pdf"

    content = _turn_content_from_send_args(
        SendArgs(
            session_id="s-files",
            content="Please review these attachments.",
            attachments=[
                MediaAttachment(
                    path=str(audio_path),
                    media_kind="file",
                    mime_type="audio/mp4",
                    label="voice-note.m4a",
                    bytes=18 * 1024 * 1024,
                ),
                MediaAttachment(
                    path=str(pdf_path),
                    media_kind="file",
                    mime_type="application/pdf",
                    label="brief.pdf",
                    bytes=2_516_582,
                ),
            ],
        ),
        "s-files",
    )

    assert isinstance(content, str)
    assert "Please review these attachments." in content
    assert f"Attached file: voice-note.m4a (audio/mp4, 18 MB) at {audio_path}" in content
    assert f"Attached file: brief.pdf (application/pdf, 2.4 MB) at {pdf_path}" in content

    with pytest.raises(RuntimeError, match="unsupported attachment media_kind"):
        _turn_content_from_send_args(
            SendArgs(
                session_id="s-files",
                content="bad",
                attachments=[
                    MediaAttachment(path=str(audio_path), media_kind="executable")
                ],
            ),
            "s-files",
        )


def test_send_message_emits_run_error_when_background_turn_raises(monkeypatch):
    """A background turn failure must never disappear as a blank send."""
    monkeypatch.setattr("lens.runtime.egregore_adapter.bus_relay.attach", lambda *a, **k: None)
    monkeypatch.setattr(
        "lens.domains.sessions.service._turn_content_from_send_args",
        lambda body, session_id: [body.content, object()],
    )
    rr.reset()

    class _Turns:
        async def run(self, content, emit, **kwargs):
            raise RuntimeError("image turn exploded")

    class _Agent:
        turns = _Turns()

    monkeypatch.setattr(
        "lens.domains.sessions.agent_boot.ensure_session_agent",
        lambda session_id, _store: _Agent(),
    )
    captured: list[Any] = []

    class _Bridge:
        def emit_error(self, **kwargs):
            captured.append(kwargs)

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.stream_bridge.attach_agent_stream_bridge",
        lambda *args, **kwargs: _Bridge(),
    )

    async def _scenario():
        svc = SessionsService()
        result = await svc.send_message(
            SendArgs(session_id="s-error", content="describe image"),
            object(),
        )
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        return result

    result = _run(_scenario())

    assert result.task_id
    assert rr.active_task("s-error") is None
    assert captured == [
        {
            "agent_id": "s-error",
            "lane_role": "main",
            "turn_id": result.task_id,
            "message": "image turn exploded",
        }
    ]


def test_inject_message_now_routes_to_runtime_impose_when_idle(monkeypatch):
    monkeypatch.setattr("lens.runtime.egregore_adapter.runtime_registry.active_task", lambda _sid: None)
    ensured = []
    monkeypatch.setattr(
        "lens.domains.sessions.agent_boot.ensure_session_agent",
        lambda session_id, _store: ensured.append(session_id) or object(),
    )
    attached = []
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.stream_bridge.attach_agent_stream_bridge",
        lambda agent, session_id, app_handle: attached.append((agent, session_id, app_handle)),
    )
    calls = []

    async def _enqueue(session_id: str, text: str, priority: str) -> bool:
        calls.append((session_id, text, priority))
        return True

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.enqueue_runtime_message",
        _enqueue,
        raising=False,
    )

    app_handle = object()
    svc = SessionsService()
    res = _run(
        svc.inject_message(
            InjectMessageArgs(session_id="s1", text="wake up", priority="now"),
            app_handle,
        )
    )

    assert res.queued is True
    assert res.in_flight is False
    assert res.priority == "now"
    assert ensured == ["s1"]
    assert [(session_id, app_handle) for _agent, session_id, app_handle in attached] == [
        ("s1", app_handle)
    ]
    assert calls == [("s1", "wake up", "now")]


def test_inject_message_later_routes_to_runtime_dispatch(monkeypatch):
    in_flight = object()
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.active_task", lambda _sid: in_flight
    )
    ensured = []
    monkeypatch.setattr(
        "lens.domains.sessions.agent_boot.ensure_session_agent",
        lambda session_id, _store: ensured.append(session_id) or object(),
    )
    attached = []
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.stream_bridge.attach_agent_stream_bridge",
        lambda agent, session_id, app_handle: attached.append((agent, session_id, app_handle)),
    )
    calls = []

    async def _enqueue(session_id: str, text: str, priority: str) -> bool:
        calls.append((session_id, text, priority))
        return True

    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.agent_factory.enqueue_runtime_message",
        _enqueue,
        raising=False,
    )

    app_handle = object()
    svc = SessionsService()
    res = _run(
        svc.inject_message(
            InjectMessageArgs(session_id="s2", text="after this", priority="later"),
            app_handle,
        )
    )

    assert res.queued is True
    assert res.in_flight is True
    assert res.priority == "later"
    assert ensured == ["s2"]
    assert [(session_id, app_handle) for _agent, session_id, app_handle in attached] == [
        ("s2", app_handle)
    ]
    assert calls == [("s2", "after this", "later")]


def test_enqueue_runtime_message_now_calls_impose(monkeypatch):
    calls = []

    class _Session:
        async def impose(self, text):
            calls.append(("impose", text))

        async def dispatch(self, text):
            calls.append(("dispatch", text))

    class _Sessions:
        def get(self, session_id):
            assert session_id == "s1"
            return _Session()

    monkeypatch.setattr(
        "egregore.core.appspace.sessions.resolve_sessions",
        lambda _name: _Sessions(),
    )

    assert _run(agent_factory.enqueue_runtime_message("s1", "now", "now")) is True
    assert calls == [("impose", "now")]


def test_enqueue_runtime_message_later_calls_dispatch(monkeypatch):
    calls = []

    class _Session:
        async def impose(self, text):
            calls.append(("impose", text))

        async def dispatch(self, text):
            calls.append(("dispatch", text))

    class _Sessions:
        def get(self, session_id):
            assert session_id == "s2"
            return _Session()

    monkeypatch.setattr(
        "egregore.core.appspace.sessions.resolve_sessions",
        lambda _name: _Sessions(),
    )

    assert _run(agent_factory.enqueue_runtime_message("s2", "later", "later")) is True
    assert calls == [("dispatch", "later")]


def test_enqueue_runtime_message_materializes_runtime_session_from_cached_agent(monkeypatch):
    calls = []

    class _Session:
        async def impose(self, text):
            calls.append(("impose", text))

        async def dispatch(self, text):
            calls.append(("dispatch", text))

    class _Sessions:
        def __init__(self):
            self.created = []

        def get(self, session_id):
            assert session_id == "s3"
            return None

        def get_or_create(self, *, session_id, agent, storage_root=None, file_versioning=False):
            assert file_versioning is True
            self.created.append((session_id, agent, storage_root))
            return _Session()

    class _LensAgent:
        _agent = object()

    sessions = _Sessions()
    monkeypatch.setattr(
        "egregore.core.appspace.sessions.resolve_sessions",
        lambda _name: sessions,
    )
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for",
        lambda session_id: _LensAgent() if session_id == "s3" else None,
    )
    monkeypatch.setattr("lens.appspace.SESSIONS_ROOT", None)

    assert _run(agent_factory.enqueue_runtime_message("s3", "wake", "now")) is True
    assert calls == [("impose", "wake")]
    assert len(sessions.created) == 1
    assert sessions.created[0][0] == "s3"
    assert sessions.created[0][1] is _LensAgent._agent


def test_notify_runtime_session_calls_egregore_notify(monkeypatch):
    calls = []

    class _Session:
        def notify(self, message, *, source, level):
            calls.append((message, source, level))

    class _Sessions:
        def get(self, session_id):
            assert session_id == "s4"
            return _Session()

    monkeypatch.setattr(
        "egregore.core.appspace.sessions.resolve_sessions",
        lambda _name: _Sessions(),
    )

    assert agent_factory.notify_runtime_session(
        "s4",
        "comment",
        source="lens.project_plan_comments",
        level="info",
    ) is True
    assert calls == [("comment", "lens.project_plan_comments", "info")]


def test_notify_runtime_session_materializes_runtime_session_from_cached_agent(monkeypatch):
    calls = []

    class _Session:
        def notify(self, message, *, source, level):
            calls.append((message, source, level))

    class _Sessions:
        def __init__(self):
            self.created = []

        def get(self, session_id):
            assert session_id == "s5"
            return None

        def get_or_create(self, *, session_id, agent, storage_root=None, file_versioning=False):
            assert file_versioning is True
            self.created.append((session_id, agent, storage_root))
            return _Session()

    class _LensAgent:
        _agent = object()

    sessions = _Sessions()
    monkeypatch.setattr(
        "egregore.core.appspace.sessions.resolve_sessions",
        lambda _name: sessions,
    )
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for",
        lambda session_id: _LensAgent() if session_id == "s5" else None,
    )
    monkeypatch.setattr("lens.appspace.SESSIONS_ROOT", None)

    assert agent_factory.notify_runtime_session(
        "s5",
        "comment",
        source="lens.project_plan_comments",
        level="info",
    ) is True
    assert calls == [("comment", "lens.project_plan_comments", "info")]
    assert len(sessions.created) == 1
    assert sessions.created[0][0] == "s5"
    assert sessions.created[0][1] is _LensAgent._agent


def test_notify_runtime_session_attaches_stream_bridge_when_app_handle_present(monkeypatch):
    calls = []

    class _Session:
        def notify(self, message, *, source, level):
            calls.append((message, source, level))

    class _Sessions:
        def get(self, session_id):
            assert session_id == "s6"
            return _Session()

    class _LensAgent:
        _agent = object()

    app_handle = object()
    attached = []
    monkeypatch.setattr(
        "egregore.core.appspace.sessions.resolve_sessions",
        lambda _name: _Sessions(),
    )
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.runtime_registry.agent_for",
        lambda session_id: _LensAgent() if session_id == "s6" else None,
    )
    monkeypatch.setattr(
        "lens.runtime.egregore_adapter.stream_bridge.attach_agent_stream_bridge",
        lambda agent, session_id, handle: attached.append((agent, session_id, handle)),
    )

    assert agent_factory.notify_runtime_session(
        "s6",
        "comment",
        source="lens.project_plan_comments",
        level="info",
        app_handle=app_handle,
    ) is True
    assert calls == [("comment", "lens.project_plan_comments", "info")]
    assert [(session_id, handle) for _agent, session_id, handle in attached] == [
        ("s6", app_handle)
    ]


@pytest.mark.parametrize("terminal", ["finish", "error", "stop"])
def test_turn_changes_refresh_the_catalog_after_its_registry_changes(monkeypatch, terminal):
    rr.reset()
    observed = []
    release = asyncio.Event()

    def on_change(_handle, kind, payload):
        if kind == "sessions_changed":
            observed.append((payload["id"], rr.active_task(payload["id"]) is not None))

    class Turns:
        async def run(self, *args, **kwargs):
            await release.wait()
            if terminal == "error":
                raise RuntimeError("provider failed")

    class Agent:
        turns = Turns()

    monkeypatch.setattr("lens.domains.sessions.service.emit_change", on_change)
    monkeypatch.setattr("lens.runtime.egregore_adapter.bus_relay.attach", lambda *_: None)
    monkeypatch.setattr("lens.domains.sessions.agent_boot.ensure_session_agent", lambda *_: Agent())
    monkeypatch.setattr("lens.runtime.egregore_adapter.stream_bridge.attach_agent_stream_bridge", lambda *_: Mock())

    async def scenario():
        service = SessionsService()
        await service.send_message(SendArgs(session_id="s1", content="work"), object())
        task = rr.active_task("s1")
        await asyncio.sleep(0)
        if terminal == "stop":
            await service.stop_send(StopSendArgs(session_id="s1"), object())
        else:
            release.set()
        await asyncio.gather(task, return_exceptions=True)
    _run(scenario())
    assert observed == [("s1", True), ("s1", False)]
