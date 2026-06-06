import importlib
import os
from pathlib import Path

import pytest


def test_lens_appspace_declares_egregore_roots(monkeypatch, tmp_path):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    for name in (
        "EGREGORE_LENS_DATA_HOME",
        "EGREGORE_APPSPACE_NAME",
        "EGREGORE_CONFIG_HOME",
        "EGREGORE_DATA_HOME",
        "EGREGORE_STATE_HOME",
        "EGREGORE_EVENTS_ROOT",
        "EGREGORE_SESSIONS_ROOT",
    ):
        monkeypatch.delenv(name, raising=False)

    import lens.appspace as lens_appspace

    lens_appspace = importlib.reload(lens_appspace)
    lens_appspace.declare_environment()

    assert lens_appspace.LENS_DATA_HOME == tmp_path
    assert lens_appspace.SESSIONS_ROOT == tmp_path / "sessions"
    assert os.environ["EGREGORE_APPSPACE_NAME"] == "egregore-lens"
    assert Path(os.environ["EGREGORE_CONFIG_HOME"]) == tmp_path / "egregore" / "config"
    assert Path(os.environ["EGREGORE_EVENTS_ROOT"]) == tmp_path / "egregore" / "events"
    assert Path(os.environ["EGREGORE_SESSIONS_ROOT"]) == tmp_path / "sessions"


def test_configure_egregore_appspace_uses_lens_roots(monkeypatch, tmp_path):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    for name in (
        "EGREGORE_LENS_DATA_HOME",
        "EGREGORE_APPSPACE_NAME",
        "EGREGORE_CONFIG_HOME",
        "EGREGORE_DATA_HOME",
        "EGREGORE_STATE_HOME",
        "EGREGORE_EVENTS_ROOT",
        "EGREGORE_SESSIONS_ROOT",
    ):
        monkeypatch.delenv(name, raising=False)
    import lens.appspace as lens_appspace

    lens_appspace = importlib.reload(lens_appspace)
    try:
        from egregore import appspace as egregore_appspace
    except ImportError as exc:
        pytest.skip(f"egregore runtime import unavailable: {exc}")

    egregore_appspace.reset()
    space = lens_appspace.configure_egregore_appspace()

    assert space.name == "egregore-lens"
    assert space.config_root == tmp_path / "egregore" / "config"
    assert space.data_root == tmp_path / "egregore" / "data"
    assert space.state_root == tmp_path / "egregore" / "state"
    assert space.event_root == tmp_path / "egregore" / "events"
    assert space.sessions_root == tmp_path / "sessions"


def test_egregore_session_roots_exclude_legacy_global_root(monkeypatch, tmp_path):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setenv(
        "EGREGORE_SESSIONS_ROOT",
        str(tmp_path / "explicit-sessions"),
    )

    import lens.appspace as lens_appspace

    lens_appspace = importlib.reload(lens_appspace)
    roots = lens_appspace.egregore_session_roots()

    assert roots == [tmp_path / "explicit-sessions", tmp_path / "sessions"]
    assert Path.home() / ".local" / "share" / "egregore" / "sessions" not in roots
