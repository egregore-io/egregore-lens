"""Built-in Jobs-page check that reminds a reviewer about waiting open changes.

Pure Python stdlib so the deployed script runs standalone under ``python3 -I``
inside the Jobs SDK scheduler. Calls the running Lens backend over the local
0600 ``reply.sock`` endpoint (``activity.review_reminder_check``) and never
opens any SQLite database directly.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import stat
import struct
import tempfile
from typing import Any, Mapping

PROTOCOL_VERSION = 1
REVIEW_REMINDER_JOB_NAME = "Remind reviewer of open changes"
REVIEW_REMINDER_JOB_SCHEDULE = "Every 15 minutes"
BUILTIN_SEED_FILENAME = ".builtin-jobs.json"
BUILTIN_SEED_KEY = "review_reminder"
DEPLOYED_SCRIPT_NAME = "review-reminder.py"
MAX_SOCKET_RESPONSE_BYTES = 512 * 1024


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


def _recv_exact(sock: socket.socket, count: int) -> bytes:
    chunks: list[bytes] = []
    remaining = count
    while remaining > 0:
        data = sock.recv(remaining)
        if not data:
            raise RuntimeError("Unexpected EOF from Lens local endpoint")
        chunks.append(data)
        remaining -= len(data)
    return b"".join(chunks)


def _atomic_write_private(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(path.parent))
    tmp = Path(tmp_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _read_regular_text(path: Path, limit: int) -> str | None:
    try:
        st = os.lstat(path)
    except OSError:
        return None
    if not stat.S_ISREG(st.st_mode) or st.st_size > limit:
        return None
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return None


def invoke_review_reminder_check(*, data_home: Path | None = None, timeout: float = 15.0) -> dict[str, Any]:
    """Call ``activity.review_reminder_check`` via the running Lens local socket."""
    if not hasattr(os, "geteuid") or not hasattr(socket, "AF_UNIX"):
        return {"ok": False, "skipped": "unsupported_platform"}
    resolved_home = resolve_lens_data_home() if data_home is None else Path(os.path.abspath(Path(data_home).expanduser()))
    sock_path = resolved_home / "comment-reply" / "reply.sock"
    try:
        st = os.lstat(sock_path)
    except FileNotFoundError:
        return {"ok": True, "skipped": "lens_not_running"}
    if not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.geteuid() or (stat.S_IMODE(st.st_mode) & 0o077):
        raise RuntimeError("Lens local endpoint has unsafe ownership or permissions")

    wire = {
        "v": PROTOCOL_VERSION,
        "kind": "cli_invoke",
        "method": "activity.review_reminder_check",
        "args": {},
    }
    encoded = json.dumps(wire, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    frame = struct.pack(">I", len(encoded)) + encoded
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(timeout)
        sock.connect(str(sock_path))
        sock.sendall(frame)
        header = _recv_exact(sock, 4)
        (length,) = struct.unpack(">I", header)
        if length == 0 or length > MAX_SOCKET_RESPONSE_BYTES:
            raise RuntimeError("Invalid response length from Lens local endpoint")
        raw = _recv_exact(sock, length)
    response = json.loads(raw.decode("utf-8"))
    if not isinstance(response, dict) or not response.get("ok"):
        raise RuntimeError(str((response or {}).get("message") or "Lens refused review reminder check"))
    return response


def _default_python_executable() -> str:
    """Resolve a portable system python3 rather than a transient venv or desktop binary."""
    return shutil.which("python3", path=os.defpath) or shutil.which("python3") or "python3"


def build_review_reminder_job_draft(
    script_path: Path,
    *,
    python_executable: str | None = None,
    schedule: str = REVIEW_REMINDER_JOB_SCHEDULE,
    data_home: Path | None = None,
) -> dict[str, Any]:
    py = python_executable or _default_python_executable()
    argv = [py, "-I", str(script_path)]
    if data_home is not None:
        argv.extend(["--data-home", str(data_home)])
    return {
        "name": REVIEW_REMINDER_JOB_NAME,
        "kind": "script",
        "target": None,
        "delivery": "quiet",
        "schedule": schedule,
        "command": " ".join(shlex.quote(part) for part in argv),
        "project": None,
        "owner_kind": "system",
        "owner_id": "system",
    }


def ensure_review_reminder_job(
    platform_loops: Any,
    *,
    python_executable: str | None = None,
    schedule: str = REVIEW_REMINDER_JOB_SCHEDULE,
    data_home: Path | None = None,
) -> dict[str, Any]:
    """Idempotently register the reviewer reminder job on the Jobs page."""
    if not hasattr(os, "geteuid") or not hasattr(socket, "AF_UNIX"):
        return {"seeded": False, "reason": "Local review reminders are unavailable on this platform."}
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

    prior = seed_data.get(BUILTIN_SEED_KEY)
    if isinstance(prior, dict) and isinstance(prior.get("id"), str):
        return {"seeded": False, "id": prior["id"], "script": str(script_path)}

    existing_loops = fallback.snapshot().get("loops") or []
    for row in existing_loops:
        if (
            isinstance(row, dict)
            and row.get("owner_kind") == "system"
            and row.get("name") == REVIEW_REMINDER_JOB_NAME
            and isinstance(row.get("id"), str)
        ):
            existing_id = row["id"]
            seed_data[BUILTIN_SEED_KEY] = {
                "id": existing_id,
                "seeded_at": datetime.now(timezone.utc).isoformat(),
            }
            _atomic_write_private(seed_path, (json.dumps(seed_data, indent=2) + "\n").encode("utf-8"))
            return {"seeded": False, "id": existing_id, "script": str(script_path)}

    draft = build_review_reminder_job_draft(
        script_path,
        python_executable=python_executable,
        schedule=schedule,
        data_home=data_home,
    )
    receipt = fallback.save(draft, creator={"kind": "system", "id": "lens", "name": "Lens"})
    loop_id = str(receipt["id"])
    seed_data[BUILTIN_SEED_KEY] = {
        "id": loop_id,
        "seeded_at": datetime.now(timezone.utc).isoformat(),
    }
    _atomic_write_private(seed_path, (json.dumps(seed_data, indent=2) + "\n").encode("utf-8"))
    return {"seeded": True, "id": loop_id, "script": str(script_path)}


def is_review_reminder_job_enabled(platform_loops: Any) -> bool:
    """Read the Jobs-page on/off switch for the built-in reviewer reminder job."""
    fallback = getattr(platform_loops, "fallback", platform_loops)
    state_dir = Path(fallback.state_dir)
    seed_path = state_dir / BUILTIN_SEED_FILENAME
    raw = _read_regular_text(seed_path, 32 * 1024)
    if not raw:
        return True
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return True
    entry = parsed.get(BUILTIN_SEED_KEY) if isinstance(parsed, dict) else None
    job_id = entry.get("id") if isinstance(entry, dict) else None
    if not isinstance(job_id, str) or not job_id:
        return True
    try:
        loops = fallback.snapshot().get("loops") or []
    except Exception:
        return False
    for row in loops:
        if isinstance(row, dict) and row.get("id") == job_id:
            return bool(row.get("enabled", True))
    # Seeded previously and deleted by the operator -> stays off permanently.
    return False


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Remind reviewers when a change has been waiting for over an hour while they are not working.",
    )
    parser.add_argument("--data-home", type=Path, default=None, help="Override Lens data home for reply.sock.")
    args = parser.parse_args(argv)
    result = invoke_review_reminder_check(data_home=args.data_home)
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
