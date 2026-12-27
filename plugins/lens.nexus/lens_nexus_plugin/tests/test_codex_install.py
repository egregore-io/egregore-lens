"""Codex setup against a synthetic GitHub release and a real local archive."""
import asyncio
import hashlib
import io
import json
import tarfile
from pathlib import Path

import pytest

from lens_nexus_plugin.codex_install import install_codex
from lens_nexus_plugin.local_install import LocalInstaller
from lens_nexus_plugin.bridge_models import NexusHarnessInstallJob


@pytest.fixture
def release(tmp_path, monkeypatch):
    def prepare(arch="x86_64", *, member=None, version="0.180.0", corrupt=False):
        monkeypatch.setattr("platform.machine", lambda: arch)
        name = f"codex-{arch}-unknown-linux-musl"
        target = tmp_path / ".local/bin/codex"
        payload = f'#!/bin/sh\ntest "$1" = --version && echo codex-cli {version}\n'.encode()
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode="w:gz") as archive:
            info = tarfile.TarInfo(member or name)
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))
        body = data.getvalue()
        asset = {
            "name": name + ".tar.gz",
            "digest": "sha256:" + hashlib.sha256(body).hexdigest(),
            "size": len(body),
        }
        metadata = {"tag_name": "rust-v0.180.0", "assets": [asset]}
        runner = LocalInstaller()
        runner.job = NexusHarnessInstallJob(kind="codex", jobId="a", revision=0,
                                            state="downloading", doneBytes=0, totalBytes=None)

        async def get(url, dest, *, progress=False):
            if progress:
                assert url == f"https://github.com/openai/codex/releases/download/rust-v0.180.0/{name}.tar.gz"
                dest.write_bytes(b"?" * len(body) if corrupt else body)
            else:
                assert url == "https://api.github.com/repos/openai/codex/releases/latest"
                dest.write_text(json.dumps(metadata))
            return dest

        runner._get = get
        return runner, target, payload, asset

    return prepare


@pytest.mark.parametrize("arch", ["x86_64", "aarch64"])
def test_verified_release_installs_only_the_named_executable(release, tmp_path, arch):
    runner, target, payload, asset = release(arch)
    asyncio.run(install_codex(runner, tmp_path, target))
    assert target.read_bytes() == payload
    assert target.stat().st_mode & 0o777 == 0o755
    assert runner.job.version == "0.180.0"
    assert runner.job.done_bytes == runner.job.total_bytes == asset["size"]
    assert list(target.parent.iterdir()) == [target]


@pytest.mark.parametrize("failure", ["digest", "missing", "wrong-member", "version"])
def test_unverified_release_never_published(release, tmp_path, failure):
    runner, target, _, asset = release(
        corrupt=failure == "digest",
        member="../other" if failure == "wrong-member" else None,
        version="0.100.0" if failure == "version" else "0.180.0",
    )
    if failure == "missing":
        asset.pop("digest")
    with pytest.raises((ValueError, OSError)):
        asyncio.run(install_codex(runner, tmp_path, target))
    assert not target.exists()
    assert not (tmp_path / "other").exists()
    assert not target.parent.exists() or not list(target.parent.iterdir())


@pytest.mark.parametrize("cancel", [True, False])
def test_no_publish_on_cancel_or_concurrent_install(release, tmp_path, cancel):
    runner, target, _, _ = release()
    command = runner._command

    async def before_publish(*args, **kwargs):
        if args[-1] == "--version":
            assert not target.exists()
            assert Path(args[0]).parent.stat().st_mode & 0o777 == 0o700
            if cancel:
                raise asyncio.CancelledError
            target.write_text("other install")
        return await command(*args, **kwargs)

    runner._command = before_publish
    with pytest.raises(asyncio.CancelledError if cancel else FileExistsError):
        asyncio.run(install_codex(runner, tmp_path, target))
    assert list(target.parent.iterdir()) == ([] if cancel else [target])
    if not cancel:
        assert target.read_text() == "other install"


def test_codex_version_check_tolerates_stderr_warning_line(release, tmp_path):
    runner, target, payload, _ = release()
    command = runner._command

    async def noisy_version(*args, **kwargs):
        out = await command(*args, **kwargs)
        if args[-1] == "--version":
            return "WARNING: CODEX_HOME resolves under /tmp\n" + out
        return out

    runner._command = noisy_version
    asyncio.run(install_codex(runner, tmp_path, target))
    assert target.read_bytes() == payload
