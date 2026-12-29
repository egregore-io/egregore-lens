"""Fast stdlib Unix-socket path for ticket CLI (`<= 250ms` p95, zero aiohttp/pydantic
imports) and 0600 `perf-marks.jsonl` persistence for Lens cold_open / chat_switch / refresh.
"""
from __future__ import annotations

import asyncio
import json
import os
import stat
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pytest

from lens import cli
from lens.domains.comments import reply_ingress
from lens.domains.logs.service import LogsService, PERF_MARKS_LOG_FILE
from lens.schemas import LogAppendPerfMarksArgs, LogPerfMarkDto


@pytest.fixture
def isolated_reply_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    import lens.appspace as appspace

    home = tmp_path / "lens-home"
    home.mkdir(mode=0o700)
    monkeypatch.setenv("LENS_DATA_HOME", str(home))
    monkeypatch.setattr(appspace, "LENS_DATA_HOME", home)
    return home


@pytest.mark.asyncio
async def test_reply_sock_cli_invoke_roundtrip_allowlist_and_large_payload(
    nexus_cli_identity,
    isolated_reply_home: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[str, dict[str, Any]]] = []

    async def fake_dispatch(name: str, args: dict[str, Any], app_handle: Any) -> Any:
        calls.append((name, dict(args)))
        if name == "projects.ref_lookup":
            return {
                "task": {
                    "id": "board-socket-fast",
                    "ref": args["ref"],
                    "status": "in_progress",
                    "priority": "high",
                    "title": "Speed targets",
                    "description": "Fast ticket CLI over reply.sock",
                    "labels": ["feature"],
                    "idea": False,
                    "assignee": {"id": "validator"},
                }
            }
        if name == "projects.action_items_list":
            # > 600 KiB payload proves CLI_RESPONSE_FRAME_MAX lifts the legacy 512 KiB ceiling.
            return {
                "items": [
                    {
                        "id": f"itm-{i}",
                        "ref": f"T-{i + 1}",
                        "status": "todo",
                        "priority": "medium",
                        "title": f"Ticket {i + 1} " + ("x" * 600),
                        "labels": [],
                        "idea": False,
                        "assignee": {"id": ""},
                    }
                    for i in range(1100)
                ]
            }
        if name == "board.shared_discussions_enabled":
            return False
        if name == "comments.agent_reply":
            return {"ok": True, "binding": args.get("expected_profile_binding")}
        raise ValueError(f"unexpected {name}")

    from lens.runtime import command as runtime_command

    monkeypatch.setattr(runtime_command, "dispatch", fake_dispatch)

    ingress = reply_ingress.ReplyIngress(app_handle=None)
    status = await ingress.start()
    assert status.state == "listening", status.reason
    try:
        client = cli.UnixSocketBoardClient(isolated_reply_home)

        # 1. Ticket lookup over 0600 Unix socket
        looked = await asyncio.to_thread(client._call, "projects.ref_lookup", {"ref": "T-92"})
        assert looked["task"]["ref"] == "T-92"

        # 2. Large (> 512 KiB) action_items_list payload succeeds cleanly
        listed = await asyncio.to_thread(client._call, "projects.action_items_list", {})
        assert len(listed["items"]) == 1100

        # 3. comments.agent_reply auto-injects server's profile binding
        from lens.domains.comments.authority import profile_binding_for_home

        replied = await asyncio.to_thread(
            client._call,
            "comments.agent_reply",
            {"ref": "T-92/TH-1", "body": "Ready", "who": "validator"},
        )
        assert replied["binding"] == profile_binding_for_home(isolated_reply_home)

        # 4. Unlisted / disallowed methods are strictly refused on the server
        bad = await ingress._admit(
            {"v": 1, "kind": "cli_invoke", "method": "system.exec", "args": {}},
            pid=os.getpid(),
            uid=os.geteuid(),
        )
        assert bad == {"ok": False, "code": "invalid"}

        # 5. Measure real subprocess `python3 -I lens/cli.py projects ticket show T-42` latency
        #    AND assert neither `aiohttp` nor `pydantic` is imported!
        cli_py = Path(cli.__file__).resolve()
        env = {
            **os.environ,
            "LENS_DATA_HOME": str(isolated_reply_home),
        }
        env.pop("LENS_CDP_URL", None)

        async def run_cli_once() -> tuple[float, str]:
            t0 = time.perf_counter()
            proc = await asyncio.create_subprocess_exec(
                sys.executable,
                "-I",
                str(cli_py),
                "projects",
                "ticket",
                "show",
                "T-92",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
            )
            out_b, err_b = await proc.communicate()
            dt_ms = (time.perf_counter() - t0) * 1000.0
            assert proc.returncode == 0, err_b.decode("utf-8", errors="replace")
            return dt_ms, out_b.decode("utf-8")

        # Also wire updates & threads stubs for `ticket show`
        orig_dispatch = fake_dispatch

        async def show_dispatch(name: str, args: dict[str, Any], app_handle: Any) -> Any:
            if name == "projects.action_item_updates_list":
                return {"updates": []}
            if name == "comments.threads_list":
                return {"threads": [], "threads_before": None}
            return await orig_dispatch(name, args, app_handle)

        monkeypatch.setattr(runtime_command, "dispatch", show_dispatch)

        samples: list[float] = []
        for _ in range(5):
            dt_ms, out = await run_cli_once()
            assert "T-92" in out
            assert "Fast ticket CLI over reply.sock" in out
            samples.append(dt_ms)
        samples.sort()
        assert samples[-1] <= 250.0, f"fast socket ticket CLI must be <= 250ms (samples={samples})"

        # Verify pure stdlib: `aiohttp` and `pydantic` are NEVER imported on the fast socket path.
        imp = await asyncio.create_subprocess_exec(
            sys.executable,
            "-I",
            "-X",
            "importtime",
            str(cli_py),
            "projects",
            "ticket",
            "show",
            "T-92",
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
            env=env,
        )
        _, imp_err = await imp.communicate()
        assert imp.returncode == 0
        imported_lines = imp_err.decode("utf-8", errors="replace")
        assert "| aiohttp" not in imported_lines, "fast ticket CLI must not import aiohttp"
        assert "| pydantic" not in imported_lines, "fast ticket CLI must not import pydantic"
    finally:
        await ingress.stop()


@pytest.mark.asyncio
async def test_logs_service_append_perf_marks_writes_0600_jsonl_and_rejects_symlink(
    tmp_path: Path,
) -> None:
    logs_root = tmp_path / "logs"
    service = LogsService(
        logs_root=logs_root,
        cache_root=tmp_path / "cache",
    )
    try:
        res = await service.append_perf_marks(
            LogAppendPerfMarksArgs(
                entries=[
                    LogPerfMarkDto(
                        ts_ms=1_797_443_000_000,
                        kind="cold_open",
                        duration_ms=842.5,
                        target_ms=2000.0,
                        within_target=True,
                        source="app.mount",
                        renderer="electron",
                        details={"mountDeltaMs": 120.2},
                    ),
                    LogPerfMarkDto(
                        ts_ms=1_797_443_001_000,
                        kind="chat_switch",
                        duration_ms=48.1,
                        target_ms=150.0,
                        within_target=True,
                        source="nexus.runtime",
                        renderer="electron",
                        details={"mode": "dm", "cached": True},
                    ),
                    LogPerfMarkDto(
                        ts_ms=1_797_443_002_000,
                        kind="refresh",
                        duration_ms=112.4,
                        target_ms=300.0,
                        within_target=True,
                        source="nexus.runtime",
                        renderer="electron",
                        details={"trigger": "reveal", "ok": True},
                    ),
                ]
            ),
            app_handle=None,  # type: ignore[arg-type]
        )
        assert res.appended == 3
        out_path = logs_root / PERF_MARKS_LOG_FILE
        assert out_path.is_file()
        assert stat.S_IMODE(os.lstat(out_path).st_mode) == 0o600
        lines = [json.loads(line) for line in out_path.read_text(encoding="utf-8").splitlines()]
        assert [row["kind"] for row in lines] == ["cold_open", "chat_switch", "refresh"]
        assert all(row["within_target"] is True for row in lines)
        assert lines[0]["target_ms"] == 2000.0
        assert lines[1]["target_ms"] == 150.0
        assert lines[2]["target_ms"] == 300.0

        # Refuses symlink target (O_NOFOLLOW).
        out_path.unlink()
        decoy = tmp_path / "decoy.jsonl"
        decoy.write_text("", encoding="utf-8")
        out_path.symlink_to(decoy)
        with pytest.raises(OSError):
            await service.append_perf_marks(
                LogAppendPerfMarksArgs(
                    entries=[
                        LogPerfMarkDto(
                            ts_ms=1_797_443_003_000,
                            kind="refresh",
                            duration_ms=10.0,
                            target_ms=300.0,
                            within_target=True,
                        )
                    ]
                ),
                app_handle=None,  # type: ignore[arg-type]
            )
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_shared_thread_cli_private_frames_and_socket_authority(
    nexus_cli_identity,
    isolated_reply_home: Path, monkeypatch: pytest.MonkeyPatch, capsys,
) -> None:
    from lens import electron_bridge
    from lens.domains.projects import ticket_caller
    from lens.runtime import command

    shared = True
    frames = []
    host = electron_bridge.ElectronAppHandle()
    loop = asyncio.get_running_loop()

    async def dispatch(name, args, app):
        assert name == "board.shared_discussions_enabled"
        return shared

    def send(frame):
        frames.append(frame)
        assert frame["type"] == "threadCli"
        result = {
            "comments.agent_reply": {"id": "e"},
            "comments.thread_resolve": {"thread": {"id": "t"}, "entry": {"address": "TH-1:0af"}},
            "comments.entries_list": {"thread_id": "t", "entries": [{"id": "e"}]},
            "comments.threads_list": {"threads": [{"thread": {"ref": "TH-1"}}], "threads_before": None},
        }[frame["method"]]
        loop.call_soon_threadsafe(host.thread_cli_result, {
            "type": "threadCliResult", "id": frame["id"], "ok": True, "result": result,
        })

    def identify(pid, service):
        assert pid == os.getpid() and service is False
        return "agent-id", "agent"

    monkeypatch.setattr(command, "dispatch", dispatch)
    monkeypatch.setattr(ticket_caller, "identify", identify)
    monkeypatch.setattr(electron_bridge, "write_line", send)
    ingress = reply_ingress.ReplyIngress(host)
    assert (await ingress.start()).state == "listening"
    try:
        client = cli.UnixSocketBoardClient(isolated_reply_home)
        args = {"ref": "TH-1:0af", "body": "Hi", "who": "somebody else"}
        monkeypatch.setenv("LENS_CDP_URL", "http://localhost:9999")
        monkeypatch.setattr(cli, "_command_home", lambda home: isolated_reply_home)
        assert await asyncio.to_thread(cli.main, ["thread", "reply", args["ref"], args["body"]]) == 0
        assert json.loads(capsys.readouterr().out) == {"id": "e"}
        assert await asyncio.to_thread(cli.main, ["projects", "thread", "history", args["ref"]]) == 0
        assert [json.loads(line) for line in capsys.readouterr().out.splitlines()] == [
            {"id": "t", "entry": {"address": "TH-1:0af"}}, {"id": "e"},
        ]
        assert frames[2]["args"] == {"thread_id": "t", "limit": 100}
        assert frames[0]["args"] == {"ref": "TH-1:0af", "body": "Hi"}
        assert frames[0]["agentId"] == "agent-id"
        for extra in [{"expected_profile_binding": "wrong"}, {"agentId": "untrusted"}]:
            with pytest.raises(cli.CliError):
                await asyncio.to_thread(client._call, "comments.agent_reply", {**args, **extra})
        await asyncio.to_thread(client._call, "comments.thread_resolve", {"ref": "TH-1:0af"})
        assert frames[-1]["agentId"] is None
        listed = {"subject": {"kind": "task", "taskId": "k"}, "entry_limit": 1, "thread_limit": 50}
        page = await asyncio.to_thread(client._call, "comments.threads_list", listed)
        assert page["threads"] == [{"thread": {"ref": "TH-1"}}]
        assert (frames[-1]["args"], frames[-1]["agentId"]) == (listed, None)
        shared = False
        with pytest.raises(cli.CliError, match="store changed"):
            await asyncio.to_thread(client._call, "comments.entries_list", {"thread_id": "t", "limit": 100})
        assert len(frames) == 5
        assert not host._thread_calls
    finally:
        await ingress.stop()


@pytest.mark.asyncio
async def test_thread_cli_reordered_answers_do_not_cross_requests(monkeypatch: pytest.MonkeyPatch) -> None:
    from lens import electron_bridge

    frames = asyncio.Queue()
    loop = asyncio.get_running_loop()
    host = electron_bridge.ElectronAppHandle()
    monkeypatch.setattr(electron_bridge, "write_line", lambda msg: loop.call_soon_threadsafe(frames.put_nowait, msg))
    pending = [asyncio.create_task(host.thread_cli("comments.thread_resolve", {"ref": ref}, None))
               for ref in ("TH-1", "TH-2")]
    sent = [await asyncio.wait_for(frames.get(), 2) for _ in pending]
    for frame in reversed(sent):
        host.thread_cli_result({"id": frame["id"], "ok": True, "result": frame["args"]})
        host.thread_cli_result({"id": frame["id"], "ok": False, "error": "late duplicate"})
    assert await asyncio.gather(*pending) == [{"ref": "TH-1"}, {"ref": "TH-2"}]
    assert not host._thread_calls

    refused = asyncio.create_task(host.thread_cli("comments.thread_resolve", {"ref": "TH-3"}, None))
    frame = await asyncio.wait_for(frames.get(), 2)
    host.thread_cli_result({"type": "threadCliResult", "id": frame["id"], "ok": False,
                            "error": {"kind": "not_found", "message": "Discussion not found"}})
    with pytest.raises(RuntimeError, match="Discussion not found"):
        await refused
    assert not host._thread_calls
