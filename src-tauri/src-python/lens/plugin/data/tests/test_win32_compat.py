from __future__ import annotations

import os
import subprocess
import sys
import types
from pathlib import Path

import pytest


def test_plugin_data_engine_lock_works_with_msvcrt_when_fcntl_missing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import lens.plugin.data.engine as engine

    calls: list[tuple[int, int, int]] = []
    fake_msvcrt = types.SimpleNamespace(
        LK_LOCK=1,
        LK_NBLCK=2,
        LK_UNLCK=0,
        locking=lambda fd, mode, nbytes: calls.append((fd, mode, nbytes)),
    )
    monkeypatch.setattr(engine, "fcntl", None)
    monkeypatch.setattr(engine, "msvcrt", fake_msvcrt)

    lock = engine._ProcessFileLock(tmp_path / "store.lock")
    with lock.acquire():
        assert len(calls) == 1
        assert calls[0][1] == fake_msvcrt.LK_LOCK
    assert len(calls) == 2
    assert calls[1][1] == fake_msvcrt.LK_UNLCK


def test_windows_bridge_imports_and_service_boot_without_fcntl_or_sigusr1() -> None:
    script = """
import signal, sys
sys.modules["fcntl"] = None
if hasattr(signal, "SIGUSR1"):
    delattr(signal, "SIGUSR1")
import lens.electron_bridge as electron_bridge
import lens.plugin.data.engine as engine
import lens.domains.projects.nerve_history as nerve_history
import lens.domains.projects.guide_release as guide_release
from lens.runtime.app import construct_services_fast

assert engine.fcntl is None
assert nerve_history.fcntl is None
assert guide_release.fcntl is None
assert getattr(signal, "SIGUSR1", None) is None
warmup_domains, lazy_plugins = construct_services_fast()
assert isinstance(warmup_domains, list)
assert lazy_plugins is not None
print("OK")
"""
    proc = subprocess.run(
        [sys.executable, "-c", script],
        env=os.environ.copy(),
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"stdout={proc.stdout}\nstderr={proc.stderr}"
    assert "OK" in proc.stdout
