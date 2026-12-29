"""One program file and one unit name per loop, so Nexus can tell loops apart.

Standard library only: the loops companion runs this outside Lens."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

_SLOT = "EMBEDDED_JOB = None\n"
# What a loop does. A new schedule or owner does not change the program.
_PROGRAM_FIELDS = ("id", "name", "kind", "command", "delivery", "target", "source",
                   "working_dir", "adopted_from", "bus")
_ENVIRONMENT = ("PATH", "NEXUS_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
                "LENS_DATA_HOME", "EGREGORE_LENS_DATA_HOME", "LANG", "TZ")


def unit_name(loop_id: str) -> str:
    return f"lens-nexus-loop-{loop_id}.service"


def program_name(record: dict) -> str:
    """The name this loop has in Nexus. Kept in the manifest, so a rename keeps the identity."""
    kept = record.get("program_name")
    if isinstance(kept, str) and kept.startswith("lens.loop."):
        return kept
    slug = re.sub(r"[^a-z0-9]+", "-", record["name"].lower()).strip("-")[:40].strip("-") or "loop"
    return f"lens.loop.{slug}.{record['id'][:8]}"


def program_path(state_dir: Path, loop_id: str) -> Path:
    return Path(state_dir) / "programs" / f"{loop_id}.py"


def program_source(record: dict) -> bytes:
    """The runner with this loop's own work written into it, so its hash covers the command."""
    runner = Path(__file__).with_name("nexus_loops_runner.py").read_text(encoding="utf-8")
    if runner.count(_SLOT) != 1:
        raise ValueError("The loop runner cannot hold a job.")
    job = json.dumps({key: record.get(key) for key in _PROGRAM_FIELDS}, sort_keys=True)
    return runner.replace(_SLOT, f"EMBEDDED_JOB = {job!r}\n").encode("utf-8")


def fingerprint(state_dir: Path, loop_id: str) -> dict[str, str]:
    path = program_path(state_dir, loop_id)
    if path.is_symlink():
        raise ValueError("The loop program is not a regular file.")
    return {"path": str(path.resolve()), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}


def expected_program_sha256(record: dict) -> str:
    """Exact SHA-256 of the executable that corresponds to ``record``."""
    return hashlib.sha256(program_source(record)).hexdigest()


def verified_program_sha256(state_dir: Path, record: dict) -> str | None:
    """Return the executable's SHA-256 only when the on-disk program matches ``record``."""
    try:
        actual = fingerprint(state_dir, record["id"])["sha256"]
    except (OSError, ValueError):
        return None
    return actual if actual == expected_program_sha256(record) else None


def write_program(state_dir: Path, record: dict) -> bool:
    """Write the loop's program. True when its content changed."""
    path = program_path(state_dir, record["id"])
    source = program_source(record)
    if path.is_symlink():
        raise ValueError("The loop program is not a regular file.")
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Keep nexus_cli.py alongside generated loop programs for isolated `-I` runs.
    cli_src = Path(__file__).with_name("nexus_cli.py")
    if cli_src.is_file():
        cli_dst = path.parent / "nexus_cli.py"
        cli_bytes = cli_src.read_bytes()
        if not cli_dst.is_file() or cli_dst.read_bytes() != cli_bytes:
            handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=".nexus-cli-")
            try:
                with os.fdopen(handle, "wb") as out:
                    out.write(cli_bytes)
                os.replace(temporary, cli_dst)
            finally:
                Path(temporary).unlink(missing_ok=True)
    if path.is_file() and path.read_bytes() == source:
        return False
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=".program-")
    try:
        with os.fdopen(handle, "wb") as out:
            out.write(source)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return True


def remove_program(state_dir: Path, loop_id: str) -> None:
    program_path(state_dir, loop_id).unlink(missing_ok=True)


def user_units_available() -> bool:
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    return bool(runtime and shutil.which("systemd-run") and shutil.which("systemctl")
                and (Path(runtime) / "systemd" / "private").exists())


def unit_command(loop_id: str, program: list[str]) -> list[str]:
    """Run ``program`` in the loop's own unit, and wait for it like a child process."""
    environment = [f"--setenv={key}={os.environ[key]}" for key in _ENVIRONMENT if os.environ.get(key)]
    return ["systemd-run", "--user", "--quiet", "--collect", "--wait", "--pipe",
            f"--unit={unit_name(loop_id)}", "--property=UMask=0077", *environment, "--", *program]
