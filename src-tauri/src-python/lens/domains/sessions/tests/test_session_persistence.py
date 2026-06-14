"""Phase 6a: save/load_session — thin consume of egregore RuntimeSessions.

The happy paths need a live egregore session/agent; here we exercise the guard
paths (missing session, missing provider) which are pure lens logic.
"""
import asyncio

import pytest

from lens.domains.sessions.service import SessionsService
from lens.runtime.egregore_adapter import runtime_registry
from lens.schemas import LoadSessionArgs


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def test_load_session_missing_raises(monkeypatch, tmp_path):
    monkeypatch.setattr("lens.domains.sessions.service.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr("lens.appspace.SESSIONS_ROOT", tmp_path)
    runtime_registry.reset()
    svc = SessionsService()
    with pytest.raises(RuntimeError):
        _run(svc.load_session(LoadSessionArgs(session_id="does-not-exist"), object()))


def test_load_session_no_provider_raises(monkeypatch, tmp_path):
    import json

    monkeypatch.setattr("lens.domains.sessions.service.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr("lens.appspace.SESSIONS_ROOT", tmp_path)
    runtime_registry.reset()
    sdir = tmp_path / "s1"
    sdir.mkdir()
    (sdir / "meta.json").write_text(json.dumps({"provider": "?", "scaffolds": []}))
    svc = SessionsService()
    with pytest.raises(RuntimeError):
        _run(svc.load_session(LoadSessionArgs(session_id="s1"), object()))
