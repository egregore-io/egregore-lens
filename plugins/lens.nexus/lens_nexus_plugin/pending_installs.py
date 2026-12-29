"""Read-only pending-install detector and Needs-you sync job.

Compares staged installers and merged builds against what is installed on this
machine:
  1. Nexus release installers in ``internal-docs/tooling/release``
  2. ``pact-memory-mcp`` release installers in ``internal-docs/tooling/release``
  3. ``egregore-lens`` ``main`` vs the running Lens build

Raises one Needs-you ``action`` item (with exact command) per pending install
and resolves it idempotently once installed, using the Needs-you Unix
socket contract (``<LENS_DATA_HOME>/comment-reply/reply.sock``, protocol revision 1).

Pure Python stdlib so the deployed script runs standalone under ``python3 -I``
inside the Jobs SDK scheduler. Strictly read-only: never executes any
installer script and never opens ``ui-cache.sqlite3`` directly.
"""
from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import socket
import stat
import struct
import subprocess
import tempfile
from typing import Any, Callable, Mapping, Protocol

PROTOCOL_VERSION = 1
WHO = "job:pending-installs"

DEDUPE_KEY_NEXUS = "pending_install:nexus"
DEDUPE_KEY_PACT_MEMORY = "pending_install:pact-memory-mcp"
DEDUPE_KEY_LENS = "pending_install:lens"

PENDING_INSTALLS_JOB_NAME = "Check pending installs"
PENDING_INSTALLS_JOB_SCHEDULE = "Every 30 minutes"
BUILTIN_SEED_FILENAME = ".builtin-jobs.json"
DEPLOYED_SCRIPT_NAME = "pending-installs.py"

MAX_INSTALLER_HEADER_BYTES = 16 * 1024
MAX_UNIT_FILE_BYTES = 16 * 1024
MAX_SOCKET_RESPONSE_BYTES = 512 * 1024
SUBPROCESS_TIMEOUT_SECS = 5.0
MAX_REASON_CHARS = 300
MAX_DETAIL_CHARS = 2000

_NEXUS_INSTALLER_RE = re.compile(r"^install-desktop-(\d+)-next-([0-9a-f]{7,40})\.sh$")
_MEMORY_INSTALLER_RE = re.compile(r"^install-pact-memory-mcp-([0-9a-f]{7,40})\.sh$")
_PIN_RE = re.compile(r"^[ \t]*pin=([0-9a-f]{7,40})\b", re.MULTILINE)
_STATE_RE = re.compile(r"""^[ \t]*state=["']?([^"'\n#]+)["']?""", re.MULTILINE)
_NEXUS_PATH_SHA_RE = re.compile(r"desktop-(\d+)-next-([0-9a-f]{7,40})")
_MEMORY_PATH_SHA_RE = re.compile(r"pact-memory-mcp-([0-9a-f]{7,40})")
_MEMORY_MARKER_SHA_RE = re.compile(r"^#\s*nexus-owner:.*\bpact-memory-mcp\s+([0-9a-f]{7,40})\b", re.MULTILINE)
_EXEC_ARGV_RE = re.compile(r"argv\[\]=([^;]+)")
_EXEC_PATH_RE = re.compile(r"path=([^;\s}]+)")
_FULL_SHA_RE = re.compile(r"^[0-9a-f]{7,40}$")

CommandRunner = Callable[..., subprocess.CompletedProcess[str]]


@dataclass(frozen=True)
class InstallCheckResult:
    component: str
    dedupe_key: str
    status: str  # "pending" | "up_to_date" | "unavailable"
    installed_version: str | None
    pending_version: str | None
    version_key: str | None
    reason: str
    detail: str
    command: str | None
    cwd: str | None
    metadata: dict[str, Any]


class NeedsYouClient(Protocol):
    def request_attention(
        self,
        *,
        type: str,
        reason: str,
        detail: str = "",
        link: str = "",
        project_id: str | None = None,
        dedupe_key: str | None = None,
        version_key: str | None = None,
        action_kind: str = "command",
        command: str | None = None,
        cwd: str | None = None,
        metadata: dict[str, Any] | None = None,
        who: str = WHO,
    ) -> dict[str, Any]: ...

    def resolve_attention(
        self,
        *,
        dedupe_key: str,
        resolution_reason: str = "",
        dismiss: bool = False,
        who: str = WHO,
    ) -> dict[str, Any]: ...


class NeedsYouTransportError(RuntimeError):
    """Raised when the Lens Needs-you Unix socket cannot be reached or refuses a frame."""


def _recv_exact(sock: socket.socket, count: int) -> bytes:
    chunks: list[bytes] = []
    remaining = count
    while remaining > 0:
        data = sock.recv(remaining)
        if not data:
            raise NeedsYouTransportError("Unexpected EOF from Lens local endpoint")
        chunks.append(data)
        remaining -= len(data)
    return b"".join(chunks)


def resolve_lens_data_home(
    *,
    home: Path | None = None,
    env: Mapping[str, str] | None = None,
) -> Path:
    """Resolve active Lens data home matching ``lens-cmd``."""
    env_map = os.environ if env is None else env
    user_home = Path.home() if home is None else Path(home)
    for key in ("LENS_DATA_HOME", "EGREGORE_LENS_DATA_HOME"):
        override = (env_map.get(key) or "").strip()
        if override:
            return Path(os.path.abspath(Path(override).expanduser()))
    dev_home = user_home / ".local" / "state" / "lens-projects-dev"
    if (dev_home / "comment-reply" / "reply.sock").exists() or (dev_home / "cache" / "ui-cache.sqlite3").is_file():
        return dev_home
    xdg = (env_map.get("XDG_DATA_HOME") or "").strip()
    if xdg and Path(xdg).is_absolute():
        return Path(xdg) / "egregore-lens"
    return user_home / ".local" / "share" / "egregore-lens"


class NeedsYouSocketClient:
    """Pure-stdlib 0600 Unix-socket client for the Needs-you backend."""

    def __init__(self, data_home: Path | None = None, *, timeout: float = 10.0) -> None:
        resolved_home = resolve_lens_data_home() if data_home is None else Path(os.path.abspath(Path(data_home).expanduser()))
        self.data_home = resolved_home
        self.sock_path = resolved_home / "comment-reply" / "reply.sock"
        self.timeout = timeout

    def _send(self, payload: dict[str, Any]) -> dict[str, Any]:
        if not hasattr(os, "geteuid") or not hasattr(socket, "AF_UNIX"):
            raise NeedsYouTransportError("Local install reminders are unavailable on this platform.")
        try:
            st = os.lstat(self.sock_path)
        except FileNotFoundError as exc:
            raise NeedsYouTransportError(
                f"Lens is not running for {self.data_home} (missing {self.sock_path})"
            ) from exc
        if not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.geteuid() or (stat.S_IMODE(st.st_mode) & 0o077):
            raise NeedsYouTransportError("Lens local endpoint has unsafe ownership or permissions")
        wire = {"v": PROTOCOL_VERSION, **{k: v for k, v in payload.items() if v is not None}}
        encoded = json.dumps(wire, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        frame = struct.pack(">I", len(encoded)) + encoded
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                sock.settimeout(self.timeout)
                sock.connect(str(self.sock_path))
                sock.sendall(frame)
                header = _recv_exact(sock, 4)
                (length,) = struct.unpack(">I", header)
                if length == 0 or length > MAX_SOCKET_RESPONSE_BYTES:
                    raise NeedsYouTransportError("Invalid response length from Lens local endpoint")
                raw = _recv_exact(sock, length)
        except NeedsYouTransportError:
            raise
        except (FileNotFoundError, ConnectionRefusedError) as exc:
            raise NeedsYouTransportError(f"Lens is not running for {self.data_home}") from exc
        except OSError as exc:
            raise NeedsYouTransportError(f"Could not reach Lens local endpoint: {exc}") from exc
        try:
            response = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise NeedsYouTransportError("Invalid JSON response from Lens local endpoint") from exc
        if not isinstance(response, dict) or not response.get("ok"):
            message = response.get("message") if isinstance(response, dict) else None
            code = response.get("code") if isinstance(response, dict) else None
            raise NeedsYouTransportError(str(message or code or "Lens refused the Needs-you request"))
        return response

    def request_attention(
        self,
        *,
        type: str,
        reason: str,
        detail: str = "",
        link: str = "",
        project_id: str | None = None,
        dedupe_key: str | None = None,
        version_key: str | None = None,
        action_kind: str = "command",
        command: str | None = None,
        cwd: str | None = None,
        metadata: dict[str, Any] | None = None,
        who: str = WHO,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "kind": "needs_you_request",
            "type": type,
            "reason": _clamp_single_line(reason, MAX_REASON_CHARS),
            "detail": detail[:MAX_DETAIL_CHARS] if detail else None,
            "link": link or None,
            "projectId": project_id,
            "dedupeKey": dedupe_key,
            "versionKey": version_key,
            "actionKind": action_kind,
            "command": command,
            "cwd": cwd,
            "metadata": metadata,
            "who": who,
        }
        return self._send(payload)

    def resolve_attention(
        self,
        *,
        dedupe_key: str,
        resolution_reason: str = "",
        dismiss: bool = False,
        who: str = WHO,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "kind": "needs_you_resolve",
            "dedupeKey": dedupe_key,
            "resolutionReason": resolution_reason or None,
            "dismiss": dismiss if dismiss else None,
            "who": who,
        }
        return self._send(payload)


def _clamp_single_line(text: str, limit: int) -> str:
    collapsed = " ".join(text.split())
    if len(collapsed) <= limit:
        return collapsed
    return collapsed[: max(1, limit - 1)].rstrip() + "…"


def _read_regular_text(path: Path, max_bytes: int) -> str | None:
    """Read at most ``max_bytes`` from a regular non-symlink file."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None
        chunks: list[bytes] = []
        remaining = max_bytes
        while remaining > 0:
            chunk = os.read(fd, min(remaining, 8192))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks).decode("utf-8", errors="replace")
    except OSError:
        return None
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def _is_executable_regular_file(path: Path) -> bool:
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISREG(st.st_mode) and bool(st.st_mode & 0o111)


def _run_readonly(
    argv: list[str],
    *,
    runner: CommandRunner | None = None,
    timeout: float = SUBPROCESS_TIMEOUT_SECS,
) -> subprocess.CompletedProcess[str] | None:
    exec_fn = runner or subprocess.run
    try:
        return exec_fn(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None


def _parse_execstart_argv(raw: str) -> list[str]:
    text = raw.strip()
    if not text:
        return []
    m_argv = _EXEC_ARGV_RE.search(text)
    if m_argv:
        try:
            return shlex.split(m_argv.group(1).strip())
        except ValueError:
            return m_argv.group(1).strip().split()
    m_path = _EXEC_PATH_RE.search(text)
    if m_path:
        return [m_path.group(1).strip()]
    try:
        return shlex.split(text)
    except ValueError:
        return text.split()


def _systemd_show_unit(
    unit: str,
    *,
    runner: CommandRunner | None = None,
) -> tuple[str | None, list[str]]:
    """Read ActiveState and ExecStart argv for a systemd user unit (read-only)."""
    proc = _run_readonly(
        ["systemctl", "--user", "show", "-P", "ActiveState", "-P", "ExecStart", unit],
        runner=runner,
    )
    if proc is None or proc.returncode != 0:
        return None, []
    lines = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    if not lines:
        return None, []
    active_state: str | None = None
    exec_argv: list[str] = []
    for line in lines:
        if "argv[]=" in line or line.startswith("{"):
            exec_argv = _parse_execstart_argv(line)
        elif active_state is None:
            active_state = line
    return active_state, exec_argv


def _resolve_state_expr(raw: str, *, home: Path) -> Path | None:
    val = raw.strip()
    if not val:
        return None
    if val.startswith("$HOME/"):
        rel = val[len("$HOME/"):]
        candidate = home / rel
    elif val.startswith("${HOME}/"):
        rel = val[len("${HOME}/"):]
        candidate = home / rel
    elif val.startswith("~/"):
        candidate = home / val[2:]
    else:
        candidate = Path(val)
    if ".." in candidate.parts:
        return None
    return candidate


def _parse_installer_header(path: Path, *, home: Path) -> dict[str, Any] | None:
    text = _read_regular_text(path, MAX_INSTALLER_HEADER_BYTES)
    if text is None:
        return None
    pin_match = _PIN_RE.search(text)
    state_match = _STATE_RE.search(text)
    state_dir = _resolve_state_expr(state_match.group(1), home=home) if state_match else None
    headline = ""
    bullets: list[str] = []
    for line in text.splitlines()[:40]:
        stripped = line.strip()
        if not stripped.startswith("#"):
            if stripped and not stripped.startswith("set "):
                break
            continue
        body = stripped.lstrip("#").strip()
        if not body or body.startswith("!") or body.startswith("nexus-owner:") or body.startswith("Run only from"):
            continue
        if body.startswith("- "):
            if len(bullets) < 5:
                bullets.append(body)
        elif not headline:
            headline = body
    return {
        "pin": pin_match.group(1).lower() if pin_match else None,
        "state_dir": state_dir,
        "headline": headline,
        "bullets": bullets,
    }


def _sha_matches(installed: str | None, target_pin: str) -> bool:
    if not installed or not target_pin:
        return False
    a = installed.strip().lower()
    b = target_pin.strip().lower()
    return bool(a and b and (b.startswith(a) or a.startswith(b)))


def _infer_workspace_root(env: Mapping[str, str] | None = None) -> Path | None:
    env_map = os.environ if env is None else env
    explicit = (env_map.get("EGREGORE_WORKSPACE_ROOT") or "").strip()
    if explicit:
        p = Path(explicit).expanduser()
        if p.is_dir():
            return p
    here = Path(__file__).resolve()
    # In-repo path: <workspace>/egregore-lens/plugins/lens.nexus/lens_nexus_plugin/pending_installs.py
    for parent in here.parents:
        if (parent / "egregore-lens").is_dir() and (
            (parent / "egregore-nexus").is_dir() or (parent / "internal-docs").is_dir()
        ):
            return parent
    default_ws = Path.home() / "Projects" / "egregore-project"
    if default_ws.is_dir():
        return default_ws
    return None


def resolve_release_dir(
    *,
    workspace_root: Path | None = None,
    env: Mapping[str, str] | None = None,
) -> Path | None:
    env_map = os.environ if env is None else env
    for key in ("LENS_PENDING_INSTALLS_RELEASE_DIR", "NEXUS_RELEASE_DIR"):
        override = (env_map.get(key) or "").strip()
        if override:
            p = Path(override).expanduser()
            return p if p.is_dir() else None
    ws = workspace_root or _infer_workspace_root(env_map)
    if ws is None:
        return None
    for candidate in (
        ws / "egregore-nexus" / ".git" / "internal-docs" / "tooling" / "release",
        ws / "internal-docs" / "tooling" / "release",
    ):
        if candidate.is_dir():
            return candidate
    return None


def _format_series_label(series_raw: str) -> str:
    if len(series_raw) == 3 and series_raw.isdigit():
        return f"{series_raw[0]}.{series_raw[1]}.{series_raw[2]}-next"
    return f"{series_raw}-next"


def check_nexus_install(
    *,
    release_dir: Path | None = None,
    home: Path | None = None,
    runner: CommandRunner | None = None,
    env: Mapping[str, str] | None = None,
) -> InstallCheckResult:
    """Compare the newest staged Nexus release installer against the installed Nexus runtime."""
    user_home = Path.home() if home is None else Path(home)
    rel_dir = release_dir if release_dir is not None else resolve_release_dir(env=env)
    if rel_dir is None or not rel_dir.is_dir():
        return InstallCheckResult(
            component="nexus",
            dedupe_key=DEDUPE_KEY_NEXUS,
            status="unavailable",
            installed_version=None,
            pending_version=None,
            version_key=None,
            reason="Nexus release directory unavailable",
            detail="",
            command=None,
            cwd=None,
            metadata={"component": "nexus", "reason": "release_dir_missing"},
        )

    staged_candidates: list[tuple[int, int, str, Path, str, Path, dict[str, Any]]] = []
    try:
        entries = list(rel_dir.iterdir())
    except OSError:
        entries = []
    for entry in entries:
        m = _NEXUS_INSTALLER_RE.match(entry.name)
        if not m:
            continue
        try:
            st = os.lstat(entry)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        series_str, file_sha = m.group(1), m.group(2).lower()
        header = _parse_installer_header(entry, home=user_home)
        if not header:
            continue
        state_dir = header.get("state_dir")
        if not isinstance(state_dir, Path):
            state_dir = user_home / ".local" / "state" / "nexus" / f"desktop-{series_str}-next-{file_sha}"
        staged_bin = state_dir / "runtime" / "bin" / "nexus"
        if not _is_executable_regular_file(staged_bin):
            continue
        pin = header.get("pin") or file_sha
        try:
            bin_mtime_ns = os.lstat(staged_bin).st_mtime_ns
        except OSError:
            bin_mtime_ns = st.st_mtime_ns
        effective_mtime = max(st.st_mtime_ns, bin_mtime_ns)
        staged_candidates.append(
            (int(series_str), effective_mtime, entry.name, entry, pin, staged_bin, {**header, "series": series_str})
        )

    if not staged_candidates:
        return InstallCheckResult(
            component="nexus",
            dedupe_key=DEDUPE_KEY_NEXUS,
            status="unavailable",
            installed_version=None,
            pending_version=None,
            version_key=None,
            reason="No staged Nexus installer found",
            detail="",
            command=None,
            cwd=None,
            metadata={"component": "nexus", "reason": "no_staged_installer"},
        )

    staged_candidates.sort(key=lambda item: (item[0], item[1], item[2]))
    _, _, _, installer_path, target_pin, staged_bin, meta = staged_candidates[-1]
    target_short = target_pin[:8]
    series_label = _format_series_label(str(meta.get("series", "")))

    # Determine installed Nexus binary & SHA (systemd first, then ~/.local/bin/nexus symlink).
    installed_bin: Path | None = None
    installed_sha: str | None = None
    active_state, exec_argv = _systemd_show_unit("nexus-daemon.service", runner=runner)
    if exec_argv:
        installed_bin = Path(exec_argv[0])
        m_sha = _NEXUS_PATH_SHA_RE.search(exec_argv[0])
        if m_sha:
            installed_sha = m_sha.group(2).lower()
    if installed_sha is None:
        cli_link = user_home / ".local" / "bin" / "nexus"
        if cli_link.exists() or cli_link.is_symlink():
            resolved = Path(os.path.realpath(cli_link))
            installed_bin = installed_bin or resolved
            m_sha = _NEXUS_PATH_SHA_RE.search(str(resolved))
            if m_sha:
                installed_sha = m_sha.group(2).lower()

    same_bin = False
    if installed_bin is not None:
        try:
            same_bin = os.path.realpath(installed_bin) == os.path.realpath(staged_bin)
        except OSError:
            same_bin = False

    if same_bin or _sha_matches(installed_sha, target_pin):
        return InstallCheckResult(
            component="nexus",
            dedupe_key=DEDUPE_KEY_NEXUS,
            status="up_to_date",
            installed_version=installed_sha or target_short,
            pending_version=target_short,
            version_key=target_short,
            reason=f"Nexus {target_short} is installed",
            detail="",
            command=None,
            cwd=None,
            metadata={
                "component": "nexus",
                "installed": installed_sha or target_short,
                "pending": target_short,
                "pin": target_pin,
                "activeState": active_state,
            },
        )

    command = f"{shlex.quote(str(installer_path))} --install"
    detail_lines: list[str] = [
        f"Installed: {installed_sha or 'unknown'} -> Staged: {target_short} ({series_label})"
    ]
    if meta.get("headline"):
        detail_lines.append(str(meta["headline"]))
    for bullet in meta.get("bullets") or []:
        detail_lines.append(str(bullet))
    reason = _clamp_single_line(
        f"Install Nexus {series_label} ({target_short})"
        + (f" over {installed_sha}" if installed_sha else ""),
        MAX_REASON_CHARS,
    )
    return InstallCheckResult(
        component="nexus",
        dedupe_key=DEDUPE_KEY_NEXUS,
        status="pending",
        installed_version=installed_sha,
        pending_version=target_short,
        version_key=target_short,
        reason=reason,
        detail="\n".join(detail_lines)[:MAX_DETAIL_CHARS],
        command=command,
        cwd=str(rel_dir),
        metadata={
            "component": "nexus",
            "installed": installed_sha,
            "pending": target_short,
            "pin": target_pin,
            "series": series_label,
            "installer": str(installer_path),
            "activeState": active_state,
        },
    )


def check_pact_memory_mcp_install(
    *,
    release_dir: Path | None = None,
    home: Path | None = None,
    runner: CommandRunner | None = None,
    env: Mapping[str, str] | None = None,
) -> InstallCheckResult:
    """Compare the newest staged pact-memory-mcp installer against the installed unit."""
    user_home = Path.home() if home is None else Path(home)
    rel_dir = release_dir if release_dir is not None else resolve_release_dir(env=env)
    if rel_dir is None or not rel_dir.is_dir():
        return InstallCheckResult(
            component="pact-memory-mcp",
            dedupe_key=DEDUPE_KEY_PACT_MEMORY,
            status="unavailable",
            installed_version=None,
            pending_version=None,
            version_key=None,
            reason="pact-memory-mcp release directory unavailable",
            detail="",
            command=None,
            cwd=None,
            metadata={"component": "pact-memory-mcp", "reason": "release_dir_missing"},
        )

    staged_candidates: list[tuple[int, str, Path, str, Path, dict[str, Any]]] = []
    try:
        entries = list(rel_dir.iterdir())
    except OSError:
        entries = []
    for entry in entries:
        m = _MEMORY_INSTALLER_RE.match(entry.name)
        if not m:
            continue
        try:
            st = os.lstat(entry)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        file_sha = m.group(1).lower()
        header = _parse_installer_header(entry, home=user_home)
        if not header:
            continue
        state_dir = header.get("state_dir")
        if not isinstance(state_dir, Path):
            state_dir = user_home / ".local" / "state" / "nexus" / f"pact-memory-mcp-{file_sha}"
        staged_bin = state_dir / "runtime" / "bin" / "pact-memory-mcp"
        if not _is_executable_regular_file(staged_bin):
            continue
        pin = header.get("pin") or file_sha
        try:
            bin_mtime_ns = os.lstat(staged_bin).st_mtime_ns
        except OSError:
            bin_mtime_ns = st.st_mtime_ns
        effective_mtime = max(st.st_mtime_ns, bin_mtime_ns)
        staged_candidates.append((effective_mtime, entry.name, entry, pin, staged_bin, header))

    if not staged_candidates:
        return InstallCheckResult(
            component="pact-memory-mcp",
            dedupe_key=DEDUPE_KEY_PACT_MEMORY,
            status="unavailable",
            installed_version=None,
            pending_version=None,
            version_key=None,
            reason="No staged pact-memory-mcp installer found",
            detail="",
            command=None,
            cwd=None,
            metadata={"component": "pact-memory-mcp", "reason": "no_staged_installer"},
        )

    staged_candidates.sort(key=lambda item: (item[0], item[1]))
    _, _, installer_path, target_pin, staged_bin, meta = staged_candidates[-1]
    target_short = target_pin[:8]

    installed_bin: Path | None = None
    installed_sha: str | None = None
    active_state, exec_argv = _systemd_show_unit("nexus-pact-memory-mcp.service", runner=runner)
    if exec_argv:
        installed_bin = Path(exec_argv[0])
        m_sha = _MEMORY_PATH_SHA_RE.search(exec_argv[0])
        if m_sha:
            installed_sha = m_sha.group(1).lower()
    if installed_sha is None:
        unit_file = user_home / ".config" / "systemd" / "user" / "nexus-pact-memory-mcp.service"
        unit_text = _read_regular_text(unit_file, MAX_UNIT_FILE_BYTES)
        if unit_text:
            m_marker = _MEMORY_MARKER_SHA_RE.search(unit_text)
            if m_marker:
                installed_sha = m_marker.group(1).lower()
            else:
                m_path = _MEMORY_PATH_SHA_RE.search(unit_text)
                if m_path:
                    installed_sha = m_path.group(1).lower()

    same_bin = False
    if installed_bin is not None:
        try:
            same_bin = os.path.realpath(installed_bin) == os.path.realpath(staged_bin)
        except OSError:
            same_bin = False

    if same_bin or _sha_matches(installed_sha, target_pin):
        return InstallCheckResult(
            component="pact-memory-mcp",
            dedupe_key=DEDUPE_KEY_PACT_MEMORY,
            status="up_to_date",
            installed_version=installed_sha or target_short,
            pending_version=target_short,
            version_key=target_short,
            reason=f"pact-memory-mcp {target_short} is installed",
            detail="",
            command=None,
            cwd=None,
            metadata={
                "component": "pact-memory-mcp",
                "installed": installed_sha or target_short,
                "pending": target_short,
                "pin": target_pin,
                "activeState": active_state,
            },
        )

    command = f"{shlex.quote(str(installer_path))} --install"
    detail_lines: list[str] = [f"Installed: {installed_sha or 'not installed'} -> Staged: {target_short}"]
    if meta.get("headline"):
        detail_lines.append(str(meta["headline"]))
    for bullet in meta.get("bullets") or []:
        detail_lines.append(str(bullet))
    reason = _clamp_single_line(
        f"Install pact-memory-mcp ({target_short})"
        + (f" over {installed_sha}" if installed_sha else ""),
        MAX_REASON_CHARS,
    )
    return InstallCheckResult(
        component="pact-memory-mcp",
        dedupe_key=DEDUPE_KEY_PACT_MEMORY,
        status="pending",
        installed_version=installed_sha,
        pending_version=target_short,
        version_key=target_short,
        reason=reason,
        detail="\n".join(detail_lines)[:MAX_DETAIL_CHARS],
        command=command,
        cwd=str(rel_dir),
        metadata={
            "component": "pact-memory-mcp",
            "installed": installed_sha,
            "pending": target_short,
            "pin": target_pin,
            "installer": str(installer_path),
            "activeState": active_state,
        },
    )


def _git_rev_parse(repo: Path, ref: str, *, runner: CommandRunner | None = None) -> str | None:
    proc = _run_readonly(["git", "-C", str(repo), "rev-parse", "--verify", ref], runner=runner)
    if proc is None or proc.returncode != 0:
        return None
    sha = proc.stdout.strip().lower()
    return sha if _FULL_SHA_RE.fullmatch(sha) else None


def _git_is_ancestor(repo: Path, ancestor: str, descendant: str, *, runner: CommandRunner | None = None) -> bool | None:
    proc = _run_readonly(
        ["git", "-C", str(repo), "merge-base", "--is-ancestor", ancestor, descendant],
        runner=runner,
    )
    if proc is None:
        return None
    if proc.returncode == 0:
        return True
    if proc.returncode == 1:
        return False
    return None


def _git_commits_ahead(repo: Path, base: str, head: str, *, runner: CommandRunner | None = None) -> tuple[int | None, list[str]]:
    count_proc = _run_readonly(
        ["git", "-C", str(repo), "rev-list", "--count", f"{base}..{head}"],
        runner=runner,
    )
    count: int | None = None
    if count_proc is not None and count_proc.returncode == 0:
        try:
            count = int(count_proc.stdout.strip())
        except ValueError:
            count = None
    log_proc = _run_readonly(
        ["git", "-C", str(repo), "log", "--oneline", "-n", "5", f"{base}..{head}"],
        runner=runner,
    )
    subjects: list[str] = []
    if log_proc is not None and log_proc.returncode == 0:
        subjects = [line.strip() for line in log_proc.stdout.splitlines() if line.strip()]
    return count, subjects


def _worktree_head_mtime(checkout_dir: Path) -> float | None:
    git_entry = checkout_dir / ".git"
    try:
        st = os.lstat(git_entry)
    except OSError:
        return None
    if stat.S_ISDIR(st.st_mode):
        head_file = git_entry / "HEAD"
    elif stat.S_ISREG(st.st_mode):
        raw = _read_regular_text(git_entry, 4096)
        if not raw or not raw.startswith("gitdir:"):
            return None
        gitdir = Path(raw.split(":", 1)[1].strip())
        if not gitdir.is_absolute():
            gitdir = checkout_dir / gitdir
        head_file = gitdir / "HEAD"
    else:
        return None
    try:
        return os.lstat(head_file).st_mtime
    except OSError:
        return None


def check_lens_install(
    *,
    lens_repo: Path | None = None,
    lens_checkout: Path | None = None,
    lens_unit: str = "lens-projects-run",
    launcher_path: Path | None = None,
    workspace_root: Path | None = None,
    home: Path | None = None,
    runner: CommandRunner | None = None,
    env: Mapping[str, str] | None = None,
) -> InstallCheckResult:
    """Compare ``egregore-lens`` ``main`` against the running Lens release build."""
    user_home = Path.home() if home is None else Path(home)
    env_map = os.environ if env is None else env
    ws = workspace_root or _infer_workspace_root(env_map)

    repo = lens_repo
    if repo is None:
        explicit_repo = (env_map.get("LENS_REPO_DIR") or "").strip()
        if explicit_repo:
            repo = Path(explicit_repo).expanduser()
        elif ws is not None and (ws / "egregore-lens").is_dir():
            repo = ws / "egregore-lens"
        else:
            here_parents = Path(__file__).resolve().parents
            if len(here_parents) > 3 and (here_parents[3] / ".git").exists():
                repo = here_parents[3]

    if repo is None or not repo.is_dir():
        return InstallCheckResult(
            component="lens",
            dedupe_key=DEDUPE_KEY_LENS,
            status="unavailable",
            installed_version=None,
            pending_version=None,
            version_key=None,
            reason="Lens git repository unavailable",
            detail="",
            command=None,
            cwd=None,
            metadata={"component": "lens", "reason": "lens_repo_missing"},
        )

    main_sha = _git_rev_parse(repo, "main", runner=runner)
    if main_sha is None:
        return InstallCheckResult(
            component="lens",
            dedupe_key=DEDUPE_KEY_LENS,
            status="unavailable",
            installed_version=None,
            pending_version=None,
            version_key=None,
            reason="Could not resolve Lens main branch",
            detail="",
            command=None,
            cwd=None,
            metadata={"component": "lens", "reason": "main_ref_unavailable"},
        )
    main_short = main_sha[:8]

    active_state, exec_argv = _systemd_show_unit(lens_unit, runner=runner)
    resolved_launcher = launcher_path or (user_home / ".local" / "state" / "lens-lane-tools" / "start-lens-release.sh")
    checkout = lens_checkout
    running_dist: Path | None = None
    running_key: str | None = None

    if exec_argv:
        if launcher_path is None and exec_argv[0]:
            resolved_launcher = Path(exec_argv[0])
        if "--serve" in exec_argv:
            idx = exec_argv.index("--serve")
            if idx + 3 < len(exec_argv):
                running_dist = Path(exec_argv[idx + 1])
                if checkout is None:
                    checkout = Path(exec_argv[idx + 2])
                running_key = exec_argv[idx + 3]

    if checkout is None:
        explicit_checkout = (env_map.get("LENS_RELEASE_CHECKOUT") or "").strip()
        if explicit_checkout:
            checkout = Path(explicit_checkout).expanduser()
        elif ws is not None and (ws / "egregore-lens-integration-npm").is_dir():
            checkout = ws / "egregore-lens-integration-npm"

    if checkout is None or not checkout.is_dir():
        return InstallCheckResult(
            component="lens",
            dedupe_key=DEDUPE_KEY_LENS,
            status="unavailable",
            installed_version=None,
            pending_version=main_short,
            version_key=main_short,
            reason="Running Lens checkout could not be determined",
            detail="",
            command=None,
            cwd=None,
            metadata={"component": "lens", "reason": "checkout_missing", "main": main_short},
        )

    installed_sha = _git_rev_parse(checkout, "HEAD", runner=runner)
    if installed_sha is None:
        return InstallCheckResult(
            component="lens",
            dedupe_key=DEDUPE_KEY_LENS,
            status="unavailable",
            installed_version=None,
            pending_version=main_short,
            version_key=main_short,
            reason="Could not resolve running Lens commit",
            detail="",
            command=None,
            cwd=None,
            metadata={"component": "lens", "reason": "head_unavailable", "main": main_short},
        )
    installed_short = installed_sha[:8]

    # Running checkout already equals or contains `main`.
    main_already_included = installed_sha == main_sha or _git_is_ancestor(repo, main_sha, installed_sha, runner=runner) is True
    if main_already_included:
        # Check if the checkout was moved to main after the live unit started serving an older snapshot.
        if active_state == "active" and running_dist is not None:
            head_mtime = _worktree_head_mtime(checkout)
            try:
                served_mtime = os.lstat(running_dist.parent).st_mtime
            except OSError:
                served_mtime = None
            if head_mtime is not None and served_mtime is not None and head_mtime > served_mtime + 2.0:
                restart_cmd = f"systemctl --user stop {shlex.quote(lens_unit)} && {shlex.quote(str(resolved_launcher))}"
                return InstallCheckResult(
                    component="lens",
                    dedupe_key=DEDUPE_KEY_LENS,
                    status="pending",
                    installed_version=installed_short,
                    pending_version=main_short,
                    version_key=f"{main_short}-restart",
                    reason=_clamp_single_line(f"Restart Lens to load main ({main_short})", MAX_REASON_CHARS),
                    detail=f"Checkout {checkout} is at {installed_short}, newer than running build {running_key or 'unknown'}.",
                    command=restart_cmd,
                    cwd=str(checkout),
                    metadata={
                        "component": "lens",
                        "installed": installed_short,
                        "pending": main_short,
                        "mainSha": main_sha,
                        "checkout": str(checkout),
                        "runningKey": running_key,
                        "restartOnly": True,
                    },
                )
        return InstallCheckResult(
            component="lens",
            dedupe_key=DEDUPE_KEY_LENS,
            status="up_to_date",
            installed_version=installed_short,
            pending_version=main_short,
            version_key=main_short,
            reason=f"Lens is up to date with main ({main_short})",
            detail="",
            command=None,
            cwd=None,
            metadata={
                "component": "lens",
                "installed": installed_short,
                "pending": main_short,
                "mainSha": main_sha,
                "checkout": str(checkout),
                "activeState": active_state,
            },
        )

    commits_ahead, subjects = _git_commits_ahead(repo, installed_sha, main_sha, runner=runner)
    ahead_note = f", {commits_ahead} commit{'s' if commits_ahead != 1 else ''} ahead of {installed_short}" if commits_ahead else f", running {installed_short}"
    reason = _clamp_single_line(f"Install Lens main ({main_short}{ahead_note})", MAX_REASON_CHARS)
    detail_lines = [f"Running: {installed_short} -> main: {main_short}"]
    for subj in subjects:
        detail_lines.append(f"- {subj}")
    command = (
        f"git -C {shlex.quote(str(checkout))} checkout --detach {main_sha}"
        f" && systemctl --user stop {shlex.quote(lens_unit)}"
        f" && {shlex.quote(str(resolved_launcher))}"
    )
    return InstallCheckResult(
        component="lens",
        dedupe_key=DEDUPE_KEY_LENS,
        status="pending",
        installed_version=installed_short,
        pending_version=main_short,
        version_key=main_short,
        reason=reason,
        detail="\n".join(detail_lines)[:MAX_DETAIL_CHARS],
        command=command,
        cwd=str(checkout),
        metadata={
            "component": "lens",
            "installed": installed_short,
            "pending": main_short,
            "mainSha": main_sha,
            "commitsAhead": commits_ahead,
            "checkout": str(checkout),
            "activeState": active_state,
        },
    )


def check_all_pending_installs(
    *,
    release_dir: Path | None = None,
    lens_repo: Path | None = None,
    lens_checkout: Path | None = None,
    lens_unit: str = "lens-projects-run",
    launcher_path: Path | None = None,
    workspace_root: Path | None = None,
    home: Path | None = None,
    runner: CommandRunner | None = None,
    env: Mapping[str, str] | None = None,
) -> list[InstallCheckResult]:
    """Run all three read-only pending-install detectors (isolated per component)."""
    resolved_release = release_dir if release_dir is not None else resolve_release_dir(workspace_root=workspace_root, env=env)
    checks: list[tuple[str, str, Callable[[], InstallCheckResult]]] = [
        (
            "nexus",
            DEDUPE_KEY_NEXUS,
            lambda: check_nexus_install(release_dir=resolved_release, home=home, runner=runner, env=env),
        ),
        (
            "pact-memory-mcp",
            DEDUPE_KEY_PACT_MEMORY,
            lambda: check_pact_memory_mcp_install(release_dir=resolved_release, home=home, runner=runner, env=env),
        ),
        (
            "lens",
            DEDUPE_KEY_LENS,
            lambda: check_lens_install(
                lens_repo=lens_repo,
                lens_checkout=lens_checkout,
                lens_unit=lens_unit,
                launcher_path=launcher_path,
                workspace_root=workspace_root,
                home=home,
                runner=runner,
                env=env,
            ),
        ),
    ]
    results: list[InstallCheckResult] = []
    for component, dedupe_key, fn in checks:
        try:
            results.append(fn())
        except Exception as exc:  # pragma: no cover - defensive isolation
            results.append(
                InstallCheckResult(
                    component=component,
                    dedupe_key=dedupe_key,
                    status="unavailable",
                    installed_version=None,
                    pending_version=None,
                    version_key=None,
                    reason=f"{component} check failed",
                    detail=str(exc)[:400],
                    command=None,
                    cwd=None,
                    metadata={"component": component, "error": type(exc).__name__},
                )
            )
    return results


def _sha_matches(installed: str | None, expected: str | None) -> bool:
    if not installed or not expected:
        return False
    a = installed.strip().lower()
    b = expected.strip().lower()
    if len(a) < 7 or len(b) < 7:
        return a == b
    return a == b or a.startswith(b) or b.startswith(a)


def verify_pending_install_item(
    item: Any,
    *,
    release_dir: Path | None = None,
    lens_repo: Path | None = None,
    lens_checkout: Path | None = None,
    lens_unit: str = "lens-projects-run",
    launcher_path: Path | None = None,
    workspace_root: Path | None = None,
    home: Path | None = None,
    runner: CommandRunner | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any] | None:
    """Re-run the read-only pending-install detector for one Needs-you action item.

    Returns ``None`` when ``item`` is not a pending-install action item so other verifiers
    or the default ``unverified`` fallback can handle it.
    """
    dedupe_key = str(getattr(item, "dedupe_key", "") or "").strip()
    meta = getattr(item, "metadata", None)
    meta_component = (
        str(meta.get("component") or "").strip().lower()
        if isinstance(meta, dict)
        else ""
    )
    version_key = str(getattr(item, "version_key", "") or "").strip() or None

    component: str | None = None
    if dedupe_key == DEDUPE_KEY_NEXUS or meta_component == "nexus":
        component = "nexus"
    elif dedupe_key == DEDUPE_KEY_PACT_MEMORY or meta_component == "pact-memory-mcp":
        component = "pact-memory-mcp"
    elif dedupe_key == DEDUPE_KEY_LENS or meta_component == "lens":
        component = "lens"
    if component is None:
        return None

    resolved_release = (
        release_dir
        if release_dir is not None
        else resolve_release_dir(workspace_root=workspace_root, env=env)
    )
    if component == "nexus":
        check = check_nexus_install(
            release_dir=resolved_release, home=home, runner=runner, env=env
        )
    elif component == "pact-memory-mcp":
        check = check_pact_memory_mcp_install(
            release_dir=resolved_release, home=home, runner=runner, env=env
        )
    else:
        check = check_lens_install(
            lens_repo=lens_repo,
            lens_checkout=lens_checkout,
            lens_unit=lens_unit,
            launcher_path=launcher_path,
            workspace_root=workspace_root,
            home=home,
            runner=runner,
            env=env,
        )

    if check.status == "up_to_date":
        installed = check.installed_version or "current"
        return {
            "status": "verified",
            "detail": f"Confirmed {check.component} is up to date ({installed}).",
            "checker": "pending-installs",
        }
    if check.status == "pending":
        if version_key and _sha_matches(check.installed_version, version_key):
            return {
                "status": "verified",
                "detail": f"Confirmed {check.component} {check.installed_version} is installed.",
                "checker": "pending-installs",
            }
        installed = check.installed_version or "not installed"
        target = check.pending_version or version_key or "latest"
        return {
            "status": "failed",
            "detail": f"{check.component} is still pending (installed: {installed}, target: {target}).",
            "checker": "pending-installs",
        }
    return {
        "status": "unverified",
        "detail": check.detail or f"Could not verify {check.component} install status.",
        "checker": "pending-installs",
    }


def sync_pending_installs(
    *,
    client: NeedsYouClient | None = None,
    data_home: Path | None = None,
    apply: bool = True,
    release_dir: Path | None = None,
    lens_repo: Path | None = None,
    lens_checkout: Path | None = None,
    lens_unit: str = "lens-projects-run",
    launcher_path: Path | None = None,
    workspace_root: Path | None = None,
    home: Path | None = None,
    runner: CommandRunner | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Detect pending installs and optionally sync them to the Needs-you backend.

    - ``pending`` -> ``needs_you_request`` (``type="action"``, ``actionKind="command"``)
    - ``up_to_date`` -> ``needs_you_resolve`` (idempotent no-op if already clear)
    - ``unavailable`` -> untouched (never raises bogus actions or clears on transient errors)
    """
    results = check_all_pending_installs(
        release_dir=release_dir,
        lens_repo=lens_repo,
        lens_checkout=lens_checkout,
        lens_unit=lens_unit,
        launcher_path=launcher_path,
        workspace_root=workspace_root,
        home=home,
        runner=runner,
        env=env,
    )
    actions: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []

    if apply:
        ny_client: NeedsYouClient = client if client is not None else NeedsYouSocketClient(data_home=data_home)
        for item in results:
            try:
                if item.status == "pending" and item.command:
                    resp = ny_client.request_attention(
                        type="action",
                        reason=item.reason,
                        detail=item.detail,
                        link="",
                        project_id=None,
                        dedupe_key=item.dedupe_key,
                        version_key=item.version_key,
                        action_kind="command",
                        command=item.command,
                        cwd=item.cwd,
                        metadata=item.metadata,
                        who=WHO,
                    )
                    actions.append({"component": item.component, "op": "request", "dedupeKey": item.dedupe_key, "response": resp})
                elif item.status == "up_to_date":
                    resp = ny_client.resolve_attention(
                        dedupe_key=item.dedupe_key,
                        resolution_reason=item.reason,
                        who=WHO,
                    )
                    actions.append({"component": item.component, "op": "resolve", "dedupeKey": item.dedupe_key, "response": resp})
                else:
                    actions.append({"component": item.component, "op": "skip", "dedupeKey": item.dedupe_key})
            except Exception as exc:
                errors.append({"component": item.component, "dedupeKey": item.dedupe_key, "error": str(exc)})

    return {
        "ok": len(errors) == 0,
        "results": [asdict(r) for r in results],
        "actions": actions,
        "errors": errors,
    }


def _atomic_write_private(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".stage.", dir=path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            if hasattr(os, "fchmod"):  # Standalone job, no Lens imports.
                os.fchmod(fd, 0o600)
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        tmp_path.replace(path)
    finally:
        tmp_path.unlink(missing_ok=True)


def _default_python_executable() -> str:
    """Resolve a portable system python3 rather than a transient venv or desktop binary."""
    return shutil.which("python3", path=os.defpath) or shutil.which("python3") or "python3"


def build_pending_installs_job_draft(
    script_path: Path,
    *,
    python_executable: str | None = None,
    schedule: str = PENDING_INSTALLS_JOB_SCHEDULE,
    data_home: Path | None = None,
    workspace_root: Path | None = None,
) -> dict[str, Any]:
    """Return a Jobs-SDK manifest draft for the machine-wide pending-installs check."""
    py_exe = python_executable or _default_python_executable()
    argv = [py_exe, "-I", str(script_path), "--apply"]
    if data_home is not None:
        argv.extend(["--data-home", str(data_home)])
    if workspace_root is not None:
        argv.extend(["--workspace-root", str(workspace_root)])
    return {
        "name": PENDING_INSTALLS_JOB_NAME,
        "kind": "script",
        "target": None,
        "delivery": "quiet",
        "schedule": schedule,
        "command": " ".join(shlex.quote(part) for part in argv),
        "project": None,
        "owner_kind": "system",
        "owner_id": "system",
    }


def ensure_pending_installs_job(
    platform_loops: Any,
    *,
    python_executable: str | None = None,
    schedule: str = PENDING_INSTALLS_JOB_SCHEDULE,
    data_home: Path | None = None,
    workspace_root: Path | None = None,
) -> dict[str, Any]:
    """Idempotently register the recurring pending-installs job in the Jobs SDK.

    Deploys ``pending-installs.py`` beside the portable loop manifests so
    moving or deleting a worktree never breaks scheduled execution. Tracks first
    seeding in ``.builtin-jobs.json`` so operator pauses, edits, or deletions
    are permanently respected.
    """
    if not hasattr(os, "geteuid") or not hasattr(socket, "AF_UNIX"):
        return {"seeded": False, "reason": "Local install reminders are unavailable on this platform."}
    fallback = getattr(platform_loops, "fallback", platform_loops)
    state_dir = Path(fallback.state_dir)
    state_dir.mkdir(parents=True, mode=0o700, exist_ok=True)

    script_path = state_dir / DEPLOYED_SCRIPT_NAME
    source_bytes = Path(__file__).read_bytes()
    if not script_path.exists() or script_path.is_symlink() or script_path.read_bytes() != source_bytes:
        if script_path.is_symlink():
            script_path.unlink()
        _atomic_write_private(script_path, source_bytes)

    seed_path = state_dir / BUILTIN_SEED_FILENAME
    seed_data: dict[str, Any] = {}
    existing_raw = _read_regular_text(seed_path, 32 * 1024)
    if existing_raw:
        try:
            parsed = json.loads(existing_raw)
            if isinstance(parsed, dict):
                seed_data = parsed
        except json.JSONDecodeError:
            seed_data = {}

    prior = seed_data.get("pending_installs")
    if isinstance(prior, dict) and isinstance(prior.get("id"), str):
        return {"seeded": False, "id": prior["id"], "script": str(script_path)}

    # Guard against duplicates if a prior run crashed between fallback.save() and writing the seed file.
    try:
        existing_loops = fallback.snapshot().get("loops") or []
    except Exception:
        existing_loops = []
    for row in existing_loops:
        if (
            isinstance(row, dict)
            and row.get("owner_kind") == "system"
            and row.get("name") == PENDING_INSTALLS_JOB_NAME
            and isinstance(row.get("id"), str)
        ):
            existing_id = row["id"]
            seed_data["pending_installs"] = {
                "id": existing_id,
                "seeded_at": datetime.now(timezone.utc).isoformat(),
            }
            _atomic_write_private(seed_path, (json.dumps(seed_data, indent=2) + "\n").encode("utf-8"))
            return {"seeded": False, "id": existing_id, "script": str(script_path)}

    inferred_ws = workspace_root if workspace_root is not None else _infer_workspace_root()
    draft = build_pending_installs_job_draft(
        script_path,
        python_executable=python_executable,
        schedule=schedule,
        data_home=data_home,
        workspace_root=inferred_ws,
    )
    receipt = fallback.save(draft, creator={"kind": "system", "id": "lens", "name": "Lens"})
    loop_id = str(receipt["id"])
    seed_data["pending_installs"] = {
        "id": loop_id,
        "seeded_at": datetime.now(timezone.utc).isoformat(),
    }
    _atomic_write_private(seed_path, (json.dumps(seed_data, indent=2) + "\n").encode("utf-8"))
    return {"seeded": True, "id": loop_id, "script": str(script_path)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Read-only check for pending Nexus, pact-memory-mcp, and Lens installs.",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="Print JSON check results without mutating Needs you (default).")
    mode.add_argument("--apply", action="store_true", help="Sync pending/up-to-date results to Lens Needs you via reply.sock.")
    parser.add_argument("--data-home", type=Path, default=None, help="Override Lens data home for reply.sock.")
    parser.add_argument("--workspace-root", type=Path, default=None, help="Override Egregore workspace root directory.")
    parser.add_argument("--release-dir", type=Path, default=None, help="Override internal-docs/tooling/release directory.")
    parser.add_argument("--lens-repo", type=Path, default=None, help="Override egregore-lens repository path.")
    parser.add_argument("--lens-checkout", type=Path, default=None, help="Override running Lens checkout path.")
    parser.add_argument("--lens-unit", default="lens-projects-run", help="Override running Lens systemd user unit.")
    parser.add_argument("--launcher", type=Path, default=None, help="Override Lens release launcher script path.")
    parser.add_argument("--json", action="store_true", help="Emit JSON output even with --apply.")
    args = parser.parse_args(argv)

    summary = sync_pending_installs(
        data_home=args.data_home,
        apply=bool(args.apply),
        release_dir=args.release_dir,
        lens_repo=args.lens_repo,
        lens_checkout=args.lens_checkout,
        lens_unit=args.lens_unit,
        launcher_path=args.launcher,
        workspace_root=args.workspace_root,
    )
    if args.check or args.json or not args.apply:
        print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0 if summary["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
