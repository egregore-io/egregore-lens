"""Tests for verified Linux program installers, automatic retry, and fallbacks."""
from __future__ import annotations

import asyncio
import base64
import errno
import hashlib
import io
import json
import tarfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens_nexus_plugin.bridge_models import NexusHarnessInstallJob
from lens_nexus_plugin.codex_install import install_codex_npm
from lens_nexus_plugin.local_install import LocalInstaller
from lens_nexus_plugin.vendor_install import (
    install_agy_direct,
    install_claude_direct,
    install_vendor,
)


def _tar_gz_bytes(member: str, payload: bytes) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as archive:
        info = tarfile.TarInfo(member)
        info.size = len(payload)
        archive.addfile(info, io.BytesIO(payload))
    return buf.getvalue()


def _runner(kind: str) -> LocalInstaller:
    runner = LocalInstaller()
    runner._retry_delay_seconds = 0
    runner.job = NexusHarnessInstallJob(
        kind=kind, jobId="job1", revision=0, state="downloading",
        phase="preparing", doneBytes=0, totalBytes=None,
    )
    return runner


def test_inventory_advertises_verified_programs_without_hermes():
    runner = LocalInstaller()
    inv = runner.inventory("src")
    assert [row.kind for row in inv.harnesses if row.supported] == [
        "agy", "claude", "codex", "opencode",
    ]
    with pytest.raises(ValueError, match="Unsupported installation"):
        asyncio.run(runner.action(SimpleNamespace(kind="hermes", action="start"), "src"))


def test_codex_npm_fallback_verifies_sha512_and_publishes(monkeypatch, tmp_path):
    monkeypatch.setattr("platform.machine", lambda: "x86_64")
    runner = _runner("codex")
    target = tmp_path / ".local/bin/codex"
    payload = b'#!/bin/sh\ntest "$1" = --version && echo codex-cli 0.180.0\n'
    tarball = _tar_gz_bytes("package/vendor/x86_64-unknown-linux-musl/bin/codex", payload)
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(tarball).digest()).decode("ascii")

    async def get(url, dest, *, progress=False):
        if url.endswith("/latest"):
            dest.write_text(json.dumps({"version": "0.180.0"}))
        elif url.endswith("/0.180.0-linux-x64"):
            dest.write_text(json.dumps({"dist": {"integrity": integrity}}))
        else:
            assert progress
            assert url == "https://registry.npmjs.org/@openai/codex/-/codex-0.180.0-linux-x64.tgz"
            dest.write_bytes(tarball)
        return dest

    runner._get = get
    asyncio.run(install_codex_npm(runner, tmp_path, target))
    assert target.read_bytes() == payload
    assert target.stat().st_mode & 0o777 == 0o755
    assert runner.job.version == "0.180.0"


def test_claude_direct_verifies_sha256_before_running_install(monkeypatch, tmp_path):
    monkeypatch.setattr("platform.machine", lambda: "x86_64")
    monkeypatch.setattr("lens_nexus_plugin.vendor_install._is_musl", lambda: False)
    runner = _runner("claude")
    marker = tmp_path / "installed-marker"
    payload = f'#!/bin/sh\ntest "$1" = install && echo ok > {marker}\n'.encode()
    digest = hashlib.sha256(payload).hexdigest()

    async def get(url, dest, *, progress=False):
        if url.endswith("/latest"):
            dest.write_text("2.1.357\n")
        elif url.endswith("/manifest.json"):
            dest.write_text(json.dumps({
                "platforms": {"linux-x64": {"checksum": digest, "size": len(payload)}},
            }))
        else:
            assert progress
            assert url.endswith("/2.1.357/linux-x64/claude")
            dest.write_bytes(payload)
        return dest

    runner._get = get
    asyncio.run(install_claude_direct(runner, tmp_path))
    assert marker.read_text().strip() == "ok"
    assert runner.job.version == "2.1.357"


def test_claude_direct_refuses_corrupt_checksum_without_executing(monkeypatch, tmp_path):
    monkeypatch.setattr("platform.machine", lambda: "x86_64")
    monkeypatch.setattr("lens_nexus_plugin.vendor_install._is_musl", lambda: False)
    runner = _runner("claude")
    marker = tmp_path / "should-not-run"
    payload = f'#!/bin/sh\necho bad > {marker}\n'.encode()

    async def get(url, dest, *, progress=False):
        if url.endswith("/latest"):
            dest.write_text("2.1.357")
        elif url.endswith("/manifest.json"):
            dest.write_text(json.dumps({
                "platforms": {"linux-x64": {"checksum": "0" * 64, "size": len(payload)}},
            }))
        else:
            dest.write_bytes(payload)
        return dest

    runner._get = get
    with pytest.raises(ValueError, match="checksum"):
        asyncio.run(install_claude_direct(runner, tmp_path))
    assert not marker.exists()


def test_agy_direct_verifies_url_prefix_sha512_and_publishes(monkeypatch, tmp_path):
    monkeypatch.setattr("platform.machine", lambda: "x86_64")
    monkeypatch.setattr("lens_nexus_plugin.vendor_install._is_musl", lambda: False)
    runner = _runner("agy")
    target = tmp_path / ".local/bin/agy"
    payload = b'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Antigravity CLI v1.6.3"; exit 0; fi\nexit 0\n'
    tarball = _tar_gz_bytes("antigravity", payload)
    sha512 = hashlib.sha512(tarball).hexdigest()
    good_url = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.3/linux-x64/cli_linux_x64.tar.gz"

    async def get(url, dest, *, progress=False):
        if url.endswith("/linux_amd64.json"):
            dest.write_text(json.dumps({"version": "1.6.3", "url": good_url, "sha512": sha512}))
        else:
            assert progress and url == good_url
            dest.write_bytes(tarball)
        return dest

    runner._get = get
    asyncio.run(install_agy_direct(runner, tmp_path, target))
    assert target.read_bytes() == payload
    assert target.stat().st_mode & 0o777 == 0o755
    assert runner.job.version == "1.6.3"


def test_agy_direct_rejects_untrusted_download_origin(monkeypatch, tmp_path):
    monkeypatch.setattr("platform.machine", lambda: "x86_64")
    monkeypatch.setattr("lens_nexus_plugin.vendor_install._is_musl", lambda: False)
    runner = _runner("agy")
    target = tmp_path / ".local/bin/agy"

    async def get(url, dest, *, progress=False):
        dest.write_text(json.dumps({
            "version": "1.6.3",
            "url": "https://evil.example/cli.tar.gz",
            "sha512": "a" * 128,
        }))
        return dest

    runner._get = get
    with pytest.raises(ValueError, match="Incomplete Antigravity"):
        asyncio.run(install_agy_direct(runner, tmp_path, target))
    assert not target.exists()


def test_opencode_github_fallback_verifies_sha256_and_publishes(monkeypatch, tmp_path):
    monkeypatch.setattr("lens_nexus_plugin.local_install._target", lambda: "linux-x64")
    runner = _runner("opencode")
    target = tmp_path / ".opencode/bin/opencode"
    payload = b'#!/bin/sh\ntest "$1" = --version && echo 2.6.7\n'
    tarball = _tar_gz_bytes("opencode", payload)
    digest = "sha256:" + hashlib.sha256(tarball).hexdigest()

    async def get(url, dest, *, progress=False):
        if "api.github.com" in url:
            dest.write_text(json.dumps({
                "tag_name": "v2.6.7",
                "assets": [{"name": "opencode-linux-x64.tar.gz", "digest": digest, "size": len(tarball)}],
            }))
        else:
            assert progress
            assert url.endswith("/v2.6.7/opencode-linux-x64.tar.gz")
            dest.write_bytes(tarball)
        return dest

    runner._get = get
    asyncio.run(runner._download_opencode_github(tmp_path, target))
    assert target.read_bytes() == payload
    assert runner.job.version == "2.6.7"


def test_automatic_retry_once_succeeds_without_hitting_alternative(monkeypatch, tmp_path):
    runner = _runner("codex")
    events = []

    async def primary(tmp):
        events.append("primary")
        if len(events) == 1:
            raise OSError("transient network blip")

    async def alternative(tmp):
        events.append("alternative")

    monkeypatch.setattr(runner, "_install_strategies", lambda kind, dest: (primary, alternative))
    asyncio.run(runner._run_with_fallback("codex", tmp_path / "codex"))
    assert events == ["primary", "primary"]
    assert runner.job.state == "downloading"
    assert "Trying another way" not in (runner.job.output or "")


def test_fallback_runs_after_primary_and_retry_fail(monkeypatch, tmp_path):
    runner = _runner("codex")
    events = []

    async def primary(tmp):
        events.append("primary")
        raise OSError("primary down")

    async def alternative(tmp):
        events.append("alternative")
        assert runner.job.output == "Trying another way"
        runner.update(phase="installing", output=runner._format_output("SHA-512 OK"))

    monkeypatch.setattr(runner, "_install_strategies", lambda kind, dest: (primary, alternative))
    asyncio.run(runner._run_with_fallback("codex", tmp_path / "codex"))
    assert events == ["primary", "primary", "alternative"]
    assert "Trying another way" in (runner.job.output or "")


@pytest.mark.parametrize("error", [
    OSError(errno.ENOSPC, "no space"),
    FileNotFoundError("missing tool"),
    FileExistsError("already installed"),
    PermissionError("root refused"),
    ValueError("Unsupported CPU"),
])
def test_non_retryable_errors_stop_immediately(monkeypatch, tmp_path, error):
    runner = _runner("codex")
    events = []

    async def primary(tmp):
        events.append("primary")
        raise error

    async def alternative(tmp):
        events.append("alternative")

    monkeypatch.setattr(runner, "_install_strategies", lambda kind, dest: (primary, alternative))
    with pytest.raises(type(error)):
        asyncio.run(runner._run_with_fallback("codex", tmp_path / "codex"))
    assert events == ["primary"]


def test_vendor_script_fallback_sanitizes_output_and_aborts_on_prompt(monkeypatch, tmp_path):
    runner = _runner("agy")

    async def fake_command(*argv, on_output=None, **kwargs):
        if argv[0] == "/usr/bin/curl":
            Path(argv[argv.index("-o") + 1]).write_text("#!/bin/sh\nexit 0\n")
            return ""
        assert argv[0] == "/bin/bash"
        on_output("Detecting system environment https://secret.invalid/?token=abc\n")
        on_output("Download complete and checksum verified /home/secret/path\n")
        return ""

    monkeypatch.setattr(runner, "_command", fake_command)
    asyncio.run(install_vendor(runner, tmp_path, "agy"))
    assert runner.job.output == "Detecting system environment\nDownload complete and checksum verified"
    assert "secret" not in (runner.job.output or "")

    async def prompting_command(*argv, on_output=None, **kwargs):
        if argv[0] == "/usr/bin/curl":
            Path(argv[argv.index("-o") + 1]).write_text("#!/bin/sh\nexit 0\n")
            return ""
        on_output("Proceed? [y/n]: ")
        return ""

    monkeypatch.setattr(runner, "_command", prompting_command)
    with pytest.raises(OSError, match="Unexpected installer question"):
        asyncio.run(install_vendor(runner, tmp_path, "agy"))


def _zip_bytes(member: str, payload: bytes) -> bytes:
    import zipfile

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(member, payload)
    return buf.getvalue()


def test_supported_enables_windows_x64_and_arm64(monkeypatch):
    from lens_nexus_plugin import local_install

    monkeypatch.setenv("LENS_BUNDLED_NEXUS_DIR", "/bundled/nexus")
    monkeypatch.setattr(local_install.sys, "platform", "win32")
    monkeypatch.setattr(local_install.platform, "machine", lambda: "AMD64")
    assert local_install.supported() is True
    monkeypatch.setattr(local_install.platform, "machine", lambda: "ARM64")
    assert local_install.supported() is True
    monkeypatch.delenv("LENS_BUNDLED_NEXUS_DIR", raising=False)
    assert local_install.supported() is False


def test_windows_opencode_github_zip_verifies_sha256_and_publishes(monkeypatch, tmp_path):
    from lens_nexus_plugin import local_install

    monkeypatch.setattr(local_install.sys, "platform", "win32")
    monkeypatch.setattr(local_install.platform, "machine", lambda: "AMD64")
    runner = _runner("opencode")
    target = tmp_path / ".opencode/bin/opencode.exe"
    payload = b"MZ-opencode-win-x64"
    archive = _zip_bytes("opencode.exe", payload)
    digest = "sha256:" + hashlib.sha256(archive).hexdigest()

    async def get(url, dest, *, progress=False):
        if url.endswith("/releases/latest"):
            dest.write_text(json.dumps({
                "tag_name": "v2.6.7",
                "assets": [{"name": "opencode-windows-x64.zip", "size": len(archive), "digest": digest}],
            }))
        else:
            assert progress
            assert url == "https://github.com/anomalyco/opencode/releases/download/v2.6.7/opencode-windows-x64.zip"
            dest.write_bytes(archive)
        return dest

    async def fake_command(*argv, **kwargs):
        assert argv[1] == "--version"
        return "opencode v2.6.7"

    runner._get = get
    runner._command = fake_command
    asyncio.run(runner._download_opencode_github(tmp_path, target))
    assert target.read_bytes() == payload
    assert runner.job.version == "2.6.7"


def test_windows_opencode_npm_fallback_verifies_sha512_and_publishes(monkeypatch, tmp_path):
    from lens_nexus_plugin import local_install

    monkeypatch.setattr(local_install.sys, "platform", "win32")
    monkeypatch.setattr(local_install.platform, "machine", lambda: "AMD64")
    runner = _runner("opencode")
    target = tmp_path / ".opencode/bin/opencode.exe"
    payload = b"MZ-opencode-npm-win-x64"
    tarball = _tar_gz_bytes("package/bin/opencode.exe", payload)
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(tarball).digest()).decode("ascii")

    async def get(url, dest, *, progress=False):
        if url.endswith("/cli/npm"):
            dest.write_text(json.dumps({"version": "2.6.7"}))
        elif url.endswith("/@opencode%2fcli-windows-x64/2.6.7"):
            dest.write_text(json.dumps({"dist": {"integrity": integrity}}))
        else:
            assert progress
            assert url == "https://registry.npmjs.org/@opencode/cli-windows-x64/-/cli-windows-x64-2.6.7.tgz"
            dest.write_bytes(tarball)
        return dest

    async def fake_command(*argv, **kwargs):
        assert argv[1] == "--version"
        return "2.6.7"

    runner._get = get
    runner._command = fake_command
    asyncio.run(runner._download_opencode_npm_windows(tmp_path, target))
    assert target.read_bytes() == payload
    assert runner.job.version == "2.6.7"


def test_windows_codex_github_zip_verifies_sha256_and_publishes(monkeypatch, tmp_path):
    from lens_nexus_plugin import codex_install

    monkeypatch.setattr(codex_install.sys, "platform", "win32")
    monkeypatch.setattr(codex_install.platform, "machine", lambda: "AMD64")
    runner = _runner("codex")
    target = tmp_path / ".local/bin/codex.exe"
    payload = b"MZ-codex-win-x64"
    archive = _zip_bytes("codex-x86_64-pc-windows-msvc.exe", payload)
    digest = "sha256:" + hashlib.sha256(archive).hexdigest()

    async def get(url, dest, *, progress=False):
        if url.endswith("/releases/latest"):
            dest.write_text(json.dumps({
                "tag_name": "rust-v0.180.0",
                "assets": [{
                    "name": "codex-x86_64-pc-windows-msvc.exe.zip",
                    "size": len(archive),
                    "digest": digest,
                }],
            }))
        else:
            assert progress
            dest.write_bytes(archive)
        return dest

    async def fake_command(*argv, **kwargs):
        assert argv[1] == "--version"
        return "codex-cli 0.180.0"

    runner._get = get
    runner._command = fake_command
    asyncio.run(codex_install.install_codex(runner, tmp_path, target))
    assert target.read_bytes() == payload
    assert runner.job.version == "0.180.0"


def test_windows_claude_and_agy_direct_installers(monkeypatch, tmp_path):
    from lens_nexus_plugin import vendor_install

    monkeypatch.setattr(vendor_install.sys, "platform", "win32")
    monkeypatch.setattr(vendor_install.platform, "machine", lambda: "AMD64")

    # Claude Code win32-x64/claude.exe
    claude_runner = _runner("claude")
    claude_target = tmp_path / ".local/bin/claude.exe"
    claude_bytes = b"MZ-claude-win-x64"
    claude_sha = hashlib.sha256(claude_bytes).hexdigest()

    async def get_claude(url, dest, *, progress=False):
        if url.endswith("/latest"):
            dest.write_text("2.1.400\n")
        elif url.endswith("/manifest.json"):
            dest.write_text(json.dumps({
                "platforms": {"win32-x64": {"checksum": claude_sha, "size": len(claude_bytes)}},
            }))
        else:
            assert url.endswith("/2.1.400/win32-x64/claude.exe")
            dest.write_bytes(claude_bytes)
        return dest

    claude_cmds = []

    async def fake_claude_cmd(*argv, **kwargs):
        claude_cmds.append(argv)
        return "2.1.400 (Claude Code)"

    claude_runner._get = get_claude
    claude_runner._command = fake_claude_cmd
    asyncio.run(install_claude_direct(claude_runner, tmp_path, claude_target))
    assert any(cmd[1:] == ("--version",) for cmd in claude_cmds)
    assert claude_target.read_bytes() == claude_bytes

    # Antigravity windows_amd64 zip
    agy_runner = _runner("agy")
    agy_target = tmp_path / ".local/bin/agy.exe"
    agy_bytes = b"MZ-agy-win-x64"
    agy_zip = _zip_bytes("antigravity.exe", agy_bytes)
    agy_sha512 = hashlib.sha512(agy_zip).hexdigest()

    async def get_agy(url, dest, *, progress=False):
        if url.endswith("/windows_amd64.json"):
            dest.write_text(json.dumps({
                "version": "1.2.3",
                "url": "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.2.3/agy.zip",
                "sha512": agy_sha512,
            }))
        else:
            dest.write_bytes(agy_zip)
        return dest

    async def fake_agy_cmd(*argv, **kwargs):
        if argv[1] == "--version":
            return "antigravity 1.2.3"
        return ""

    agy_runner._get = get_agy
    agy_runner._command = fake_agy_cmd
    asyncio.run(install_agy_direct(agy_runner, tmp_path, agy_target))
    assert agy_target.read_bytes() == agy_bytes
    assert agy_runner.job.version == "1.2.3"


def test_extract_zip_member_rejects_path_traversal_and_drive_letters(tmp_path):
    from lens_nexus_plugin.local_install import _extract_zip_member

    evil = tmp_path / "evil.zip"
    evil.write_bytes(_zip_bytes("../opencode.exe", b"evil"))
    with pytest.raises(ValueError, match="missing from archive"):
        _extract_zip_member(evil, ("opencode.exe",), tmp_path / "out.exe")

    drive_zip = tmp_path / "drive.zip"
    drive_zip.write_bytes(_zip_bytes("C:/opencode.exe", b"evil"))
    with pytest.raises(ValueError, match="missing from archive"):
        _extract_zip_member(drive_zip, ("opencode.exe",), tmp_path / "out2.exe")


def test_windows_defender_lock_retry_and_unicode_space_paths(monkeypatch, tmp_path):
    from lens_nexus_plugin import local_install

    monkeypatch.setattr(local_install.sys, "platform", "win32")
    monkeypatch.setattr(local_install.platform, "machine", lambda: "AMD64")
    runner = _runner("opencode")
    user_dir = tmp_path / "José María" / ".opencode" / "bin"
    target = user_dir / "opencode.exe"
    payload = b"MZ-opencode-unicode"
    archive = _zip_bytes("opencode.exe", payload)
    digest = "sha256:" + hashlib.sha256(archive).hexdigest()

    async def get(url, dest, *, progress=False):
        if url.endswith("/releases/latest"):
            dest.write_text(json.dumps({
                "tag_name": "v2.6.7",
                "assets": [{"name": "opencode-windows-x64.zip", "size": len(archive), "digest": digest}],
            }))
        else:
            dest.write_bytes(archive)
        return dest

    calls = {"count": 0}

    async def flaky_version(*argv, **kwargs):
        calls["count"] += 1
        if calls["count"] == 1:
            err = OSError("Sharing violation")
            err.winerror = 32
            raise err
        return "opencode v2.6.7"

    runner._get = get
    runner._command = flaky_version
    asyncio.run(runner._download_opencode_github(tmp_path, target))
    assert calls["count"] == 2
    assert target.read_bytes() == payload


def test_windows_codex_npm_fallback_uses_bin_codex_exe(monkeypatch, tmp_path):
    from lens_nexus_plugin import codex_install

    monkeypatch.setattr(codex_install.sys, "platform", "win32")
    monkeypatch.setattr(codex_install.platform, "machine", lambda: "AMD64")
    runner = _runner("codex")
    target = tmp_path / ".local/bin/codex.exe"
    payload = b"MZ-codex-npm-win-x64"
    tarball = _tar_gz_bytes("package/vendor/x86_64-pc-windows-msvc/bin/codex.exe", payload)
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(tarball).digest()).decode("ascii")

    async def get(url, dest, *, progress=False):
        if url.endswith("/latest"):
            dest.write_text(json.dumps({"version": "0.180.0"}))
        elif url.endswith("/0.180.0-win32-x64"):
            dest.write_text(json.dumps({"dist": {"integrity": integrity}}))
        else:
            assert progress
            assert url == "https://registry.npmjs.org/@openai/codex/-/codex-0.180.0-win32-x64.tgz"
            dest.write_bytes(tarball)
        return dest

    async def fake_command(*argv, **kwargs):
        assert argv[1] == "--version"
        return "codex-cli 0.180.0"

    runner._get = get
    runner._command = fake_command
    asyncio.run(codex_install.install_codex_npm(runner, tmp_path, target))
    assert target.read_bytes() == payload
    assert runner.job.version == "0.180.0"
