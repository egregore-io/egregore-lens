"""Exercise Windows process and file paths without launching vendor programs."""
import asyncio
import os
import signal
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from lens_nexus_plugin import codex_speech, local_install, nexus_loops, subscription_cleanup
from lens_nexus_plugin.pact import artifact_reader, pact_recorder
from lens_nexus_plugin.terminal.terminal import SubprocessTerminalAttach


@pytest.fixture
def windows(monkeypatch):
    monkeypatch.setattr(sys, "platform", "win32")
    for name in ("fcntl", "pty", "termios", "resource"):
        monkeypatch.setitem(sys.modules, name, None)
    monkeypatch.delattr(os, "killpg", raising=False)
    monkeypatch.delattr(os, "openpty", raising=False)
    monkeypatch.delattr(os, "nice", raising=False)
    monkeypatch.delattr(signal, "SIGKILL", raising=False)


@pytest.mark.asyncio
async def test_speech_exit_uses_owned_live_handle_only(windows, monkeypatch):
    live = Mock(pid=101, returncode=None)
    finished = Mock(pid=102, returncode=0)
    monkeypatch.setattr(codex_speech, "_groups", {})
    monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(side_effect=[live, finished]))
    await codex_speech._spawn("codex")
    await codex_speech._spawn("node")
    codex_speech._exit_cleanup()
    live.kill.assert_called_once_with()
    finished.kill.assert_not_called()
    assert not codex_speech._groups


@pytest.mark.asyncio
@pytest.mark.parametrize("program", ["install", "cleanup"])
async def test_cancel_child_without_process_groups(windows, monkeypatch, program):
    child = Mock(returncode=None, wait=AsyncMock(), communicate=AsyncMock())
    child.stdout.read = AsyncMock(side_effect=asyncio.CancelledError)
    child.stdin.drain = AsyncMock()
    monkeypatch.setattr(asyncio, "create_subprocess_exec", AsyncMock(return_value=child))
    with pytest.raises(asyncio.CancelledError):
        if program == "install":
            await local_install.LocalInstaller()._command("opencode.exe", "--version")
        else:
            await subscription_cleanup.cleanup("codex", [
                {"role": "system", "content": "Correct"}, {"role": "user", "content": "Sample"},
            ])
    child.kill.assert_called_once_with()
    assert child.wait.await_count + child.communicate.await_count == 1


@pytest.mark.asyncio
async def test_posix_only_features_explain_unavailability(windows, tmp_path):
    with pytest.raises(RuntimeError, match="terminal is unavailable"):
        await SubprocessTerminalAttach.spawn(["nexus"], Mock(), "attach")
    with pytest.raises(ValueError, match="systemd loops"):
        with nexus_loops.LoopService(tmp_path)._mutation():
            pytest.fail("mutation without a lock")
    assert not (tmp_path / ".lock").exists()


def test_pact_uses_windows_lock_without_linux_resource_limits(windows, tmp_path, monkeypatch):
    artifact_reader._limit_reader_resources()
    artifact_reader._arm_parent_death(os.getpid())
    monkeypatch.setattr(pact_recorder, "fcntl", None)
    locking = Mock()
    monkeypatch.setitem(sys.modules, "msvcrt", SimpleNamespace(locking=locking, LK_NBLCK=2))
    state = pact_recorder._SessionState(tmp_path)
    try:
        assert state.writer
        locking.assert_called_once_with(state._lock_handle.fileno(), 2, 1)
    finally:
        state.close()


def test_recording_workers_start_without_nice(windows, tmp_path, monkeypatch):
    # Stop before native I/O or parent monitoring starts.
    monkeypatch.setitem(sys.modules, "pactree", None)
    for worker, args in (
        (artifact_reader._read_artifacts_worker, (None, 1)),
        (artifact_reader._read_transcript_worker, (None, None, "tail", 1)),
    ):
        _, result = worker(os.getpid(), str(tmp_path), "test", *args)
        assert "pactree" in result[artifact_reader._ERROR_KEY]
    monkeypatch.setattr(pact_recorder, "threading", SimpleNamespace(Lock=Mock(side_effect=InterruptedError)))
    with pytest.raises(InterruptedError):
        pact_recorder._worker_main(str(tmp_path), None, None, os.getpid())
