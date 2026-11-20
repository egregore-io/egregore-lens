from __future__ import annotations

import io
import json
import os
from pathlib import Path
import subprocess
import sys
import threading

import pytest

from lens import electron_bridge


@pytest.mark.parametrize("pause_at", ["write", "flush"])
def test_output_frame_is_exclusive_through_flush(monkeypatch, pause_at) -> None:
    entered = threading.Event()
    release = threading.Event()
    second_started = threading.Event()
    second_done = threading.Event()
    errors = []
    first_payload = {"type": "response", "id": 1, "ok": True, "result": "history"}
    event_payload = {"type": "event", "event": "test.live", "payload": "event"}

    class PausingOutput(io.StringIO):
        def write(self, text):
            if threading.current_thread().name == "first" and pause_at == "write":
                middle = len(text) // 2
                super().write(text[:middle])
                entered.set()
                if not release.wait(2):
                    raise TimeoutError("test did not release first write")
                super().write(text[middle:])
                return len(text)
            return super().write(text)

        def flush(self):
            if threading.current_thread().name == "first" and pause_at == "flush":
                entered.set()
                if not release.wait(2):
                    raise TimeoutError("test did not release first flush")
            return super().flush()

    output = PausingOutput()

    def send_first():
        try:
            electron_bridge.write_line(first_payload)
        except Exception as error:
            errors.append(error)

    def send_second():
        second_started.set()
        try:
            electron_bridge.ElectronAppHandle().emit("test.live", "event")
        except Exception as error:
            errors.append(error)
        finally:
            second_done.set()

    first = threading.Thread(target=send_first, name="first", daemon=True)
    second = threading.Thread(target=send_second, name="second", daemon=True)
    with monkeypatch.context() as patch:
        patch.setattr(electron_bridge.sys, "stdout", output)
        first.start()
        try:
            assert entered.wait(1)
            second.start()
            assert second_started.wait(1)
            # The second publisher must wait until both the first write and
            # flush finish. Release in finally so failure cannot strand it.
            completed_while_first_paused = second_done.wait(0.1)
        finally:
            release.set()
            first.join(2)
            if second.ident is not None:
                second.join(2)
    assert not first.is_alive() and not second.is_alive()
    assert not errors
    assert not completed_while_first_paused
    assert [json.loads(line) for line in output.getvalue().splitlines()] == [
        first_payload, event_payload,
    ]


@pytest.mark.parametrize("failure_at", ["write", "flush"])
def test_output_lock_is_released_after_io_failure(monkeypatch, failure_at) -> None:
    class FailingOutput(io.StringIO):
        def write(self, text):
            if failure_at == "write":
                raise OSError("synthetic closed pipe")
            return super().write(text)

        def flush(self):
            raise OSError("synthetic closed pipe")

    with monkeypatch.context() as patch:
        patch.setattr(electron_bridge.sys, "stdout", FailingOutput())
        with pytest.raises(OSError, match="synthetic closed pipe"):
            electron_bridge.write_line({"type": "response", "id": 1})
        output = io.StringIO()
        patch.setattr(electron_bridge.sys, "stdout", output)
        worker = threading.Thread(
            target=electron_bridge.ElectronAppHandle().emit,
            args=("test.after_error", None),
            daemon=True,
        )
        worker.start()
        worker.join(2)
    assert not worker.is_alive(), "failed write left the output lock held"
    assert json.loads(output.getvalue()) == {
        "type": "event", "event": "test.after_error", "payload": None,
    }


def test_oversized_response_still_returns_correlated_error(monkeypatch) -> None:
    output = io.StringIO()
    with monkeypatch.context() as patch:
        patch.setattr(electron_bridge.sys, "stdout", output)
        patch.setattr(electron_bridge, "MAX_BRIDGE_LINE_CHARS", 1024)
        electron_bridge.write_line({
            "type": "response", "id": 37, "ok": True, "result": "x" * 600000,
        })
    assert json.loads(output.getvalue()) == {
        "type": "response", "id": 37, "ok": False,
        "error": "Electron bridge response exceeded UI transport limit",
    }


def test_large_responses_and_threaded_events_are_complete_json_lines() -> None:
    # Use the real unbuffered stdout pipe, not StringIO: writes larger than a
    # pipe buffer release the GIL and can interleave with background emitters.
    script = r'''
import threading
from lens.electron_bridge import ElectronAppHandle, write_line

barrier = threading.Barrier(4)
def emit(worker):
    barrier.wait(timeout=5)
    for sequence in range(12):
        payload = {"worker": worker, "sequence": sequence,
                   "text": "abcλ\n" * (700 if worker % 2 else 39000)}
        if worker % 2:
            ElectronAppHandle().emit("test.live", payload)
        else:
            write_line({"type": "response", "id": worker * 12 + sequence,
                        "ok": True, "result": payload})

threads = [threading.Thread(target=emit, args=(worker,)) for worker in range(4)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()
'''
    env = {
        **os.environ,
        "PYTHONPATH": str(Path(electron_bridge.__file__).resolve().parents[1]),
    }
    result = subprocess.run(
        [sys.executable, "-B", "-u", "-c", script],
        env=env,
        capture_output=True,
        text=True,
        timeout=20,
        check=True,
        **({"pipesize": 4096} if sys.platform == "linux" else {}),
    )
    assert result.stderr == ""
    lines = result.stdout.splitlines()
    assert len(lines) == 48
    decoded = []
    for number, line in enumerate(lines):
        try:
            decoded.append(json.loads(line))
        except json.JSONDecodeError as error:
            # Don't dump large response bodies on failure.
            raise AssertionError(f"bridge line {number} is malformed at {error.pos}") from None
    received = set()
    for message in decoded:
        payload = message["result"] if message["type"] == "response" else message["payload"]
        worker, sequence = payload["worker"], payload["sequence"]
        assert payload["text"] == "abcλ\n" * (700 if worker % 2 else 39000)
        assert message["type"] == ("event" if worker % 2 else "response")
        if worker % 2:
            assert message["event"] == "test.live"
        else:
            assert message["id"] == worker * 12 + sequence
            assert message["ok"] is True
        assert (worker, sequence) not in received
        received.add((worker, sequence))
    assert received == {(worker, sequence) for worker in range(4) for sequence in range(12)}
