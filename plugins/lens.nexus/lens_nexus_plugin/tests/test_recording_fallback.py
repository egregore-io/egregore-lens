"""The saved-history fallback reads the session's PACT recording read-only,
through the recorder's own read path, and projects it exactly like Gateway history."""
import asyncio
import copy
import hashlib
import json
import os
import shutil
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin import recording_fallback as fallback
from lens_nexus_plugin.bridge_models import NexusSessionTranscriptArgs
from lens_nexus_plugin.gateway_recording import project_history

GATEWAY = "http://127.0.0.1:19998"
BINDING = {"gateway": GATEWAY, "agentId": "a_exact", "sessionId": "s_exact"}

FAKE_RECORDER = r'''#!/usr/bin/env python3
import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
request = sys.stdin.readline()
with open(os.path.join(here, "calls.jsonl"), "a") as log:
    log.write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd(), "env": sorted(os.environ),
                          "request": json.loads(request)}) + "\n")
mode = open(os.path.join(here, "mode")).read().strip() if os.path.exists(os.path.join(here, "mode")) else "ok"
req = json.loads(request)
if mode == "hang":
    import time; time.sleep(60)
if mode == "error":
    print(json.dumps({"version": 1, "request_id": req["request_id"], "ok": False,
                      "error": {"code": "recording_identity_mismatch"}}), flush=True)
    sys.exit(0)
page = json.load(open(os.path.join(here, "page.json")))
print(json.dumps({"version": 1, "request_id": req["request_id"], "ok": True, "result": page}), flush=True)
'''


def raw_page(texts=("first", "second", "third"), *, created=(1_000, 2_000, 3_000)):
    records = []
    for index, (text, at) in enumerate(zip(texts, created), 1):
        records.append({"revision": index, "ordinal": 0, "branch_id": "main", "created_at_ms": at, "record": {
            "schema": "nexus.recording.evidence.v1", "kind": "nexus.recording.evidence.v1",
            "record_id": f"event_{index}", "content_refs": [], "external_refs": [], "index_keys": ["source"],
            "payload": {"version": 1, "binding": BINDING, "ordinal": index, "type": "occurrence",
                "source": {"type": "CUSTOM", "name": "nexus.recording.source", "value": {"daemonBootId": "boot"}},
                "envelope": {"epoch": "boot", "cursor": f"cursor-{index}", "event": {
                    "type": "agent.update", "kind": "user_input", "sessionId": "s_exact",
                    "data": {"text": text, "clientMessageId": f"c{index}"}}}}}})
    return {"version": 1, "binding": BINDING, "recordingId": "nexus_agent_x", "nativeVersion": {
        "fileIdentity": "file-1", "branchId": "main", "revision": len(records)}, "records": records,
        "before": "opaque-before", "after": "opaque-after", "has_before": True, "has_after": False}


@pytest.fixture
def recorder(tmp_path):
    tool = tmp_path / "plugin"
    tool.mkdir()
    binary = tool / "nexus-pact-recorder"
    binary.write_text(FAKE_RECORDER)
    binary.chmod(0o755)
    (tool / "page.json").write_text(json.dumps(raw_page()))
    return binary


@pytest.fixture
def hook_root(tmp_path, monkeypatch):
    root = tmp_path / "recordings" / "hooks"
    root.mkdir(parents=True)
    os.chmod(root.parent, 0o700)
    os.chmod(root, 0o700)
    (root / ".gateway-recording.json").write_text(json.dumps({"version": 1, "gateway": GATEWAY}))
    home = tmp_path / "nexus-home"
    home.mkdir()
    (home / "nexus.toml").write_text(f"[recording]\nroot = {json.dumps(str(root.parent))}\n")
    monkeypatch.setenv("LENS_NEXUS_RECORDING_ROOT", str(tmp_path / "obsolete"))
    monkeypatch.delenv("NEXUS_RECORDING_ROOT", raising=False)
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "nexus-home"))
    return root


def calls(binary: Path) -> list[dict]:
    path = binary.parent / "calls.jsonl"
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


def tree_state(root: Path) -> dict[str, tuple[int, int]]:
    return {str(p): (p.stat().st_size, p.stat().st_mtime_ns) for p in sorted(root.rglob("*"))}


def test_reads_through_the_recorders_read_only_history_path(recorder, hook_root, monkeypatch):
    monkeypatch.setenv("NEXUS_CLIENT_KEY", "agent-secret")
    page = asyncio.run(fallback.read_recorded_history(
        BINDING, cursor="opaque-cursor", direction="before", limit=500, binary=recorder))
    (call,) = calls(recorder)
    # The recorder's own read-only mode: never a writer, fence or hook-runner mode.
    assert call["argv"] == ["hook_service", "--root", str(hook_root), "--read-only"]
    assert call["cwd"] == str(hook_root)
    assert call["request"] == {"version": 1, "request_id": "1", "op": "history", "binding": BINDING,
                               "query": {"cursor": "opaque-cursor", "direction": "before", "limit": 200}}
    # Agent client keys and Lens credentials never reach the recorder.
    assert "NEXUS_CLIENT_KEY" not in call["env"]
    assert not any(name.startswith("LENS_") for name in call["env"])
    assert page["history_source"] == "recording"


def test_rows_ids_cursors_and_times_equal_the_gateway_projection(recorder, hook_root):
    page = asyncio.run(fallback.read_recorded_history(
        BINDING, cursor=None, direction="before", limit=40, binary=recorder))
    gateway = project_history(raw_page(), BINDING)
    assert [row["id"] for row in page["events"]] == [row["id"] for row in gateway["events"]]
    assert [row["when"] for row in page["events"]] == [1_000, 2_000, 3_000]
    assert page["cursors"] == gateway["cursors"] and page["head"] == gateway["head"]
    assert page["events"] == gateway["events"]


def test_recording_file_is_never_modified_or_created(recorder, hook_root):
    lane = hook_root / "nexus_agent_x" / "pact"
    lane.mkdir(parents=True)
    pact = lane / "agent.pact"
    pact.write_bytes(b"PACTBIN2" + b"\0" * 64)
    os.chmod(pact, 0o400)  # a write attempt would fail loudly
    before = tree_state(hook_root)
    asyncio.run(fallback.read_recorded_history(BINDING, cursor=None, direction="before", limit=10, binary=recorder))
    assert tree_state(hook_root) == before


def _installed_recorder() -> str | None:
    import pwd

    explicit = os.environ.get("LENS_TEST_PACT_RECORDER")
    if explicit:
        return explicit
    # The sandbox fakes HOME; the account's own install is still where it is.
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    path = home / ".local/state/nexus/current/runtime/plugins/pact-recorder/bin/nexus-pact-recorder"
    return str(path) if path.exists() else None


REAL_RECORDER = _installed_recorder()


@pytest.mark.skipif(not REAL_RECORDER or not os.access(REAL_RECORDER, os.X_OK), reason="no installed recorder binary")
def test_real_recorder_read_only_mode_creates_nothing(tmp_path, monkeypatch):
    os.chmod(tmp_path, 0o700)
    root = tmp_path / "rec" / "hooks"
    root.mkdir(parents=True)
    os.chmod(root.parent, 0o700)
    os.chmod(root, 0o700)
    (root / ".gateway-recording.json").write_text(json.dumps({"version": 1, "gateway": GATEWAY}))
    os.chmod(root / ".gateway-recording.json", 0o600)
    before = tree_state(root)
    try:
        page = asyncio.run(fallback.read_recorded_history(
            BINDING, cursor=None, direction="before", limit=10, binary=Path(REAL_RECORDER), root=root))
    except fallback.RecordingFallbackUnavailable as error:
        pytest.skip(f"recorder refused this sandbox: {error}")
    assert page["events"] == [] and page["head"] is None and page["history_source"] == "recording"
    # Read-only: no lane, lock, fence or pact file appears for a session read.
    assert tree_state(root) == before


def test_recorder_error_is_an_honest_unavailable(recorder, hook_root):
    (recorder.parent / "mode").write_text("error")
    with pytest.raises(fallback.RecordingFallbackUnavailable, match="recording_identity_mismatch"):
        asyncio.run(fallback.read_recorded_history(BINDING, cursor=None, direction="before", limit=10, binary=recorder))


def test_a_hung_recorder_is_killed_not_awaited(recorder, hook_root, monkeypatch):
    (recorder.parent / "mode").write_text("hang")
    monkeypatch.setattr(fallback, "_READ_TIMEOUT_S", 0.5)
    with pytest.raises(fallback.RecordingFallbackUnavailable, match="did not answer"):
        asyncio.run(fallback.read_recorded_history(BINDING, cursor=None, direction="before", limit=10, binary=recorder))


def test_root_must_be_proved_by_this_gateways_manifest(tmp_path, monkeypatch, hook_root):
    assert fallback.discover_hook_root(GATEWAY) == hook_root
    assert fallback.discover_hook_root("http://127.0.0.1:4100") is None
    link = tmp_path / "linked"
    link.symlink_to(hook_root.parent)
    settings = tmp_path / "nexus-home" / "nexus.toml"
    settings.write_text(f"[recording]\nroot = {json.dumps(str(link))}\n")
    with pytest.raises(fallback.RecordingFallbackUnavailable):
        fallback.discover_hook_root(GATEWAY)
    settings.write_text(f"[recording]\nroot = {json.dumps(str(hook_root.parent))}\n")
    shutil.rmtree(hook_root.parent)
    with pytest.raises(fallback.RecordingFallbackUnavailable):
        fallback.discover_hook_root(GATEWAY)
    assert not hook_root.parent.exists()


def test_no_root_means_no_read(recorder, tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_NEXUS_RECORDING_ROOT", str(tmp_path / "absent"))
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "nexus-home"))
    with pytest.raises(fallback.RecordingFallbackUnavailable, match="no saved recording"):
        asyncio.run(fallback.read_recorded_history(BINDING, cursor=None, direction="before", limit=10, binary=recorder))
    assert calls(recorder) == []


def test_recorder_binary_comes_from_the_verified_plugin_registry(tmp_path, monkeypatch):
    monkeypatch.delenv("LENS_NEXUS_RECORDING_BINARY", raising=False)
    monkeypatch.delenv("NEXUS_RECORDING_BINARY", raising=False)
    home = tmp_path / "nexus-home"
    install = home / "plugins" / "pact-recorder"
    (install / "bin").mkdir(parents=True)
    binary = install / "bin" / "nexus-pact-recorder"
    binary.write_text("#!/bin/sh\n")
    binary.chmod(0o755)
    digest = hashlib.sha256(binary.read_bytes()).hexdigest()
    entry = {"state": "enabled", "installDir": str(install), "manifest": {
        "capabilities": ["recording.pact"], "binary": "bin/nexus-pact-recorder",
        "files": {"bin/nexus-pact-recorder": digest}}}
    (home / "plugins" / "registry.json").write_text(json.dumps({"plugins": {"pact-recorder": entry}}))
    monkeypatch.setenv("NEXUS_HOME", str(home))
    assert fallback.discover_recorder_binary() == binary.resolve()
    tampered = copy.deepcopy(entry)
    tampered["manifest"]["files"]["bin/nexus-pact-recorder"] = "0" * 64
    (home / "plugins" / "registry.json").write_text(json.dumps({"plugins": {"pact-recorder": tampered}}))
    assert fallback.discover_recorder_binary() is None


def test_edited_prompts_are_pruned_like_the_gateway():
    page = raw_page(("old", "new"), created=(1, 2))
    page["records"][0]["record"]["payload"]["envelope"]["event"]["data"]["clientMessageId"] = "c-old"
    page["records"][1]["record"]["payload"]["envelope"]["event"]["data"]["supersedesClientMessageId"] = "c-old"
    pruned = fallback.prune_superseded_user_inputs(page)
    assert [r["record"]["record_id"] for r in pruned["records"]] == ["event_2"]


def backend(monkeypatch, gateway=GATEWAY, viewer="viewer"):
    host = SimpleNamespace(storage=SimpleNamespace(get=lambda *_args: None))
    instance = backend_module.NexusBackend(host)

    async def resolve():
        return gateway, "storage"

    monkeypatch.setattr(instance, "_resolve_gateway", resolve)
    monkeypatch.setattr(instance, "_channel_history_viewer", lambda _gateway: viewer)
    return instance


def args(**extra):
    return NexusSessionTranscriptArgs(name="alpha", agentId="a_exact", sessionId="s_exact",
                                      expectedGatewayUrl=GATEWAY, **extra)


def test_backend_command_returns_a_bounded_replace_page(recorder, hook_root, monkeypatch):
    monkeypatch.setenv("LENS_NEXUS_RECORDING_BINARY", str(recorder))
    result = asyncio.run(backend(monkeypatch).session_transcript_recording(
        args(syncLatest=True, limit=40, direction="after", anchorRowId="r", anchorSeq=3), None))
    assert result["history_source"] == "recording" and result["mode"] == "replace"
    assert [row["when"] for row in result["events"]] == [1_000, 2_000, 3_000]
    # A latest read is a fresh newest window, never an append onto a held anchor.
    assert calls(recorder)[0]["request"]["query"] == {"cursor": None, "direction": "before", "limit": 40}


def test_backend_command_pages_earlier_with_the_same_cursor(recorder, hook_root, monkeypatch):
    monkeypatch.setenv("LENS_NEXUS_RECORDING_BINARY", str(recorder))
    asyncio.run(backend(monkeypatch).session_transcript_recording(
        args(direction="before", anchorRowId="opaque-before", limit=80), None))
    assert calls(recorder)[0]["request"]["query"] == {"cursor": "opaque-before", "direction": "before", "limit": 80}


def test_backend_command_refuses_remote_or_unproved_lanes(recorder, hook_root, monkeypatch):
    from lens.plugin import PluginCommandError

    monkeypatch.setenv("LENS_NEXUS_RECORDING_BINARY", str(recorder))
    with pytest.raises(PluginCommandError, match="remote"):
        asyncio.run(backend(monkeypatch).session_transcript_recording(args(node="peer"), None))
    with pytest.raises(PluginCommandError, match="not on the signed-in Gateway"):
        asyncio.run(backend(monkeypatch, gateway="http://127.0.0.1:4100").session_transcript_recording(args(), None))
    with pytest.raises(PluginCommandError, match="not on the signed-in Gateway"):
        asyncio.run(backend(monkeypatch, viewer=None).session_transcript_recording(args(), None))
    assert calls(recorder) == []


def test_backend_command_failure_is_honest(recorder, hook_root, monkeypatch):
    from lens.plugin import PluginCommandError

    monkeypatch.setenv("LENS_NEXUS_RECORDING_BINARY", str(recorder))
    (recorder.parent / "mode").write_text("error")
    with pytest.raises(PluginCommandError, match="saved recording read failed") as caught:
        asyncio.run(backend(monkeypatch).session_transcript_recording(args(syncLatest=True), None))
    assert caught.value.kind == "unavailable"


def test_command_is_registered_and_phone_readable():
    source = Path(backend_module.__file__).read_text()
    assert "host.command(backend.session_transcript_recording)" in source
    admission = json.loads((Path(backend_module.__file__).parents[3] / "electron" / "mobileAdmission.json").read_text())
    assert "nexus.session_transcript_recording" in admission["extraReads"]


def test_windows_recording_requires_matching_manifest_and_hides_console(hook_root, monkeypatch):
    from unittest.mock import AsyncMock

    env = {**os.environ, "SystemRoot": "Windows", "NEXUS_CLIENT_KEY": "private"}
    monkeypatch.setattr(fallback, "os", SimpleNamespace(name="nt", environ=env))
    assert fallback.discover_hook_root(GATEWAY) == hook_root
    assert fallback.discover_hook_root("http://127.0.0.1:2") is None
    monkeypatch.setattr(fallback.subprocess, "CREATE_NO_WINDOW", 0x08000000, raising=False)
    launch = AsyncMock(side_effect=OSError("probe"))
    monkeypatch.setattr(asyncio, "create_subprocess_exec", launch)
    with pytest.raises(OSError, match="probe"):
        asyncio.run(fallback._request_page(Path("recorder.exe"), hook_root, BINDING, {}))
    assert launch.call_args.kwargs["creationflags"] == 0x08000000
    assert launch.call_args.kwargs["env"]["SystemRoot"] == "Windows"
    assert "NEXUS_CLIENT_KEY" not in launch.call_args.kwargs["env"]
    assert "--read-only" in launch.call_args.args


def test_windows_recording_rejects_redirected_directory(monkeypatch):
    import stat

    monkeypatch.setattr(fallback, "os", SimpleNamespace(name="nt"))
    info = SimpleNamespace(st_mode=stat.S_IFDIR, st_file_attributes=stat.FILE_ATTRIBUTE_REPARSE_POINT)
    assert not fallback._private_dir(SimpleNamespace(lstat=lambda: info))


def test_recording_root_inspect_and_write_preserves_other_nexus_toml_settings():
    import tempfile
    import tomllib
    from lens.recording_root import inspect_recording_root, write_recording_root

    with tempfile.TemporaryDirectory() as raw_base:
        base = Path(raw_base)
        os.chmod(base, 0o700)
        home = base / "nexus-home"
        home.mkdir(mode=0o700)
        os.chmod(home, 0o700)
        custom_a = base / "archive-a"
        custom_a.mkdir(mode=0o700)
        os.chmod(custom_a, 0o700)
        (custom_a / "sample.pact").write_bytes(b"1234567890")
        custom_b = base / "archive-b"
        custom_b.mkdir(mode=0o700)
        os.chmod(custom_b, 0o700)

        toml_path = home / "nexus.toml"
        toml_path.write_text(
            'db_url = "sqlite:///tmp/nexus.db"\n\n'
            "[peer]\n"
            "allow_talk_links = true\n\n"
            "[recording]\n"
            "keep_extra = 42\n",
            encoding="utf-8",
        )

        before = inspect_recording_root(home)
        assert before["configured"] is False
        assert before["path"] == str(home / "recordings")
        assert before["exists"] is False
        assert before["error"] is None

        updated = write_recording_root(home, str(custom_a))
        assert updated["configured"] is True
        assert updated["path"] == str(custom_a)
        assert updated["exists"] is True
        assert updated["bytes"] == 10
        parsed = tomllib.loads(toml_path.read_text(encoding="utf-8"))
        assert parsed["db_url"] == "sqlite:///tmp/nexus.db"
        assert parsed["peer"] == {"allow_talk_links": True}
        assert parsed["recording"] == {"keep_extra": 42, "root": str(custom_a)}

        replaced = write_recording_root(home, str(custom_b))
        assert replaced["path"] == str(custom_b)
        assert tomllib.loads(toml_path.read_text(encoding="utf-8"))["recording"] == {
            "keep_extra": 42,
            "root": str(custom_b),
        }

        # Reject 0755 leaf and group/world-writable non-sticky ancestors (matching Nexus config.ts).
        if os.name != "nt":
            open_leaf = base / "open-0755"
            open_leaf.mkdir()
            os.chmod(open_leaf, 0o755)
            with pytest.raises(ValueError, match="0700"):
                write_recording_root(home, str(open_leaf))

            unsafe_parent = base / "unsafe-parent"
            unsafe_parent.mkdir()
            os.chmod(unsafe_parent, 0o775)
            nested_leaf = unsafe_parent / "private-leaf"
            nested_leaf.mkdir()
            os.chmod(nested_leaf, 0o700)
            with pytest.raises(ValueError, match="ancestor"):
                write_recording_root(home, str(nested_leaf))

        # Reject relative path, .., symlink target, and missing folder without touching disk.
        link = base / "symlink-dir"
        link.symlink_to(custom_a)
        for bad in ("relative/dir", str(custom_a / ".." / "archive-b"), str(link), str(base / "missing")):
            with pytest.raises(ValueError):
                write_recording_root(home, bad)
        assert tomllib.loads(toml_path.read_text(encoding="utf-8"))["recording"]["root"] == str(custom_b)

        # Renaming a configured folder retains configured=True, the configured path, exists=False, and error.
        renamed = base / "archive-b-moved"
        custom_b.rename(renamed)
        missing_state = inspect_recording_root(home)
        assert missing_state["configured"] is True
        assert missing_state["path"] == str(custom_b)
        assert missing_state["defaultPath"] == str(home / "recordings")
        assert missing_state["exists"] is False
        assert missing_state["bytes"] is None
        assert missing_state["error"] is not None

        # Reset removes only `root` and keeps `keep_extra` and other sections intact.
        reset = write_recording_root(home, None)
        assert reset["configured"] is False
        assert reset["path"] == str(home / "recordings")
        assert tomllib.loads(toml_path.read_text(encoding="utf-8"))["recording"] == {"keep_extra": 42}

        # Refuse malformed nexus.toml rather than overwriting it.
        toml_path.write_text("[recording\nbroken = true\n", encoding="utf-8")
        with pytest.raises(ValueError, match="could not be parsed"):
            write_recording_root(home, str(custom_a))
        assert toml_path.read_text(encoding="utf-8") == "[recording\nbroken = true\n"


def test_recording_root_unmapped_userns_accepts_fixed_system_ancestors_only(monkeypatch):
    if os.name == "nt":
        pytest.skip("POSIX user namespace ownership semantics")
    import stat
    from lens import recording_root

    uid = os.getuid()
    overflow = 65534
    leaf = Path("/tmp/user-sandbox/recordings")
    user_parent = Path("/tmp/user-sandbox")
    other_parent = Path("/tmp/other-user")
    other_leaf = other_parent / "recordings"
    workspace_mount = Path("/workspace")
    workspace_leaf = workspace_mount / "recordings"

    def fake_lstat(self: Path):
        if self == Path("/"):
            return SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=overflow)
        if self == Path("/tmp"):
            return SimpleNamespace(st_mode=stat.S_IFDIR | 0o1777, st_uid=overflow)
        if self == user_parent:
            return SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=uid)
        if self in (other_parent, workspace_mount):
            return SimpleNamespace(st_mode=stat.S_IFDIR | 0o755, st_uid=overflow)
        if self in (leaf, other_leaf, workspace_leaf):
            return SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=uid)
        raise FileNotFoundError(self)

    monkeypatch.setattr(Path, "lstat", fake_lstat)

    # Exercise real _unmapped_root_uid() with mocked /proc data.
    proc_files: dict[str, str | Exception] = {}
    orig_read_text = Path.read_text

    def fake_read_text(self: Path, *args, **kwargs):
        key = str(self)
        if key in proc_files:
            val = proc_files[key]
            if isinstance(val, Exception):
                raise val
            return val
        return orig_read_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", fake_read_text)
    monkeypatch.setattr(recording_root.sys, "platform", "linux")

    # 1. Mapped root -> None (normal host/container rejects overflowuid on /tmp).
    proc_files["/proc/self/uid_map"] = "         0          0 4294967295\n"
    proc_files["/proc/sys/kernel/overflowuid"] = "65534\n"
    assert recording_root._unmapped_root_uid() is None
    with pytest.raises(ValueError, match="another user"):
        recording_root._validate_checked_dir(leaf, private_leaf=True)

    # 2. Missing uid_map -> None.
    proc_files["/proc/self/uid_map"] = FileNotFoundError("/proc/self/uid_map")
    assert recording_root._unmapped_root_uid() is None

    # 3. Malformed uid_map / empty uid_map / malformed overflowuid -> None.
    for bad_map, bad_overflow in (
        ("not-a-valid-map\n", "65534\n"),
        ("1000 1000\n", "65534\n"),
        ("\n   \n", "65534\n"),
        ("1000 1000 1\n", "not-an-int\n"),
        ("1000 1000 1\n", "0\n"),
    ):
        proc_files["/proc/self/uid_map"] = bad_map
        proc_files["/proc/sys/kernel/overflowuid"] = bad_overflow
        assert recording_root._unmapped_root_uid() is None

    # 4. Unmapped root (single-UID userns): / and /tmp pass; /workspace/recordings, /tmp/other-user, and overflow leaf stay rejected.
    proc_files["/proc/self/uid_map"] = f"  {uid}  {uid}  1\n"
    proc_files["/proc/sys/kernel/overflowuid"] = f"{overflow}\n"
    assert recording_root._unmapped_root_uid() == overflow
    recording_root._validate_checked_dir(leaf, private_leaf=True)
    for bad_target in (workspace_leaf, other_leaf, other_parent):
        with pytest.raises(ValueError, match="another user"):
            recording_root._validate_checked_dir(bad_target, private_leaf=True)
