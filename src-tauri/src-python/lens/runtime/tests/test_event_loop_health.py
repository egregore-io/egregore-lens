"""Tests for T-1909 preferred asyncio event loop selection (uvloop + fallback) and startup logging."""

from __future__ import annotations

import asyncio
import logging
from types import SimpleNamespace
from typing import Any

from lens.runtime import event_loop


def test_install_preferred_event_loop_uses_uvloop_on_linux_and_macos() -> None:
    installed: list[str] = []

    def fake_import() -> Any:
        return SimpleNamespace(
            __name__="uvloop",
            install=lambda: installed.append("uvloop"),
        )

    linux_sel = event_loop.install_preferred_event_loop(
        platform="linux",
        import_uvloop=fake_import,
    )
    assert linux_sel.using_uvloop is True
    assert linux_sel.name == "uvloop"
    assert linux_sel.fallback_reason is None

    mac_sel = event_loop.install_preferred_event_loop(
        platform="darwin",
        import_uvloop=fake_import,
    )
    assert mac_sel.using_uvloop is True
    assert mac_sel.name == "uvloop"
    assert installed == ["uvloop", "uvloop"]


def test_install_preferred_event_loop_falls_back_cleanly_on_windows() -> None:
    called = False

    def should_not_import() -> Any:
        nonlocal called
        called = True
        raise AssertionError("uvloop should not be imported on win32")

    selection = event_loop.install_preferred_event_loop(
        platform="win32",
        import_uvloop=should_not_import,
    )
    assert called is False
    assert selection.using_uvloop is False
    assert selection.name == "asyncio"
    assert selection.fallback_reason == "unsupported_platform:win32"


def test_install_preferred_event_loop_falls_back_on_import_error() -> None:
    def missing_uvloop() -> Any:
        raise ImportError("No module named 'uvloop'")

    selection = event_loop.install_preferred_event_loop(
        platform="linux",
        import_uvloop=missing_uvloop,
    )
    assert selection.using_uvloop is False
    assert selection.name == "asyncio"
    assert selection.fallback_reason is not None
    assert "import_error" in selection.fallback_reason


def test_log_active_event_loop_logs_and_emits_structured_event(monkeypatch, caplog) -> None:
    emitted: list[dict[str, Any]] = []
    monkeypatch.setattr(
        event_loop,
        "emit_lens_nexus_event",
        lambda **kwargs: emitted.append(kwargs),
    )

    async def exercise() -> dict[str, Any]:
        loop = asyncio.get_running_loop()
        selection = event_loop.EventLoopSelection(
            name="asyncio",
            module="asyncio",
            using_uvloop=False,
            platform="linux",
            fallback_reason="import_error:test",
        )
        with caplog.at_level(logging.INFO, logger=event_loop.__name__):
            return event_loop.log_active_event_loop(
                loop,
                component="lens.electron_bridge",
                selection=selection,
            )

    info = asyncio.run(exercise())
    assert info["loop"] in ("asyncio", "uvloop")
    assert info["platform"] == "linux"
    assert info["fallback_reason"] == "import_error:test"
    assert any("active event loop=" in rec.message for rec in caplog.records)
    assert len(emitted) == 1
    assert emitted[0]["event"] == "lens.runtime.event_loop"
    assert emitted[0]["component"] == "lens.electron_bridge"
    assert emitted[0]["data"]["loop"] == info["loop"]
