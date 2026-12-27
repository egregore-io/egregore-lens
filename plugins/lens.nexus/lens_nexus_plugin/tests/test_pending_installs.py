"""Tests for read-only pending-install detection, Needs-you socket sync, and Jobs-SDK job."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shlex
import socket
import struct
import subprocess
import sys
import threading
import time

import pytest

from lens_nexus_plugin.loop_platform import PlatformLoops
from lens_nexus_plugin.nexus_loops_systemd import SystemdAdapter
from lens_nexus_plugin.pending_installs import (
    DEDUPE_KEY_LENS,
    DEDUPE_KEY_NEXUS,
    DEDUPE_KEY_PACT_MEMORY,
    PENDING_INSTALLS_JOB_NAME,
    PENDING_INSTALLS_JOB_SCHEDULE,
    WHO,
    NeedsYouSocketClient,
    NeedsYouTransportError,
    check_lens_install,
    check_nexus_install,
    check_pact_memory_mcp_install,
    ensure_pending_installs_job,
    sync_pending_installs,
)


def _write_exec(path: Path, body: str | bytes = b"#!/bin/sh\nexit 99\n", *, mtime: float | None = None) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(body, str):
        path.write_text(body, encoding="utf-8")
    else:
        path.write_bytes(body)
    path.chmod(0o755)
    if mtime is not None:
        os.utime(path, (mtime, mtime))
    return path


def _make_nexus_installer(
    release_dir: Path,
    home: Path,
    *,
    series: str,
    sha: str,
    full_pin: str,
    stage_binary: bool = True,
    mtime: float | None = None,
    canary_path: Path | None = None,
) -> tuple[Path, Path]:
    script = release_dir / f"install-desktop-{series}-next-{sha}.sh"
    canary_line = f"touch {canary_path}\n" if canary_path else ""
    body = (
        "#!/usr/bin/env bash\n"
        "# nexus-owner: examiner\n"
        "# Run only from Overseer's desktop account.\n"
        f"# Installs 0.{series[1]}.{series[2]}-next Nexus RC {full_pin} over previous:\n"
        "#   - T-62: wire model-traffic proxy\n"
        "#   - T-1630: emit model ID on usage_observed\n"
        "set -Eeuo pipefail\n"
        f'state="$HOME/.local/state/nexus/desktop-{series}-next-{sha}"\n'
        f"pin={full_pin}\n"
        f"{canary_line}"
        "exit 99\n"
    )
    _write_exec(script, body, mtime=mtime)
    staged_bin = home / ".local" / "state" / "nexus" / f"desktop-{series}-next-{sha}" / "runtime" / "bin" / "nexus"
    if stage_binary:
        _write_exec(staged_bin, b"#!/bin/sh\nexit 0\n", mtime=mtime)
    return script, staged_bin


def _make_memory_installer(
    release_dir: Path,
    home: Path,
    *,
    sha: str,
    full_pin: str,
    stage_binary: bool = True,
    mtime: float | None = None,
) -> tuple[Path, Path]:
    script = release_dir / f"install-pact-memory-mcp-{sha}.sh"
    body = (
        "#!/usr/bin/env bash\n"
        "# nexus-owner: examiner\n"
        "# Run only from Overseer's desktop account.\n"
        f"# Upgrades PACT Semantic Memory Search MCP Provider ({full_pin}):\n"
        "#   - T-1597: reserve 256M for retrieval\n"
        "set -Eeuo pipefail\n"
        f'state="$HOME/.local/state/nexus/pact-memory-mcp-{sha}"\n'
        f"pin={full_pin}\n"
        "exit 99\n"
    )
    _write_exec(script, body, mtime=mtime)
    staged_bin = home / ".local" / "state" / "nexus" / f"pact-memory-mcp-{sha}" / "runtime" / "bin" / "pact-memory-mcp"
    if stage_binary:
        _write_exec(staged_bin, b"#!/bin/sh\nexit 0\n", mtime=mtime)
    return script, staged_bin


def _fake_systemd_runner(units: dict[str, tuple[str, str]]):
    def run(argv, **kwargs):
        if argv[:4] == ["systemctl", "--user", "show", "-P"]:
            unit = argv[-1]
            if unit in units:
                active, exec_start = units[unit]
                return subprocess.CompletedProcess(argv, 0, f"{active}\n{exec_start}\n", "")
            return subprocess.CompletedProcess(argv, 1, "", "unit not found")
        return subprocess.run(argv, **kwargs)

    return run


class _RecordingNeedsYouClient:
    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.resolves: list[dict] = []

    def request_attention(self, **kwargs):
        self.requests.append(kwargs)
        return {"ok": True, "created": True, "deduplicated": False}

    def resolve_attention(self, **kwargs):
        self.resolves.append(kwargs)
        return {"ok": True, "cleared": True}


def _run_git(repo: Path, *args: str) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    res = subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True, env=env)
    return res.stdout.strip()


def _init_lens_git_fixture(tmp_path: Path) -> tuple[Path, Path, str, str]:
    repo = tmp_path / "egregore-lens"
    repo.mkdir()
    _run_git(repo, "init", "-b", "main")
    (repo / "README.md").write_text("v1\n", encoding="utf-8")
    _run_git(repo, "add", "README.md")
    _run_git(repo, "commit", "-m", "Initial commit")
    sha1 = _run_git(repo, "rev-parse", "HEAD")

    checkout = tmp_path / "egregore-lens-integration-npm"
    _run_git(repo, "worktree", "add", "--detach", str(checkout), sha1)

    (repo / "README.md").write_text("v2\n", encoding="utf-8")
    _run_git(repo, "add", "README.md")
    _run_git(repo, "commit", "-m", "Add pending feature A")
    (repo / "README.md").write_text("v3\n", encoding="utf-8")
    _run_git(repo, "add", "README.md")
    _run_git(repo, "commit", "-m", "Add pending feature B")
    sha3 = _run_git(repo, "rev-parse", "main")
    return repo, checkout, sha1, sha3


def test_nexus_detector_picks_latest_staged_ignores_unstaged_and_symlinks_and_clears_after_install(tmp_path: Path):
    home = tmp_path / "home"
    rel = tmp_path / "release"
    rel.mkdir(parents=True)
    canary = tmp_path / "must-never-run"
    now = time.time()

    # Older staged installer
    _make_nexus_installer(
        rel, home, series="031", sha="321baf5c", full_pin="321baf5c4d7f1a3b849143a55309e2f98599d162",
        stage_binary=True, mtime=now - 200,
    )
    # Newest staged installer (pending)
    newest_script, newest_bin = _make_nexus_installer(
        rel, home, series="032", sha="21e103f1", full_pin="21e103f12f83d286b9ccc47412c0e14fccb6a19e",
        stage_binary=True, mtime=now - 50, canary_path=canary,
    )
    # Newer series WITHOUT staged runtime must be skipped!
    _make_nexus_installer(
        rel, home, series="033", sha="deadbeef", full_pin="deadbeef00000000000000000000000000000000",
        stage_binary=False, mtime=now,
    )
    # Symlinked installer script must be ignored!
    evil_target = tmp_path / "evil.sh"
    _write_exec(evil_target, "#!/bin/sh\n")
    (rel / "install-desktop-099-next-ffffffff.sh").symlink_to(evil_target)

    old_bin = home / ".local" / "state" / "nexus" / "desktop-031-next-321baf5c" / "runtime" / "bin" / "nexus"
    runner_old = _fake_systemd_runner({
        "nexus-daemon.service": ("active", f"{{ path={old_bin} ; argv[]={old_bin} daemon run ; }}"),
    })

    pending = check_nexus_install(release_dir=rel, home=home, runner=runner_old)
    assert pending.status == "pending"
    assert pending.dedupe_key == DEDUPE_KEY_NEXUS
    assert pending.installed_version == "321baf5c"
    assert pending.pending_version == "21e103f1"
    assert pending.version_key == "21e103f1"
    assert pending.command == f"{newest_script} --install"
    assert "T-62" in pending.detail
    assert not canary.exists(), "read-only check must NEVER execute any installer script"

    # Once installed, systemd points at newest_bin -> up_to_date!
    runner_new = _fake_systemd_runner({
        "nexus-daemon.service": ("active", f"{{ path={newest_bin} ; argv[]={newest_bin} daemon run ; }}"),
    })
    done = check_nexus_install(release_dir=rel, home=home, runner=runner_new)
    assert done.status == "up_to_date"
    assert done.command is None

    # Fallback when systemd is unavailable: ~/.local/bin/nexus symlink identifies installed version!
    cli_link = home / ".local" / "bin" / "nexus"
    cli_link.parent.mkdir(parents=True, exist_ok=True)
    cli_link.symlink_to(newest_bin)
    done_fallback = check_nexus_install(release_dir=rel, home=home, runner=_fake_systemd_runner({}))
    assert done_fallback.status == "up_to_date"


def test_pact_memory_mcp_detector_pending_unit_fallback_and_up_to_date(tmp_path: Path):
    home = tmp_path / "home"
    rel = tmp_path / "release"
    rel.mkdir(parents=True)
    now = time.time()

    _make_memory_installer(
        rel, home, sha="3741134f", full_pin="3741134f00000000000000000000000000000001",
        stage_binary=True, mtime=now - 100,
    )
    newest_script, newest_bin = _make_memory_installer(
        rel, home, sha="a3230072", full_pin="a32300721bf62e19ab10c57404523accb30917b8",
        stage_binary=True, mtime=now - 10,
    )

    # Fallback unit file on disk when systemd is offline
    unit_file = home / ".config" / "systemd" / "user" / "nexus-pact-memory-mcp.service"
    unit_file.parent.mkdir(parents=True, exist_ok=True)
    unit_file.write_text("# nexus-owner: examiner pact-memory-mcp 3741134f\n[Service]\n", encoding="utf-8")

    pending = check_pact_memory_mcp_install(release_dir=rel, home=home, runner=_fake_systemd_runner({}))
    assert pending.status == "pending"
    assert pending.dedupe_key == DEDUPE_KEY_PACT_MEMORY
    assert pending.installed_version == "3741134f"
    assert pending.pending_version == "a3230072"
    assert pending.command == f"{newest_script} --install"

    # Installed and active on systemd -> up_to_date
    runner_new = _fake_systemd_runner({
        "nexus-pact-memory-mcp.service": ("active", f"{{ path={newest_bin} ; argv[]={newest_bin} serve ; }}"),
    })
    done = check_pact_memory_mcp_install(release_dir=rel, home=home, runner=runner_new)
    assert done.status == "up_to_date"
    assert done.command is None


def test_lens_detector_behind_main_up_to_date_ahead_and_restart_needed(tmp_path: Path):
    home = tmp_path / "home"
    repo, checkout, sha1, sha3 = _init_lens_git_fixture(tmp_path)
    launcher = home / ".local" / "state" / "lens-lane-tools" / "start-lens-release.sh"
    _write_exec(launcher, "#!/bin/sh\n")
    cache_dir = home / ".cache" / "overseer-lens-release" / "deadbeefkey"
    (cache_dir / "renderer").mkdir(parents=True)

    runner = _fake_systemd_runner({
        "lens-projects-run": (
            "active",
            f"{{ path={launcher} ; argv[]={launcher} --serve {cache_dir / 'renderer'} {checkout} deadbeefkey ; }}",
        ),
    })

    # 1) Checkout at sha1, main at sha3 (2 commits ahead) -> pending!
    pending = check_lens_install(lens_repo=repo, home=home, runner=runner)
    assert pending.status == "pending"
    assert pending.dedupe_key == DEDUPE_KEY_LENS
    assert pending.installed_version == sha1[:8]
    assert pending.pending_version == sha3[:8]
    assert "2 commits ahead" in pending.reason
    assert f"git -C {checkout} checkout --detach {sha3}" in (pending.command or "")
    assert "systemctl --user stop lens-projects-run" in (pending.command or "")
    assert str(launcher) in (pending.command or "")

    # 2) Move checkout to main while served cache_dir is strictly older -> restart-only pending!
    old_ts = time.time() - 3600
    os.utime(cache_dir, (old_ts, old_ts))
    _run_git(checkout, "checkout", "--detach", sha3)
    restart_res = check_lens_install(lens_repo=repo, home=home, runner=runner)
    assert restart_res.status == "pending"
    assert restart_res.version_key == f"{sha3[:8]}-restart"
    assert restart_res.metadata.get("restartOnly") is True
    assert "git -C" not in (restart_res.command or "")

    # 3) After restart (fresh served cache_dir mtime >= checkout HEAD mtime) -> up_to_date!
    fresh_ts = time.time() + 10
    os.utime(cache_dir, (fresh_ts, fresh_ts))
    up_to_date = check_lens_install(lens_repo=repo, home=home, runner=runner)
    assert up_to_date.status == "up_to_date"
    assert up_to_date.command is None

    # 4) Running checkout ahead of main (contains main) -> up_to_date (never suggests downgrade)!
    (checkout / "extra.txt").write_text("local ahead\n", encoding="utf-8")
    _run_git(checkout, "add", "extra.txt")
    _run_git(checkout, "commit", "-m", "Ahead of main")
    os.utime(cache_dir, (time.time() + 20, time.time() + 20))
    ahead = check_lens_install(lens_repo=repo, home=home, runner=runner)
    assert ahead.status == "up_to_date"


def test_sync_pending_installs_raises_actions_clears_after_install_and_skips_unavailable(tmp_path: Path):
    home = tmp_path / "home"
    rel = tmp_path / "release"
    rel.mkdir(parents=True)
    now = time.time()

    _make_nexus_installer(
        rel, home, series="032", sha="21e103f1", full_pin="21e103f12f83d286b9ccc47412c0e14fccb6a19e",
        stage_binary=True, mtime=now,
    )
    mem_script, mem_bin = _make_memory_installer(
        rel, home, sha="a3230072", full_pin="a32300721bf62e19ab10c57404523accb30917b8",
        stage_binary=True, mtime=now,
    )
    old_nexus_bin = home / ".local" / "state" / "nexus" / "desktop-031-next-321baf5c" / "runtime" / "bin" / "nexus"
    runner = _fake_systemd_runner({
        "nexus-daemon.service": ("active", f"{{ path={old_nexus_bin} ; argv[]={old_nexus_bin} daemon run ; }}"),
        "nexus-pact-memory-mcp.service": ("active", f"{{ path={mem_bin} ; argv[]={mem_bin} serve ; }}"),
    })

    # Pass a nonexistent lens_repo so Lens is "unavailable" (neither raised nor cleared!)
    client = _RecordingNeedsYouClient()
    out = sync_pending_installs(
        client=client,
        apply=True,
        release_dir=rel,
        lens_repo=tmp_path / "missing-lens-repo",
        home=home,
        runner=runner,
    )
    assert out["ok"] is True
    assert len(client.requests) == 1
    req = client.requests[0]
    assert req["type"] == "action"
    assert req["action_kind"] == "command"
    assert req["project_id"] is None
    assert req["dedupe_key"] == DEDUPE_KEY_NEXUS
    assert req["version_key"] == "21e103f1"
    assert req["who"] == WHO
    assert req["command"].endswith("--install")

    assert len(client.resolves) == 1
    assert client.resolves[0]["dedupe_key"] == DEDUPE_KEY_PACT_MEMORY
    assert client.resolves[0]["who"] == WHO

    # Lens was unavailable -> skipped cleanly (not in requests or resolves)
    assert any(a["component"] == "lens" and a["op"] == "skip" for a in out["actions"])
    assert mem_script.exists()


def _start_mock_reply_socket(sock_path: Path, received: list[dict], *, mode: int = 0o600):
    sock_path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(sock_path))
    os.chmod(sock_path, mode)
    srv.listen(8)
    srv.settimeout(0.2)
    stop = threading.Event()

    def serve():
        while not stop.is_set():
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with conn:
                hdr = conn.recv(4)
                if len(hdr) < 4:
                    continue
                (length,) = struct.unpack(">I", hdr)
                buf = b""
                while len(buf) < length:
                    chunk = conn.recv(length - len(buf))
                    if not chunk:
                        break
                    buf += chunk
                msg = json.loads(buf.decode("utf-8"))
                received.append(msg)
                reply = json.dumps({"ok": True, "created": True, "cleared": True}).encode("utf-8")
                conn.sendall(struct.pack(">I", len(reply)) + reply)
        srv.close()

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    return stop, thread


def test_needs_you_socket_client_wire_contract_and_permission_refusal(tmp_path: Path):
    data_home = tmp_path / "lens-data"
    sock_path = data_home / "comment-reply" / "reply.sock"
    received: list[dict] = []
    stop, thread = _start_mock_reply_socket(sock_path, received, mode=0o600)
    try:
        client = NeedsYouSocketClient(data_home=data_home)
        client.request_attention(
            type="action",
            reason="Install Nexus 0.3.2-next (21e103f1)",
            detail="Details",
            project_id=None,
            dedupe_key=DEDUPE_KEY_NEXUS,
            version_key="21e103f1",
            action_kind="command",
            command="/path/install-desktop-032-next-21e103f1.sh --install",
            cwd="/path",
            metadata={"component": "nexus", "pending": "21e103f1"},
            who=WHO,
        )
        client.resolve_attention(
            dedupe_key=DEDUPE_KEY_PACT_MEMORY,
            resolution_reason="Installed version matches pending build",
            who=WHO,
        )
    finally:
        stop.set()
        thread.join(timeout=2)

    assert len(received) == 2
    req_frame, res_frame = received
    assert req_frame["v"] == 1
    assert req_frame["kind"] == "needs_you_request"
    assert req_frame["type"] == "action"
    assert req_frame["dedupeKey"] == DEDUPE_KEY_NEXUS
    assert req_frame["versionKey"] == "21e103f1"
    assert req_frame["actionKind"] == "command"
    assert req_frame["command"] == "/path/install-desktop-032-next-21e103f1.sh --install"
    assert req_frame["who"] == WHO

    assert res_frame["v"] == 1
    assert res_frame["kind"] == "needs_you_resolve"
    assert res_frame["dedupeKey"] == DEDUPE_KEY_PACT_MEMORY
    assert res_frame["resolutionReason"] == "Installed version matches pending build"
    assert res_frame["who"] == WHO

    # Unsafe socket mode (0o644) must be refused before connecting!
    unsafe_home = tmp_path / "unsafe-data"
    unsafe_sock = unsafe_home / "comment-reply" / "reply.sock"
    stop2, thread2 = _start_mock_reply_socket(unsafe_sock, [], mode=0o644)
    try:
        with pytest.raises(NeedsYouTransportError, match="unsafe ownership or permissions"):
            NeedsYouSocketClient(data_home=unsafe_home).resolve_attention(dedupe_key=DEDUPE_KEY_NEXUS)
    finally:
        stop2.set()
        thread2.join(timeout=2)


def test_jobs_sdk_registration_respects_operator_edits_and_runs_isolated_standalone(tmp_path: Path, monkeypatch):
    def noop_runner(argv, **kwargs):
        return subprocess.CompletedProcess(argv, 0, "", "")

    units = tmp_path / "units"
    units.mkdir()
    platform = PlatformLoops(tmp_path / "loops", SystemdAdapter(units, noop_runner), platform="linux")
    platform.fallback.runner = noop_runner

    # 1) Default seeding resolves portable system python3 rather than a transient venv or desktop sys.executable.
    monkeypatch.setattr(sys, "executable", "/opt/transient-worktree/.venv/bin/egregore-lens-desktop")
    first = ensure_pending_installs_job(platform)
    assert first["seeded"] is True
    loop_id = first["id"]
    deployed_script = Path(first["script"])
    assert deployed_script.is_file()

    snap = platform.snapshot()
    assert len(snap["loops"]) == 1
    job = snap["loops"][0]
    assert job["id"] == loop_id
    assert job["name"] == PENDING_INSTALLS_JOB_NAME
    assert job["kind"] == "script"
    assert job["delivery"] == "quiet"
    assert job["schedule"] == PENDING_INSTALLS_JOB_SCHEDULE
    assert job["project"] is None
    assert job["owner_kind"] == "system"
    assert job["enabled"] is True
    assert "egregore-lens-desktop" not in job["command"]
    assert "python3" in job["command"].split()[0]

    # 2) Crash recovery: if .builtin-jobs.json is missing while the system job already exists, adopt without duplicating.
    seed_file = platform.fallback.state_dir / ".builtin-jobs.json"
    seed_file.unlink()
    recovered = ensure_pending_installs_job(platform)
    assert recovered["seeded"] is False
    assert recovered["id"] == loop_id
    assert len(platform.snapshot()["loops"]) == 1
    assert seed_file.is_file()

    # 3) Operator pauses -> re-seeding stays idempotent and keeps it paused.
    platform.set_enabled(loop_id, False)
    second = ensure_pending_installs_job(platform)
    assert second["seeded"] is False
    assert platform.snapshot()["loops"][0]["enabled"] is False

    # 4) Operator deletes -> re-seeding respects deletion (never resurrects!).
    platform.delete(loop_id)
    third = ensure_pending_installs_job(platform)
    assert third["seeded"] is False
    assert platform.snapshot()["loops"] == []

    # 5) Execute the deployed standalone script with system `python3 -I` against a real AF_UNIX reply.sock!
    home = tmp_path / "fake-home"
    rel = tmp_path / "release"
    rel.mkdir()
    _make_nexus_installer(
        rel, home, series="032", sha="21e103f1", full_pin="21e103f12f83d286b9ccc47412c0e14fccb6a19e",
        stage_binary=True, mtime=time.time(),
    )
    data_home = tmp_path / "lens-data"
    sock_path = data_home / "comment-reply" / "reply.sock"
    received: list[dict] = []
    stop, thread = _start_mock_reply_socket(sock_path, received, mode=0o600)
    resolved_py = shlex.split(job["command"])[0]
    try:
        proc = subprocess.run(
            [
                resolved_py,
                "-I",
                str(deployed_script),
                "--apply",
                "--json",
                "--data-home",
                str(data_home),
                "--release-dir",
                str(rel),
                "--lens-repo",
                str(tmp_path / "no-lens"),
            ],
            env={"HOME": str(home), "PATH": os.environ.get("PATH", "/usr/bin:/bin")},
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
    finally:
        stop.set()
        thread.join(timeout=2)

    assert proc.returncode == 0, proc.stderr
    payload = json.loads(proc.stdout)
    assert payload["ok"] is True
    assert any(frame["kind"] == "needs_you_request" and frame["dedupeKey"] == DEDUPE_KEY_NEXUS for frame in received)


def test_verify_pending_install_item(tmp_path: Path):
    from types import SimpleNamespace
    from lens_nexus_plugin.pending_installs import verify_pending_install_item

    home = tmp_path / "home"
    rel = tmp_path / "release"
    rel.mkdir()
    _, newest_bin = _make_nexus_installer(
        rel,
        home,
        series="032",
        sha="21e103f1",
        full_pin="21e103f12f83d286b9ccc47412c0e14fccb6a19e",
        stage_binary=True,
        mtime=time.time(),
    )

    # 1. Unrelated action item -> returns None (not handled by pending-installs)
    unrelated = SimpleNamespace(dedupe_key="action:a_auditor:custom", version_key="", metadata={})
    assert verify_pending_install_item(unrelated, release_dir=rel, home=home) is None

    # 2. Pending nexus install (still running older build) -> status == "failed"
    pending_item = SimpleNamespace(
        dedupe_key=DEDUPE_KEY_NEXUS,
        version_key="21e103f1",
        metadata={"component": "nexus"},
    )
    old_bin = home / ".local" / "state" / "nexus" / "desktop-031-next-321baf5c" / "runtime" / "bin" / "nexus"
    failed = verify_pending_install_item(
        pending_item,
        release_dir=rel,
        home=home,
        runner=_fake_systemd_runner({
            "nexus-daemon.service": ("active", f"{{ path={old_bin} ; argv[]={old_bin} daemon run ; }}"),
        }),
    )
    assert failed is not None
    assert failed["status"] == "failed"
    assert failed["checker"] == "pending-installs"

    # 3. Once installed (matching systemd ExecStart), verifier confirms "verified"
    verified = verify_pending_install_item(
        pending_item,
        release_dir=rel,
        home=home,
        runner=_fake_systemd_runner({
            "nexus-daemon.service": ("active", f"{{ path={newest_bin} ; argv[]={newest_bin} daemon run ; }}"),
        }),
    )
    assert verified is not None
    assert verified["status"] == "verified"
    assert "21e103f1" in verified["detail"]


def test_no_unix_user_skips_builtin_job_and_refuses_direct_socket(tmp_path, monkeypatch):
    from lens_nexus_plugin import pending_installs as pending

    monkeypatch.delattr(os, "geteuid", raising=False)
    assert pending.ensure_pending_installs_job(None)["seeded"] is False
    with pytest.raises(pending.NeedsYouTransportError, match="unavailable"):
        pending.NeedsYouSocketClient(tmp_path)._send({})
    assert not list(tmp_path.iterdir())
