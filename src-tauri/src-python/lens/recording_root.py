"""Read, inspect, and safely update the PACT recording folder in nexus.toml."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import stat
import tempfile
import tomllib
from typing import Any

_SECTION_HEADER_RE = re.compile(r"^\s*\[([^\]]+)\]\s*(?:#.*)?$")
_ROOT_ASSIGN_RE = re.compile(r"^(\s*)root(\s*=\s*.*)$")
_MAX_SCAN_ENTRIES = 20_000


def _is_private_dir(path: Path) -> bool:
    try:
        info = path.lstat()
    except OSError:
        return False
    if not stat.S_ISDIR(info.st_mode):
        return False
    if getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0):
        return False
    if os.name == "nt":
        return True
    return hasattr(os, "getuid") and info.st_uid == os.getuid()


def _validate_recording_path(raw: str) -> Path:
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("Choose an absolute folder path for recordings.")
    cleaned = raw.strip()
    candidate = Path(cleaned)
    if not candidate.is_absolute() or ".." in candidate.parts:
        raise ValueError("Recording folder must be an absolute path without '..'.")
    if candidate.is_symlink() or not _is_private_dir(candidate):
        raise ValueError("The chosen recording folder must exist as a private directory (not a symlink).")
    return candidate


def configured_recording_root(home: Path) -> Path | None:
    try:
        config_path = home / "nexus.toml"
        if config_path.is_symlink():
            raise ValueError("Invalid recording settings in nexus.toml")
        with config_path.open("rb") as settings:
            section = tomllib.load(settings).get("recording", {})
    except FileNotFoundError:
        return None
    if not isinstance(section, dict):
        raise ValueError("Invalid recording settings in nexus.toml")
    if "root" not in section:
        return None
    raw = section["root"]
    if not isinstance(raw, str) or not Path(raw).is_absolute() or ".." in Path(raw).parts:
        raise ValueError("Invalid recording folder in nexus.toml")
    root = Path(raw)
    if root.is_symlink() or not root.is_dir():
        raise ValueError("The configured PACT recording folder is unavailable")
    return root


def _bounded_dir_bytes(root: Path) -> int | None:
    if root.is_symlink() or not root.is_dir():
        return None
    total = 0
    visited = 0
    stack = [root]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    visited += 1
                    if visited > _MAX_SCAN_ENTRIES:
                        return total
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False):
                            total += entry.stat(follow_symlinks=False).st_size
                    except OSError:
                        continue
        except OSError:
            continue
    return total


def inspect_recording_root(home: Path) -> dict[str, Any]:
    """Inspect the active recording folder from $NEXUS_HOME/nexus.toml without creating it."""
    default_root = home / "recordings"
    try:
        configured = configured_recording_root(home)
    except (ValueError, OSError, tomllib.TOMLDecodeError) as exc:
        return {
            "path": str(default_root),
            "configured": False,
            "defaultPath": str(default_root),
            "exists": default_root.is_dir() and not default_root.is_symlink(),
            "bytes": _bounded_dir_bytes(default_root),
            "error": str(exc),
        }
    active = configured if configured is not None else default_root
    exists = active.is_dir() and not active.is_symlink()
    return {
        "path": str(active),
        "configured": configured is not None,
        "defaultPath": str(default_root),
        "exists": exists,
        "bytes": _bounded_dir_bytes(active) if exists else None,
        "error": None,
    }


def _rewrite_recording_toml(existing: str, target_root: str | None) -> str:
    lines = existing.splitlines(keepends=True)
    rec_start: int | None = None
    rec_end = len(lines)
    for idx, line in enumerate(lines):
        m = _SECTION_HEADER_RE.match(line)
        if not m:
            continue
        section_name = m.group(1).strip()
        if rec_start is None:
            if section_name == "recording":
                rec_start = idx
        else:
            rec_end = idx
            break

    encoded_line = f"root = {json.dumps(target_root)}\n" if target_root is not None else None

    if rec_start is None:
        if encoded_line is None:
            return existing
        prefix = existing
        if prefix and not prefix.endswith("\n"):
            prefix += "\n"
        if prefix and not prefix.endswith("\n\n"):
            prefix += "\n"
        return f"{prefix}[recording]\n{encoded_line}"

    body = lines[rec_start + 1 : rec_end]
    new_body: list[str] = []
    replaced = False
    for line in body:
        m = _ROOT_ASSIGN_RE.match(line)
        if m:
            if encoded_line is not None and not replaced:
                new_body.append(f"{m.group(1)}{encoded_line}")
                replaced = True
            # When resetting (encoded_line is None) or duplicate, drop the old root line.
            continue
        new_body.append(line)

    if encoded_line is not None and not replaced:
        insert_at = len(new_body)
        while insert_at > 0 and not new_body[insert_at - 1].strip():
            insert_at -= 1
        new_body.insert(insert_at, encoded_line)

    if encoded_line is None and all(not ln.strip() for ln in new_body):
        # Clean up now-empty [recording] section cleanly.
        updated = lines[:rec_start] + lines[rec_end:]
        return "".join(updated)

    updated = lines[: rec_start + 1] + new_body + lines[rec_end:]
    return "".join(updated)


def _without_recording_root(doc: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in doc.items():
        if k == "recording" and isinstance(v, dict):
            rest = {rk: rv for rk, rv in v.items() if rk != "root"}
            if rest:
                out[k] = rest
        else:
            out[k] = v
    return out


def write_recording_root(home: Path, root: str | None) -> dict[str, Any]:
    """Update `[recording] root` in `$NEXUS_HOME/nexus.toml` atomically, preserving all other settings."""
    if home.is_symlink() or not _is_private_dir(home):
        raise ValueError("Nexus home directory is unavailable.")

    validated_root = _validate_recording_path(root) if (root is not None and root.strip()) else None
    target_str = str(validated_root) if validated_root is not None else None

    config_path = home / "nexus.toml"
    if config_path.is_symlink():
        raise ValueError("Refusing to write nexus.toml through a symbolic link.")

    if config_path.exists():
        try:
            existing_text = config_path.read_text(encoding="utf-8")
            existing_doc = tomllib.loads(existing_text)
        except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError) as exc:
            raise ValueError("nexus.toml could not be parsed; repair it before changing the recording folder.") from exc
    else:
        if target_str is None:
            return inspect_recording_root(home)
        existing_text = ""
        existing_doc = {}

    if "recording" in existing_doc and not isinstance(existing_doc["recording"], dict):
        raise ValueError("Invalid [recording] section in nexus.toml.")

    updated_text = _rewrite_recording_toml(existing_text, target_str)
    try:
        updated_doc = tomllib.loads(updated_text)
    except tomllib.TOMLDecodeError as exc:
        raise ValueError("Could not update [recording] in nexus.toml without breaking existing syntax.") from exc

    actual_root = (
        updated_doc.get("recording", {}).get("root")
        if isinstance(updated_doc.get("recording"), dict)
        else None
    )
    if actual_root != target_str or _without_recording_root(updated_doc) != _without_recording_root(existing_doc):
        raise ValueError("Refusing to rewrite nexus.toml because existing settings could not be preserved exactly.")

    fd, tmp_name = tempfile.mkstemp(prefix=".nexus.toml.", suffix=".tmp", dir=str(home))
    tmp_path = Path(tmp_name)
    try:
        if os.name != "nt":
            os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(updated_text)
            handle.flush()
            os.fsync(handle.fileno())
        if config_path.is_symlink():
            raise ValueError("Refusing to replace a symbolic link at nexus.toml.")
        os.replace(tmp_path, config_path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise

    return inspect_recording_root(home)

