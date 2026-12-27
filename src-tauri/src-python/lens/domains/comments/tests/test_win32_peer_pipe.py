"""Cross-platform tests for Windows local peer pipe helpers and caller guards."""

from __future__ import annotations

import asyncio
import json
import subprocess

import pytest

from lens.domains.comments import reply_ingress, win32_peer_pipe
from lens.domains.projects import ticket_caller


def test_validate_pipe_path_accepts_single_local_segment_only():
    valid = r"\\.\pipe\egregore-lens-reply-0123456789abcdef"
    assert win32_peer_pipe.validate_pipe_path(valid) == valid
    for bad in (
        "",
        r"\\server\pipe\egregore-lens-reply",
        "\\\\.\\pipe\\",
        r"\\.\pipe\a\b",
        r"\\.\pipe\a/b",
        r"\\.\pipe\a:b",
        r"\\.\pipe\..",
        r"\\.\pipe\foo..bar",
        r"\\.\pipe\bad" + "\x00name",
        "\\\\.\\pipe\\" + "x" * 205,
    ):
        with pytest.raises(ValueError):
            win32_peer_pipe.validate_pipe_path(bad)


def test_pipe_name_for_home_is_deterministic_and_scoped(tmp_path):
    a = tmp_path / "profile-a"
    b = tmp_path / "profile-b"
    name_a1 = win32_peer_pipe.pipe_name_for_home(a)
    name_a2 = win32_peer_pipe.pipe_name_for_home(a)
    name_b = win32_peer_pipe.pipe_name_for_home(b)
    assert name_a1 == name_a2
    assert name_a1 != name_b
    assert name_a1.startswith(r"\\.\pipe\egregore-lens-reply-")


def test_owner_only_pipe_sddl_builds_protected_dacl():
    sid = "S-1-5-21-1000-2000-3000-1001"
    assert win32_peer_pipe.owner_only_pipe_sddl(sid) == f"D:P(A;;GA;;;{sid})"
    for bad in ("", "SYSTEM", "not-a-sid"):
        with pytest.raises(ValueError):
            win32_peer_pipe.owner_only_pipe_sddl(bad)


def test_filter_ancestors_stops_on_pid_reuse_cycle_and_missing_time():
    # Valid chain: 30 (t=300) -> 20 (t=200) -> 10 (t=100)
    assert win32_peer_pipe.filter_ancestors_by_creation_time(
        30,
        {30: 20, 20: 10, 10: 0},
        {30: 300, 20: 200, 10: 100},
    ) == [(30, "300"), (20, "200"), (10, "100")]

    # PID reuse: parent 20 (t=500) is newer than child 30 (t=300) -> stop at 30.
    assert win32_peer_pipe.filter_ancestors_by_creation_time(
        30,
        {30: 20, 20: 10},
        {30: 300, 20: 500, 10: 100},
    ) == [(30, "300")]

    # Cycle: 30 -> 20 -> 30 stops cleanly without looping.
    assert win32_peer_pipe.filter_ancestors_by_creation_time(
        30,
        {30: 20, 20: 30},
        {30: 300, 20: 200},
    ) == [(30, "300"), (20, "200")]

    # Missing creation time stops cleanly.
    assert win32_peer_pipe.filter_ancestors_by_creation_time(
        30,
        {30: 20},
        {30: 300},
    ) == [(30, "300")]


def test_win32_identify_checks_start_time_and_refuses_service_mode(monkeypatch):
    monkeypatch.setattr(ticket_caller.os, "name", "nt")
    monkeypatch.setattr(ticket_caller, "_running_nexus", lambda: "nexus.exe")
    monkeypatch.setattr(ticket_caller, "_ancestors", lambda pid: [(pid, "300"), (200, "100")])

    # Service mode is explicitly unsupported on Windows (no silent fallback).
    with pytest.raises(ValueError, match="Windows service caller verification"):
        ticket_caller.identify(300, True)

    payload = json.dumps({
        "agents": [
            {
                "agentId": "agent-alpha",
                "registryActive": True,
                "observedPidAlive": True,
                "registryOsPid": 200,
            }
        ]
    }).encode("utf-8")
    monkeypatch.setattr(
        ticket_caller.subprocess,
        "run",
        lambda *a, **kw: subprocess.CompletedProcess(a[0], 0, stdout=payload, stderr=b""),
    )

    assert ticket_caller.identify(300, False) == ("agent-alpha", "agent")

    # Simulate PID reuse between before/after ancestor reads -> must refuse.
    calls = {"n": 0}

    def _changed_ancestors(pid):
        calls["n"] += 1
        return [(pid, "300"), (200, "100" if calls["n"] == 1 else "999")]

    monkeypatch.setattr(ticket_caller, "_ancestors", _changed_ancestors)
    with pytest.raises(ValueError, match="verified local ticket caller"):
        ticket_caller.identify(300, False)


def test_win32_ingress_refuses_capability_key_and_daemon_peer(monkeypatch, tmp_path):
    monkeypatch.setattr(reply_ingress.os, "name", "nt")
    assert reply_ingress._is_live_nexus_daemon_peer(1234) is False

    ingress = reply_ingress.ReplyIngress(None)
    ans = asyncio.run(
        ingress._handle_win32_request(
            {"v": 1, "request_id": "a" * 32, "token": "secret", "body": "hi"},
            4321,
        )
    )
    assert ans["ok"] is False
    assert ans["code"] == "unsupported_platform"
    assert "not supported on Windows yet" in ans["message"]

    bad = asyncio.run(ingress._handle_win32_request({"v": 1, "kind": "unknown"}, 4321))
    assert bad == {"ok": False, "code": "invalid"}


def test_cli_translates_truncated_pipe_eof_and_timeout_to_clean_error(monkeypatch, tmp_path):
    from lens import cli
    from lens.domains.comments import lens_thread

    monkeypatch.setattr(cli, "_supports_win32_peer_pipe", lambda: True)
    monkeypatch.setattr(
        win32_peer_pipe,
        "win32_named_pipe_round_trip",
        lambda *a, **kw: (_ for _ in ()).throw(EOFError("unexpected EOF")),
    )
    with pytest.raises(cli.CliError, match="Could not reach Lens local endpoint"):
        cli.UnixSocketBoardClient(tmp_path)._call("projects.list_projects", {})

    monkeypatch.setattr(
        win32_peer_pipe,
        "win32_named_pipe_round_trip",
        lambda *a, **kw: (_ for _ in ()).throw(TimeoutError("read deadline exceeded")),
    )
    with pytest.raises(cli.CliError, match="Could not reach Lens local endpoint"):
        cli.UnixSocketBoardClient(tmp_path)._call("projects.list_projects", {})

    monkeypatch.setattr(lens_thread.os, "name", "nt")
    monkeypatch.setattr(
        win32_peer_pipe,
        "win32_named_pipe_round_trip",
        lambda *a, **kw: (_ for _ in ()).throw(EOFError("unexpected EOF")),
    )
    args = type(
        "Args",
        (),
        {
            "id": "TH-1",
            "who": "agent",
            "body": "hello",
            "review_file": None,
            "base_version": None,
            "for_entry": None,
            "parsed_suggestions": [],
        },
    )()
    assert lens_thread._send_reply_via_lens(tmp_path, args) == 1


def test_win32_round_trip_translates_eof_and_server_sends_busy_outside_lock(monkeypatch):
    import threading
    import time

    # Client round_trip converts EOFError from truncated header/body into ConnectionError.
    monkeypatch.setattr(win32_peer_pipe.os, "name", "nt")
    closed = []

    class FakeK:
        def CloseHandle(self, h):
            closed.append(h)

    monkeypatch.setattr(win32_peer_pipe, "_win32_client_kernel32", lambda: FakeK())
    monkeypatch.setattr(win32_peer_pipe, "_open_windows_named_pipe_handle", lambda *a, **kw: 99)
    monkeypatch.setattr(win32_peer_pipe, "_write_all_overlapped", lambda *a, **kw: None)
    monkeypatch.setattr(
        win32_peer_pipe,
        "_read_exact_overlapped",
        lambda *a, **kw: (_ for _ in ()).throw(EOFError("pipe closed")),
    )
    with pytest.raises(ConnectionError, match="closed the connection unexpectedly"):
        win32_peer_pipe.win32_named_pipe_round_trip(
            r"\\.\pipe\egregore-lens-reply-test",
            b"\x00\x00\x00\x02{}",
            timeout=1.0,
        )
    assert closed == [99]

    # Bounded flush cancels a stuck FlushFileBuffers via CancelIoEx instead of hanging.
    cancelled = []
    unblock = threading.Event()

    class StuckFlushK:
        def FlushFileBuffers(self, h):
            unblock.wait(timeout=5.0)

        def CancelIoEx(self, h, ov):
            cancelled.append((h, ov))
            unblock.set()

    t0 = time.monotonic()
    win32_peer_pipe._flush_pipe_bounded(StuckFlushK(), 77, time.monotonic() + 0.15)
    assert (time.monotonic() - t0) < 1.5
    assert cancelled == [(77, None)]

    # `_serve_connection` must NOT hold `_active_lock` when sending `busy`, and must clean up cleanly.
    loop = asyncio.new_event_loop()
    server = win32_peer_pipe.Win32PeerPipeServer(
        r"\\.\pipe\egregore-lens-reply-test",
        loop,
        lambda req, pid: asyncio.sleep(0, result={"ok": True}),
        max_connections=1,
    )
    lock_free_during_send = {}

    class BusyK:
        def GetNamedPipeClientProcessId(self, h, out):
            out._obj.value = 1234
            return 1

        def DisconnectNamedPipe(self, h):
            return 1

        def CloseHandle(self, h):
            return 1

    server._kernel32 = BusyK()
    server._active = 1

    def fake_send(handle, payload, timeout_s=10.0):
        acquired = server._active_lock.acquire(blocking=False)
        lock_free_during_send["acquired"] = acquired
        lock_free_during_send["payload"] = payload
        if acquired:
            server._active_lock.release()

    monkeypatch.setattr(server, "_send_json", fake_send)
    server._serve_connection(55)
    loop.close()
    assert lock_free_during_send["acquired"] is True
    assert lock_free_during_send["payload"] == {"ok": False, "code": "busy"}
    assert server._active == 1


def test_overlapped_io_treats_pipe_not_connected_as_closed(monkeypatch):
    import ctypes
    import time

    class DisconnectedK:
        def CreateEventW(self, *a):
            return 101

        def ReadFile(self, *a):
            return 0

        def WriteFile(self, *a):
            return 0

        def CloseHandle(self, h):
            return 1

    monkeypatch.setattr(
        ctypes, "get_last_error", lambda: win32_peer_pipe._ERROR_PIPE_NOT_CONNECTED, raising=False
    )
    with pytest.raises(EOFError, match="pipe closed"):
        win32_peer_pipe._read_exact_overlapped(DisconnectedK(), 10, 4, time.monotonic() + 1.0)
    with pytest.raises(ConnectionError, match="closed the connection unexpectedly"):
        win32_peer_pipe._write_all_overlapped(DisconnectedK(), 10, b"hi", time.monotonic() + 1.0)
