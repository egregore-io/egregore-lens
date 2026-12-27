"""Local desktop program setup. Only fixed vendor operations run on the hidden PTY."""
from __future__ import annotations

import asyncio
import base64
import errno
import hashlib
import json
import logging
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import uuid
import zipfile
from pathlib import Path

from lens.platform_support import kill_process_tree

from .bridge_models import NexusHarnessInstallJob, NexusHarnessInstallationsResult

logger = logging.getLogger(__name__)
_VERSION = re.compile(r"(?:opencode\s+)?v?(\d+\.\d+\.\d+)")
_PROGRAMS = {
    "agy": "Antigravity",
    "claude": "Claude Code",
    "codex": "Codex",
    "opencode": "OpenCode",
}
_REGISTRY = "https://registry.npmjs.org"
_RETRY_DELAY_SECONDS = 1.5


def _is_windows() -> bool:
    return sys.platform == "win32"


def _windows_arch() -> str:
    machine = platform.machine().lower()
    if machine in ("amd64", "x86_64"):
        return "x64"
    if machine in ("arm64", "aarch64"):
        return "arm64"
    raise ValueError("Unsupported CPU architecture")


def _windows_curl() -> str:
    system_root = os.environ.get("SYSTEMROOT") or os.environ.get("WINDIR") or r"C:\Windows"
    candidate = os.path.join(system_root, "System32", "curl.exe")
    if os.path.isfile(candidate):
        return candidate
    found = shutil.which("curl.exe")
    if found:
        return found
    raise FileNotFoundError("curl.exe")


def _extract_zip_member(archive: Path, member_names: tuple[str, ...], dest: Path) -> None:
    wanted = {name.lower() for name in member_names}
    with zipfile.ZipFile(archive, "r") as zf:
        chosen = None
        for info in zf.infolist():
            if info.is_dir():
                continue
            normalized = info.filename.replace("\\", "/")
            if normalized.startswith("/") or ":" in normalized or ".." in normalized.split("/"):
                continue
            base = normalized.rsplit("/", 1)[-1].lower()
            if normalized.lower() in wanted or base in wanted:
                chosen = info
                break
        if chosen is None:
            raise ValueError("Expected executable missing from archive")
        with zf.open(chosen, "r") as src, dest.open("xb") as dst:
            shutil.copyfileobj(src, dst)


def _extract_tgz_member(archive: Path, member: str, dest: Path) -> None:
    with tarfile.open(archive, "r:gz") as tf:
        try:
            info = tf.getmember(member)
        except KeyError as exc:
            raise ValueError("Expected executable missing from archive") from exc
        if not info.isfile():
            raise ValueError("Expected executable missing from archive")
        src = tf.extractfile(info)
        if src is None:
            raise ValueError("Expected executable missing from archive")
        with src, dest.open("xb") as dst:
            shutil.copyfileobj(src, dst)


def _is_windows_sharing_lock(error: BaseException) -> bool:
    if not isinstance(error, OSError):
        return False
    winerr = getattr(error, "winerror", None)
    return winerr in (5, 32, 33)


async def _publish_binary_atomic(src: Path, destination: Path, *, retry_delay: float = 0.25) -> None:
    """Publish staged binary to destination via hard link, retrying briefly on Windows AV locks."""
    attempts = 6 if _is_windows() else 1
    for attempt in range(attempts):
        try:
            os.link(src, destination)
            return
        except OSError as exc:
            if attempt + 1 < attempts and _is_windows_sharing_lock(exc):
                await asyncio.sleep(retry_delay)
                continue
            raise


def supported() -> bool:
    if not os.environ.get("LENS_BUNDLED_NEXUS_DIR"):
        return False
    if sys.platform == "linux":
        return platform.machine() in ("x86_64", "aarch64")
    if sys.platform == "win32":
        return platform.machine().lower() in ("amd64", "x86_64", "arm64", "aarch64")
    return False


def _target() -> str:
    if _is_windows():
        return f"windows-{_windows_arch()}"
    if platform.machine() == "aarch64":
        return "linux-arm64"
    # Match the maker's Linux x64 / baseline selection.
    flags = next(
        (line.split() for line in Path("/proc/cpuinfo").read_text().splitlines()
         if line.startswith("flags")),
        [],
    )
    if flags and not {"sse4_2", "popcnt"}.issubset(flags):
        raise ValueError("Unsupported CPU")
    return "linux-x64" if "avx2" in flags else "linux-x64-baseline"


def _verify(archive: Path, integrity: str) -> None:
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha512").digest()
    if integrity != "sha512-" + base64.b64encode(digest).decode("ascii"):
        raise ValueError("OpenCode checksum mismatch")


def _verify_sha256(archive: Path, digest: str) -> None:
    with archive.open("rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest()
    if digest != "sha256:" + actual:
        raise ValueError("OpenCode checksum mismatch")


def _version(output: str) -> str:
    plain = re.sub(r"\x1b\[[\d;]*m", "", output)
    found = _VERSION.fullmatch(plain.strip())
    if not found:
        raise ValueError("OpenCode version not confirmed")
    return found[1]


def _retryable(error: Exception) -> bool:
    if isinstance(error, (PermissionError, FileNotFoundError, FileExistsError)):
        return False
    if isinstance(error, OSError) and error.errno == errno.ENOSPC:
        return False
    if isinstance(error, ValueError) and not isinstance(error, json.JSONDecodeError):
        if "unsupported" in str(error).lower():
            return False
    return True


def _reason(error, phase):
    if isinstance(error, FileNotFoundError) and phase != "finding":
        return "Something this computer needs for the installation is missing."
    if isinstance(error, OSError) and error.errno == errno.ENOSPC:
        return "There is not enough free space on this computer."
    if isinstance(error, ValueError) and not isinstance(error, json.JSONDecodeError) and phase == "preparing":
        return "The maker does not offer this program for your computer right now."
    if phase in ("preparing", "downloading"):
        return "Lens could not reach the download. Check your internet connection."
    if phase == "finding":
        return "It was installed, but Lens could not start it."
    if phase == "checking":
        return "The download arrived damaged. Try again."
    return "The installation stopped before it was finished."


class LocalInstaller:
    def __init__(self):
        self.job: NexusHarnessInstallJob | None = None
        self.task: asyncio.Task | None = None
        self.source = None
        self._retry_delay_seconds = _RETRY_DELAY_SECONDS
        self._output_prefix = ""

    def inventory(self, source):
        return NexusHarnessInstallationsResult(
            harnesses=[{"kind": kind, "supported": True} for kind in _PROGRAMS],
            jobs=[self.job] if self.job and source == self.source else [],
        )

    def close(self):
        if self.task and not self.task.done():
            self.task.cancel()

    def update(self, **changes):
        job = self.job
        self.job = job.model_copy(update={**changes, "revision": job.revision + 1})

    def _format_output(self, body: str) -> str:
        prefix = self._output_prefix
        text = f"{prefix}{body}" if prefix and not body.startswith(prefix) else body
        return text[:4096]

    async def action(self, body, source):
        job = self.job
        running = self.task and not self.task.done()
        if body.kind not in _PROGRAMS or body.action == "code":
            raise ValueError("Unsupported installation")
        if body.action == "start":
            if running:
                if source != self.source or job.kind != body.kind:
                    raise ValueError("Installation belongs to another source")
                return job
            self.source = source
            self.job = NexusHarnessInstallJob(
                kind=body.kind, jobId=uuid.uuid4().hex, revision=0, state="downloading",
                phase="preparing", doneBytes=0, totalBytes=None,
            )
        elif not job or job.kind != body.kind or job.job_id != body.job_id or source != self.source:
            raise ValueError("Installation changed")
        elif body.action == "cancel" and running:
            self.close()
            await asyncio.gather(self.task, return_exceptions=True)
            if self.job.job_id == body.job_id:
                self.update(state="cancelled")
            return self.job
        elif body.action == "retry" and job.state == "failed" and not running:
            self.update(state="downloading", phase="preparing", done_bytes=0, total_bytes=None,
                        version=None, percent=None, output=None, reason=None)
        else:
            raise ValueError("Step changed")
        self.task = asyncio.create_task(self._run(), name=f"lens-install-{body.kind}")
        return self.job

    async def _run(self):
        self._output_prefix = ""
        try:
            await asyncio.wait_for(self.install(), timeout=600)
        except Exception as error:
            logger.warning("%s setup failed during %s (%s)", self.job.kind, self.job.phase, type(error).__name__)
            self.update(state="failed", reason=_reason(error, self.job.phase))
        else:
            self.update(state="ready", phase="finding")

    async def _command(self, *argv, download=None, stdout=None, on_output=None, cwd=None):
        if _is_windows():
            return await self._command_windows(
                *argv, download=download, stdout=stdout, on_output=on_output, cwd=cwd,
            )
        # Keep CLI output out of the bridge's JSON stream. No shell arguments,
        # environment overrides or keystrokes are accepted from the renderer.
        master, slave = os.openpty()
        os.set_blocking(master, False)
        env = {
            k: os.environ[k]
            for k in (
                "HOME", "SHELL", "LANG", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
                "http_proxy", "https_proxy", "no_proxy",
            )
            if k in os.environ
        }
        env.update(PATH="/usr/bin:/bin", TERM="xterm")
        try:
            proc = await asyncio.create_subprocess_exec(
                *argv, cwd=cwd or Path.home(), env=env, stdin=asyncio.subprocess.DEVNULL,
                stdout=slave if stdout is None else stdout, stderr=slave, start_new_session=True,
            )
        except BaseException:
            os.close(master)
            raise
        finally:
            os.close(slave)
        tail = b""
        try:
            while True:
                try:
                    chunk = os.read(master, 16384)
                except BlockingIOError:
                    chunk = b""
                except OSError as exc:
                    if exc.errno != errno.EIO:  # Linux PTY EOF
                        raise
                    chunk = b""
                if chunk:
                    tail = (tail + chunk)[-8192:]
                    if on_output:
                        on_output(tail.decode("utf8", "replace"))
                    if download:
                        matches = re.findall(rb"(\d{1,3})(?:\.\d+)?%", tail)
                        percent = min(100, int(matches[-1])) if matches else None
                        size = download.stat().st_size if download.exists() else 0
                        version = f" {self.job.version}" if self.job.version else ""
                        line = (
                            f"{_PROGRAMS[self.job.kind]}{version} · {size:,} bytes"
                            + (f" · {percent}%" if percent is not None else "")
                        )
                        self.update(done_bytes=size, percent=percent, output=self._format_output(line))
                    continue
                if proc.returncode is not None:
                    break
                await asyncio.sleep(.05)
            if proc.returncode:
                if argv[0] == "/usr/bin/curl" and proc.returncode == 23:
                    raise OSError(errno.ENOSPC, "Download write failed")
                raise OSError("Vendor operation failed")
            return tail.decode("utf8", "replace").strip()
        finally:
            os.close(master)
            if proc.returncode is None:
                kill_process_tree(proc)
                await proc.wait()

    async def _command_windows(self, *argv, download=None, stdout=None, on_output=None, cwd=None):
        allowed = {
            "SYSTEMROOT", "WINDIR", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
            "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "COMSPEC", "PATHEXT",
            "PATH", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
        }
        env: dict[str, str] = {}
        seen_upper: set[str] = set()
        for key, value in os.environ.items():
            upper = key.upper()
            if upper in allowed and upper not in seen_upper:
                seen_upper.add(upper)
                env[key] = value
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = await asyncio.create_subprocess_exec(
            *argv,
            cwd=cwd or Path.home(),
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE if stdout is None else stdout,
            stderr=asyncio.subprocess.STDOUT if stdout is None else asyncio.subprocess.PIPE,
            creationflags=creationflags,
        )
        stream = proc.stdout if stdout is None else proc.stderr
        tail = b""
        try:
            while True:
                chunk = b""
                if stream is not None:
                    try:
                        chunk = await asyncio.wait_for(stream.read(16384), timeout=0.1)
                    except asyncio.TimeoutError:
                        chunk = b""
                if chunk:
                    tail = (tail + chunk)[-8192:]
                    if on_output:
                        on_output(tail.decode("utf8", "replace"))
                if download:
                    matches = re.findall(rb"(\d{1,3})(?:\.\d+)?%", tail)
                    percent = min(100, int(matches[-1])) if matches else None
                    size = download.stat().st_size if download.exists() else 0
                    if percent is None and self.job.total_bytes:
                        percent = min(100, int(size * 100 / self.job.total_bytes))
                    version = f" {self.job.version}" if self.job.version else ""
                    line = (
                        f"{_PROGRAMS[self.job.kind]}{version} · {size:,} bytes"
                        + (f" · {percent}%" if percent is not None else "")
                    )
                    self.update(done_bytes=size, percent=percent, output=self._format_output(line))
                if not chunk and proc.returncode is not None:
                    break
                if stream is None or (not chunk and proc.returncode is None):
                    if proc.returncode is not None:
                        break
                    await asyncio.sleep(0.05)
            await proc.wait()
            if proc.returncode:
                if argv and argv[0].lower().endswith("curl.exe") and proc.returncode == 23:
                    raise OSError(errno.ENOSPC, "Download write failed")
                raise OSError("Vendor operation failed")
            return tail.decode("utf8", "replace").strip()
        finally:
            if proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
                await proc.wait()

    def _install_strategies(self, kind: str, destination: Path):
        if _is_windows():
            if kind == "opencode":
                return (
                    lambda tmp: self._download_opencode_github(tmp, destination),
                    lambda tmp: self._download_opencode_npm_windows(tmp, destination),
                )
            if kind == "codex":
                from .codex_install import install_codex, install_codex_npm
                return (
                    lambda tmp: install_codex(self, tmp, destination),
                    lambda tmp: install_codex_npm(self, tmp, destination),
                )
            if kind == "claude":
                from .vendor_install import install_claude_direct
                return (
                    lambda tmp: install_claude_direct(self, tmp, destination),
                    None,
                )
            if kind == "agy":
                from .vendor_install import install_agy_direct
                return (
                    lambda tmp: install_agy_direct(self, tmp, destination),
                    None,
                )
            raise ValueError("Unsupported installation")
        if kind == "opencode":
            return (
                lambda tmp: self._download(tmp),
                lambda tmp: self._download_opencode_github(tmp, destination),
            )
        if kind == "codex":
            from .codex_install import install_codex, install_codex_npm
            return (
                lambda tmp: install_codex(self, tmp, destination),
                lambda tmp: install_codex_npm(self, tmp, destination),
            )
        if kind == "claude":
            from .vendor_install import install_claude_direct, install_vendor
            return (
                lambda tmp: install_claude_direct(self, tmp),
                lambda tmp: install_vendor(self, tmp, "claude"),
            )
        if kind == "agy":
            from .vendor_install import install_agy_direct, install_vendor
            return (
                lambda tmp: install_agy_direct(self, tmp, destination),
                lambda tmp: install_vendor(self, tmp, "agy"),
            )
        raise ValueError("Unsupported installation")

    async def _run_with_fallback(self, kind: str, destination: Path) -> None:
        primary, alternative = self._install_strategies(kind, destination)

        async def attempt(runner):
            with tempfile.TemporaryDirectory(
                prefix=f"lens-{kind}-", ignore_cleanup_errors=_is_windows(),
            ) as tmp:
                await runner(Path(tmp))

        try:
            await attempt(primary)
            return
        except Exception as first_error:
            if not _retryable(first_error):
                raise
            logger.info("%s setup attempt 1 failed (%s); retrying once", kind, type(first_error).__name__)

        if self._retry_delay_seconds > 0:
            await asyncio.sleep(self._retry_delay_seconds)
        self.update(state="downloading", phase="preparing", done_bytes=0, total_bytes=None,
                    version=None, percent=None)
        try:
            await attempt(primary)
            return
        except Exception as retry_error:
            if not _retryable(retry_error) or alternative is None:
                raise
            logger.info("%s setup retry failed (%s); trying verified alternative", kind, type(retry_error).__name__)

        self._output_prefix = "Trying another way\n"
        self.update(state="downloading", phase="downloading", done_bytes=0, total_bytes=None,
                    version=None, percent=None, output="Trying another way")
        await attempt(alternative)

    async def _run_version_check(self, binary: str | Path, *, retry_delay: float = 0.25) -> str:
        attempts = 6 if _is_windows() else 1
        for attempt in range(attempts):
            try:
                return await asyncio.wait_for(self._command(str(binary), "--version"), timeout=15)
            except OSError as exc:
                if attempt + 1 < attempts and _is_windows_sharing_lock(exc):
                    await asyncio.sleep(retry_delay)
                    continue
                raise
        raise OSError("Version check failed")

    async def install(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            raise PermissionError("Only a desktop user may install programs")
        kind = self.job.kind
        folder = ".opencode/bin" if kind == "opencode" else ".local/bin"
        exe_name = f"{kind}.exe" if _is_windows() else kind
        destination = Path.home() / folder / exe_name
        existing = shutil.which(exe_name) or (str(destination) if destination.is_file() else shutil.which(str(destination)))
        if not existing:
            await self._run_with_fallback(kind, destination)
        self.update(state="checking", phase="finding", percent=None)
        result = await self._run_version_check(existing or destination)
        if kind == "opencode":
            found = _version(result)
        else:
            match = re.search(r"\b[vV]?(\d+\.\d+\.\d+)\b", result)
            if not match:
                raise ValueError("Missing program version")
            found = match[1]
        if self.job.version and self.job.version != found:
            raise ValueError("Program version not confirmed")
        self.update(version=found, output=((self.job.output or "") + f"\n{kind} v{found}").lstrip()[:4096])

    async def _get(self, url: str, dest: Path, *, progress=False) -> Path:
        curl_bin = _windows_curl() if _is_windows() else "/usr/bin/curl"
        await self._command(
            curl_bin, "-q", "--proto", "=https", "--connect-timeout", "12",
            "-fL", "-#" if progress else "-sS", "-o", str(dest), url,
            download=dest if progress else None,
        )
        return dest

    async def _download(self, tmp: Path):
        async def get(url, name, *, progress=False):
            return await self._get(url, tmp / name, progress=progress)

        script = await get("https://opencode.ai/install", "install.sh")
        latest = await get("https://opencode.ai/update/api/latest/cli/npm", "latest.json")
        version = json.loads(latest.read_bytes())["version"]
        if not re.fullmatch(r"\d+\.\d+\.\d+", version):
            raise ValueError("Unexpected release")
        package = "cli-" + _target()
        metadata = await get(f"{_REGISTRY}/@opencode%2f{package}/{version}", "package.json")
        integrity = json.loads(metadata.read_bytes())["dist"]["integrity"]
        self.update(phase="downloading", version=version, output=self._format_output(f"OpenCode {version}"))
        archive = await get(
            f"{_REGISTRY}/@opencode/{package}/-/{package}-{version}.tgz",
            "download.tgz", progress=True,
        )
        size = archive.stat().st_size
        self.update(state="checking", phase="checking", percent=100, done_bytes=size, total_bytes=size)
        await asyncio.to_thread(_verify, archive, integrity)
        self.update(phase="installing", percent=None, output=f"{self.job.output}\nSHA-512 OK")
        binary = tmp / "opencode"
        with binary.open("wb") as stream:
            await self._command("/usr/bin/tar", "-xOzf", str(archive), "package/bin/opencode", stdout=stream)
        # Official --binary mode keeps the vendor's install location, PATH
        # integration and upgrades while accepting an already verified payload.
        transcript = await self._command("/bin/bash", str(script), "--binary", str(binary))
        # Keep only known vendor status lines. No links, shell instructions,
        # sign-in output or local file names are part of this disclosure.
        plain = re.sub(r"\x1b\[[0-9;]*m", "", transcript)
        output = [self.job.output]
        for line in plain.splitlines():
            if line.startswith("Installing opencode from:"):
                output.append("Installing opencode")
            elif line.startswith("Successfully added opencode to $PATH"):
                output.append("Successfully added opencode to $PATH")
            elif line == "OpenCode includes free models, to start:":
                output.append("OpenCode includes free models")
        self.update(output="\n".join(output)[:4096])

    async def _download_opencode_npm_windows(self, tmp: Path, destination: Path):
        target = _target()
        package = "cli-" + target
        latest = await self._get("https://opencode.ai/update/api/latest/cli/npm", tmp / "latest.json")
        version = json.loads(latest.read_bytes())["version"]
        if not re.fullmatch(r"\d+\.\d+\.\d+", version):
            raise ValueError("Unexpected OpenCode release")
        metadata = await self._get(f"{_REGISTRY}/@opencode%2f{package}/{version}", tmp / "package.json")
        integrity = json.loads(metadata.read_bytes())["dist"].get("integrity") or ""
        if not integrity.startswith("sha512-"):
            self.update(state="checking", phase="checking")
            raise ValueError("Incomplete OpenCode release information")
        self.update(phase="downloading", version=version, output=self._format_output(f"OpenCode {version}"))
        archive = await self._get(
            f"{_REGISTRY}/@opencode/{package}/-/{package}-{version}.tgz",
            tmp / "download.tgz", progress=True,
        )
        size = archive.stat().st_size
        self.update(state="checking", phase="checking", percent=100, done_bytes=size, total_bytes=size)
        await asyncio.to_thread(_verify, archive, integrity)
        self.update(phase="installing", percent=None, output=f"{self.job.output}\nSHA-512 OK")

        destination.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(
            prefix=".lens-opencode-", dir=destination.parent, ignore_cleanup_errors=True,
        ) as directory:
            binary = Path(directory) / "opencode.exe"
            await asyncio.to_thread(_extract_tgz_member, archive, "package/bin/opencode.exe", binary)
            found = _version(await self._run_version_check(binary))
            if found != version:
                raise ValueError("OpenCode version not confirmed")
            await _publish_binary_atomic(binary, destination)

    async def _download_opencode_github(self, tmp: Path, destination: Path):
        target = _target()
        is_win = _is_windows()
        filename = f"opencode-{target}.zip" if is_win else f"opencode-{target}.tar.gz"
        metadata = await self._get(
            "https://api.github.com/repos/anomalyco/opencode/releases/latest",
            tmp / "release.json",
        )
        release = json.loads(metadata.read_bytes())
        tag = release["tag_name"]
        if not re.fullmatch(r"v\d+\.\d+\.\d+", tag) or release.get("prerelease") or release.get("draft"):
            raise ValueError("Unexpected OpenCode release")
        version = tag.removeprefix("v")
        asset = next((a for a in release["assets"] if a["name"] == filename), None)
        if not asset:
            raise ValueError("OpenCode release unavailable")
        digest = asset.get("digest") or ""
        size = asset["size"]
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest) or type(size) is not int or size <= 0:
            self.update(state="checking", phase="checking")
            raise ValueError("Incomplete OpenCode release information")

        self.update(phase="downloading", version=version, total_bytes=size,
                    output=self._format_output(f"OpenCode {version}"))
        archive = await self._get(
            f"https://github.com/anomalyco/opencode/releases/download/{tag}/{filename}",
            tmp / filename, progress=True,
        )
        received = archive.stat().st_size
        self.update(state="checking", phase="checking", percent=None, done_bytes=received)
        if received != size:
            raise ValueError("Incomplete OpenCode download")
        await asyncio.to_thread(_verify_sha256, archive, digest)
        self.update(phase="installing", output=f"{self.job.output}\nSHA-256 OK")

        destination.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(
            prefix=".lens-opencode-", dir=destination.parent, ignore_cleanup_errors=is_win,
        ) as directory:
            binary = Path(directory) / ("opencode.exe" if is_win else "opencode")
            if is_win:
                await asyncio.to_thread(_extract_zip_member, archive, ("opencode.exe",), binary)
            else:
                with binary.open("xb") as stream:
                    await self._command("/usr/bin/tar", "-xOzf", str(archive), "opencode", stdout=stream)
                binary.chmod(0o755)
            found = _version(await self._run_version_check(binary))
            if found != version:
                raise ValueError("OpenCode version not confirmed")
            await _publish_binary_atomic(binary, destination)
