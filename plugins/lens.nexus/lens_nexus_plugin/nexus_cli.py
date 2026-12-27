"""Single source of truth for locating the Nexus CLI binary matching the local daemon."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shutil
import socket
import struct
import subprocess
import sys
from typing import Mapping
import urllib.error
import urllib.request

_SEMVER_RE = re.compile(r"\b(\d+)\.(\d+)\.(\d+)\b")
_EXEC_START_PATH_RE = re.compile(r"\bpath=([^;\s]+)")
_SYSTEMD_TIMEOUT_S = 1.5
_VERSION_TIMEOUT_S = 2.0
_HEALTH_TIMEOUT_S = 0.5
_SO_PEERCRED = getattr(socket, "SO_PEERCRED", 17)


class NexusCliError(ValueError):
    """Raised when no compatible Nexus CLI executable can be resolved for the daemon."""


def _exe_name() -> str:
    return "nexus.exe" if os.name == "nt" else "nexus"


def _is_executable_file(path: Path) -> bool:
    try:
        if not path.is_file():
            return False
        if os.name == "nt":
            return True
        return os.access(path, os.X_OK)
    except OSError:
        return False


def _canonical_executable(candidate: str | Path | None) -> str | None:
    if not candidate:
        return None
    try:
        path = Path(candidate).expanduser()
        if not path.is_absolute():
            path = path.resolve()
        resolved = Path(os.path.realpath(path))
    except OSError:
        return None
    if _is_executable_file(resolved):
        return str(resolved)
    if _is_executable_file(path):
        return str(path)
    return None


def _default_nexus_home(env: Mapping[str, str]) -> Path:
    raw = env.get("NEXUS_HOME")
    if raw and raw.strip():
        return Path(raw.strip()).expanduser().resolve()
    return (Path.home() / ".nexus").resolve()


def _is_default_home(home: Path) -> bool:
    try:
        return home.resolve() == (Path.home() / ".nexus").resolve()
    except OSError:
        return False


def parse_semver(text: str | None) -> tuple[int, int, int] | None:
    if not isinstance(text, str):
        return None
    match = _SEMVER_RE.search(text)
    if not match:
        return None
    return (int(match.group(1)), int(match.group(2)), int(match.group(3)))


def version_fits_daemon(
    cli_version: tuple[int, int, int],
    daemon_version: tuple[int, int, int],
) -> bool:
    """Return True when a CLI version can safely speak the daemon's IPC contract."""
    return (
        cli_version[0] == daemon_version[0]
        and cli_version[1] == daemon_version[1]
        and cli_version[2] >= daemon_version[2]
    )


def read_cli_version(executable: str, *, env: Mapping[str, str] | None = None) -> tuple[int, int, int] | None:
    try:
        result = subprocess.run(
            [executable, "--version"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=_VERSION_TIMEOUT_S,
            env=dict(env) if env is not None else None,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0:
        return None
    return parse_semver(result.stdout) or parse_semver(result.stderr)


def _bundled_executable(env: Mapping[str, str]) -> str | None:
    explicit = _canonical_executable(env.get("NEXUS_BIN"))
    if explicit:
        return explicit
    bundled_dir = env.get("LENS_BUNDLED_NEXUS_DIR")
    if bundled_dir and bundled_dir.strip():
        found = _canonical_executable(Path(bundled_dir.strip()) / "bin" / _exe_name())
        if found:
            return found
    return None


def _daemon_peer_executable(home: Path) -> str | None:
    """Identify the running local daemon's binary via AF_UNIX SO_PEERCRED + /proc/<pid>/exe."""
    if not sys.platform.startswith("linux"):
        return None
    manifest = home / "daemon-ipc-endpoint.json"
    try:
        data = json.loads(manifest.read_bytes()[:8192])
    except (OSError, ValueError):
        return None
    sock_path = data.get("path") if isinstance(data, dict) else None
    if not isinstance(sock_path, str) or not sock_path or sock_path.startswith("\\\\.\\pipe\\"):
        return None
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.settimeout(0.5)
        sock.connect(sock_path)
        raw = sock.getsockopt(socket.SOL_SOCKET, _SO_PEERCRED, struct.calcsize("3i"))
        pid, _uid, _gid = struct.unpack("3i", raw)
    except OSError:
        return None
    finally:
        try:
            sock.close()
        except OSError:
            pass
    if pid <= 0:
        return None
    try:
        exe = os.readlink(f"/proc/{pid}/exe")
    except OSError:
        return None
    if exe.endswith(" (deleted)"):
        return None
    return _canonical_executable(exe)


def _systemd_daemon_executable() -> str | None:
    if not sys.platform.startswith("linux"):
        return None
    systemctl = shutil.which("systemctl")
    if not systemctl:
        return None
    try:
        result = subprocess.run(
            [systemctl, "--user", "show", "-p", "ExecStart", "--value", "nexus-daemon.service"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=_SYSTEMD_TIMEOUT_S,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode != 0 or not result.stdout:
        return None
    match = _EXEC_START_PATH_RE.search(result.stdout)
    if not match:
        return None
    return _canonical_executable(match.group(1))


def _desktop_runtime_executable(env: Mapping[str, str]) -> str | None:
    user_home = Path.home()
    candidates: list[Path] = []
    if os.name == "nt":
        local_app_data = env.get("LOCALAPPDATA")
        if local_app_data:
            candidates.append(Path(local_app_data) / "Nexus" / "current" / "runtime" / "bin" / "nexus.exe")
        candidates.append(user_home / ".local" / "bin" / "nexus.exe")
    else:
        candidates.append(user_home / ".local" / "state" / "nexus" / "current" / "runtime" / "bin" / "nexus")
        candidates.append(user_home / ".local" / "bin" / "nexus")
    for candidate in candidates:
        found = _canonical_executable(candidate)
        if found:
            return found
    return None


def _detect_daemon_version(home: Path) -> tuple[int, int, int] | None:
    """Best-effort local daemon version lookup used to gate the last-resort PATH fallback."""
    version_file = home / "NEXUS-VERSION"
    try:
        if version_file.is_file():
            parsed = parse_semver(version_file.read_text(encoding="utf-8", errors="replace"))
            if parsed:
                return parsed
    except OSError:
        pass
    gateway_file = home / "gateway.json"
    try:
        if gateway_file.is_file():
            gw = json.loads(gateway_file.read_bytes()[:8192])
            url = gw.get("url") if isinstance(gw, dict) else None
            if isinstance(url, str) and (
                url.startswith("http://127.0.0.1:") or url.startswith("http://localhost:")
            ):
                req = urllib.request.Request(url.rstrip("/") + "/api/v1/health", method="GET")
                with urllib.request.urlopen(req, timeout=_HEALTH_TIMEOUT_S) as resp:
                    payload = json.loads(resp.read(4096))
                if isinstance(payload, dict):
                    for key in ("daemonVersion", "nexusVersion", "version"):
                        parsed = parse_semver(payload.get(key))
                        if parsed:
                            return parsed
    except (OSError, ValueError, urllib.error.URLError):
        pass
    return None


def resolve_nexus_executable(
    *,
    nexus_home: Path | str | None = None,
    env: Mapping[str, str] | None = None,
    daemon_version: str | tuple[int, int, int] | None = None,
) -> str:
    """Resolve the absolute path to the Nexus CLI matching the daemon Lens talks to.

    Order:
    1. Explicit ``NEXUS_BIN`` or bundled ``LENS_BUNDLED_NEXUS_DIR/bin/nexus[.exe]``
       (Windows & packaged builds).
    2. The running daemon's own executable for ``nexus_home`` (Linux ``SO_PEERCRED`` +
       ``/proc/<pid>/exe``), or for the default ``~/.nexus`` home the installed desktop
       daemon unit / ``~/.local/state/nexus/current`` / ``~/.local/bin/nexus``.
    3. ``PATH`` only as the last resort, and only when its ``--version`` fits the daemon's
       version if known.
    """
    active_env = os.environ if env is None else env
    home = (
        Path(nexus_home).expanduser().resolve()
        if nexus_home is not None
        else _default_nexus_home(active_env)
    )

    bundled = _bundled_executable(active_env)
    if bundled:
        return bundled

    peer_exe = _daemon_peer_executable(home)
    if peer_exe:
        return peer_exe

    if _is_default_home(home):
        systemd_exe = _systemd_daemon_executable()
        if systemd_exe:
            return systemd_exe
        desktop_exe = _desktop_runtime_executable(active_env)
        if desktop_exe:
            return desktop_exe

    path_hit = shutil.which("nexus", path=active_env.get("PATH"))
    resolved_path = _canonical_executable(path_hit) if path_hit else None
    if not resolved_path:
        raise NexusCliError(
            "Could not find the Nexus CLI for the local daemon. "
            "Check that Nexus is installed or bundled with Lens."
        )

    expected_ver: tuple[int, int, int] | None
    if isinstance(daemon_version, tuple):
        expected_ver = daemon_version
    elif isinstance(daemon_version, str):
        expected_ver = parse_semver(daemon_version)
    else:
        expected_ver = _detect_daemon_version(home)

    if expected_ver is not None:
        cli_ver = read_cli_version(resolved_path, env=active_env)
        if cli_ver is None:
            raise NexusCliError(
                f"The Nexus CLI on PATH ({resolved_path}) did not report a usable version "
                f"for daemon {expected_ver[0]}.{expected_ver[1]}.{expected_ver[2]}."
            )
        if not version_fits_daemon(cli_ver, expected_ver):
            cli_str = f"{cli_ver[0]}.{cli_ver[1]}.{cli_ver[2]}"
            daemon_str = f"{expected_ver[0]}.{expected_ver[1]}.{expected_ver[2]}"
            raise NexusCliError(
                f"The Nexus CLI on PATH is version {cli_str} ({resolved_path}), "
                f"which does not match the running Nexus daemon ({daemon_str}). "
                f"Update Nexus or remove the older copy from PATH."
            )

    return resolved_path
