"""Read-only fallback to the session's own PACT recording on this desktop.

When the Gateway's saved-history route fails, Lens can still read the same
committed records from the recording the Gateway writes on this machine. The
read goes through the recorder binary's own read path, the exact one the
Gateway's history route uses: ``nexus-pact-recorder hook_service --root ROOT
--read-only`` and one ``history`` request. ``--read-only`` is the recorder's
guarantee that nothing is created, locked for write or appended. Lens never
opens the ``.pact`` file itself.

The page is projected by ``gateway_recording.project_history`` unchanged, so
rows, ids (binding + file identity + record id), cursors and created_at times
are the same ones the Gateway would have returned. Reconciling with a later
Gateway page is therefore by row id, with nothing to translate.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import subprocess
from pathlib import Path
from typing import Any

from lens.recording_root import configured_recording_root
from lens_nexus_plugin.gateway_recording import project_history

RECORDING_CAPABILITY = "recording.pact"
# The pre-default desktop recording root (the Gateway unit's NEXUS_RECORDING_ROOT).
LEGACY_DESKTOP_ROOT = Path(".local/share/nexus/recordings-sdk-20261006")
_MAX_MANIFEST_BYTES = 4096
_MAX_REGISTRY_BYTES = 1024 * 1024
_MAX_FRAME = 8 * 1024 * 1024
_READ_TIMEOUT_S = 20.0
_MAX_LIMIT = 200


class RecordingFallbackUnavailable(RuntimeError):
    """No local recording (or recorder) can answer for this session."""


def _private_dir(path: Path) -> bool:
    try:
        info = path.lstat()
    except OSError:
        return False
    import stat

    if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        return False
    if os.name == "nt":
        return True
    return hasattr(os, "getuid") and info.st_uid == os.getuid()


def _small_json(path: Path, limit: int) -> Any:
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
            return None
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _nexus_home() -> Path:
    configured = os.environ.get("NEXUS_HOME", "").strip()
    return Path(configured).expanduser() if configured else Path.home() / ".nexus"


def discover_hook_root(gateway: str) -> Path | None:
    """Only the active Nexus archive can prove this Gateway's identity."""
    home = _nexus_home()
    try:
        configured = configured_recording_root(home)
    except (ValueError, OSError) as exc:
        raise RecordingFallbackUnavailable("The configured PACT recording folder is unavailable") from exc
    if configured is not None:
        hooks = configured / "hooks"
        if not _private_dir(configured) or not _private_dir(hooks):
            raise RecordingFallbackUnavailable("The configured PACT hooks folder is unavailable")
        manifest = _small_json(hooks / ".gateway-recording.json", _MAX_MANIFEST_BYTES)
        return hooks if isinstance(manifest, dict) and manifest.get("version") == 1 and manifest.get("gateway") == gateway else None

    # Older Nexus installations have no recording setting.
    seen: set[str] = set()
    for candidate in (home / "recordings", Path.home() / LEGACY_DESKTOP_ROOT):
        for root in (candidate / "hooks", candidate) if candidate.name != "hooks" else (candidate,):
            key = str(root)
            if key in seen:
                continue
            seen.add(key)
            if not _private_dir(root):
                continue
            manifest = _small_json(root / ".gateway-recording.json", _MAX_MANIFEST_BYTES)
            if (
                isinstance(manifest, dict)
                and manifest.get("version") == 1
                and manifest.get("gateway") == gateway
            ):
                return root
    return None


def discover_recorder_binary() -> Path | None:
    """The enabled recording plugin's binary, verified against its manifest digest."""
    for name in ("LENS_NEXUS_RECORDING_BINARY", "NEXUS_RECORDING_BINARY"):
        raw = os.environ.get(name, "").strip()
        if raw:
            path = Path(raw)
            if path.is_absolute() and path.is_file() and os.access(path, os.X_OK):
                return path
    plugins_dir = _nexus_home() / "plugins"
    registry = _small_json(plugins_dir / "registry.json", _MAX_REGISTRY_BYTES)
    plugins = registry.get("plugins") if isinstance(registry, dict) else None
    if not isinstance(plugins, dict):
        return None
    try:
        canon_plugins = plugins_dir.resolve(strict=True)
    except OSError:
        return None
    for record in plugins.values():
        if not isinstance(record, dict) or record.get("state") != "enabled":
            continue
        manifest = record.get("manifest") if isinstance(record.get("manifest"), dict) else {}
        caps = manifest.get("capabilities")
        if not isinstance(caps, list) or RECORDING_CAPABILITY not in caps:
            continue
        install_dir, rel = record.get("installDir"), manifest.get("binary")
        files = manifest.get("files") if isinstance(manifest.get("files"), dict) else {}
        expected = files.get(rel) if isinstance(rel, str) else None
        if (
            not isinstance(install_dir, str)
            or not os.path.isabs(install_dir)
            or not isinstance(rel, str)
            or not rel.strip()
            or rel.startswith("/")
            or ".." in Path(rel).parts
            or not isinstance(expected, str)
            or len(expected) != 64
        ):
            continue
        try:
            canon_install = Path(install_dir).resolve(strict=True)
            candidate = Path(install_dir) / rel
            if candidate.is_symlink() or not candidate.is_file():
                continue
            canon_bin = candidate.resolve(strict=True)
        except OSError:
            continue
        if canon_plugins not in canon_install.parents or canon_install not in canon_bin.parents:
            continue
        try:
            digest = hashlib.sha256(canon_bin.read_bytes()).hexdigest()
        except OSError:
            continue
        if digest == expected and os.access(canon_bin, os.X_OK):
            return canon_bin
    return None


def _recorder_env() -> dict[str, str]:
    # Only what a plain process needs: no agent client key, no Lens or Gateway
    # credentials, no interpreter overrides.
    if os.name == "nt":
        keys = ("SystemRoot", "ComSpec", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "PATH")
        return {key: os.environ[key] for key in keys if os.environ.get(key)}
    env = {"PATH": "/usr/bin:/bin", "LANG": os.environ.get("LANG", "C.UTF-8")}
    if os.environ.get("HOME"):
        env["HOME"] = os.environ["HOME"]
    return env


def recorder_argv(binary: Path, root: Path) -> list[str]:
    """The recorder's read-only history service, never a writer mode."""
    return [str(binary), "hook_service", "--root", str(root), "--read-only"]


async def _request_page(binary: Path, root: Path, binding: dict, query: dict) -> dict:
    frame = json.dumps(
        {"version": 1, "request_id": "1", "op": "history", "binding": binding, "query": query},
        separators=(",", ":"),
    ).encode() + b"\n"
    extra: dict[str, Any] = {}
    if os.name == "nt":
        extra["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    process = await asyncio.create_subprocess_exec(
        *recorder_argv(binary, root),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        cwd=str(root),
        env=_recorder_env(),
        limit=_MAX_FRAME,
        **extra,
    )
    try:
        process.stdin.write(frame)
        await process.stdin.drain()
        process.stdin.close()
        line = await asyncio.wait_for(process.stdout.readline(), timeout=_READ_TIMEOUT_S)
    except (asyncio.TimeoutError, ValueError, OSError, asyncio.LimitOverrunError) as error:
        process.kill()
        await process.wait()
        raise RecordingFallbackUnavailable("saved recording read did not answer") from error
    try:
        await asyncio.wait_for(process.wait(), timeout=5.0)
    except asyncio.TimeoutError:
        process.kill()
        await process.wait()
    try:
        message = json.loads(line)
    except ValueError as error:
        raise RecordingFallbackUnavailable("saved recording read returned an invalid frame") from error
    if (
        not isinstance(message, dict)
        or message.get("version") != 1
        or message.get("request_id") != "1"
        or type(message.get("ok")) is not bool
    ):
        raise RecordingFallbackUnavailable("saved recording read returned an invalid frame")
    if not message["ok"]:
        code = (message.get("error") or {}).get("code") if isinstance(message.get("error"), dict) else None
        label = code if isinstance(code, str) and code.replace("_", "").isalpha() else "recording_read_failed"
        raise RecordingFallbackUnavailable(f"saved recording read failed: {label}")
    result = message.get("result")
    if not isinstance(result, dict):
        raise RecordingFallbackUnavailable("saved recording read returned no page")
    return result


def _lineage(entry: Any) -> dict | None:
    """Port of the Gateway's activeBranch.extractUserInputLineage."""
    if not isinstance(entry, dict):
        return None
    record = entry.get("record") if isinstance(entry.get("record"), dict) else {}
    payload = record.get("payload") if isinstance(record.get("payload"), dict) else {}
    data = None
    hook = payload.get("event") if isinstance(payload.get("event"), dict) else entry.get("hook")
    if isinstance(hook, dict):
        doc = hook.get("document")
        if isinstance(doc, dict) and doc.get("kind") == "user_input" and isinstance(doc.get("data"), dict):
            data = doc["data"]
    if data is None:
        handoff = payload.get("handoff") if isinstance(payload.get("handoff"), dict) else entry.get("processing")
        prepared = handoff.get("prepared") if isinstance(handoff, dict) else None
        doc = prepared.get("originalDocument") if isinstance(prepared, dict) else None
        if isinstance(doc, dict) and doc.get("kind") == "user_input" and isinstance(doc.get("data"), dict):
            data = doc["data"]
    if data is None:
        envelope = payload.get("envelope") if isinstance(payload.get("envelope"), dict) else {}
        event = envelope.get("event") if isinstance(envelope.get("event"), dict) else {}
        if event.get("kind") == "user_input" and isinstance(event.get("data"), dict):
            data = event["data"]
    if data is None:
        return None

    def text(key: str) -> str | None:
        value = data.get(key)
        return value.strip() if isinstance(value, str) and value.strip() else None

    info = {
        "clientMessageId": text("clientMessageId") or text("client_message_id"),
        "parentUuid": text("parentUuid"),
        "supersedes": text("supersedesClientMessageId"),
    }
    return info if any(info.values()) else None


def prune_superseded_user_inputs(page: dict, successor: Any = None) -> dict:
    """Port of the Gateway's pruneSupersededUserInputs (edited prompts)."""
    records = page.get("records")
    if not isinstance(records, list) or not records:
        return page
    lineages = [_lineage(entry) for entry in records]
    superseded: set[str] = set()
    latest: dict[str, float] = {}
    for index, info in enumerate(lineages):
        if not info:
            continue
        if info["supersedes"]:
            superseded.add(info["supersedes"])
        if info["parentUuid"]:
            latest[info["parentUuid"]] = index
    if successor is not None:
        nxt = _lineage(successor)
        if nxt:
            if nxt["supersedes"]:
                superseded.add(nxt["supersedes"])
            if nxt["parentUuid"]:
                latest[nxt["parentUuid"]] = float("inf")
    if not superseded and not latest:
        return page
    kept = []
    for index, entry in enumerate(records):
        info = lineages[index]
        if info and (
            (info["clientMessageId"] and info["clientMessageId"] in superseded)
            or (info["parentUuid"] and latest.get(info["parentUuid"], index) > index)
        ):
            continue
        kept.append(entry)
    return page if len(kept) == len(records) else {**page, "records": kept}


async def read_recorded_history(
    binding: dict,
    *,
    cursor: str | None,
    direction: str,
    limit: int,
    binary: Path | None = None,
    root: Path | None = None,
) -> dict:
    """One bounded page of the session's recording, projected like Gateway history."""
    if direction not in ("before", "after"):
        raise ValueError("direction must be before or after")
    wire = {"gateway": binding["gateway"], "agentId": binding["agentId"], "sessionId": binding["sessionId"]}
    root = root or discover_hook_root(wire["gateway"])
    if root is None:
        raise RecordingFallbackUnavailable("no saved recording for this Gateway on this computer")
    binary = binary or discover_recorder_binary()
    if binary is None:
        raise RecordingFallbackUnavailable("the recording reader is not installed on this computer")
    query = {"cursor": cursor, "direction": direction, "limit": max(1, min(int(limit), _MAX_LIMIT))}
    raw = await _request_page(binary, root, wire, query)
    successor = None
    last = (raw.get("records") or [None])[-1]
    if direction == "before" and raw.get("has_after") and raw.get("after") and (_lineage(last) or {}).get("parentUuid"):
        try:
            peek = await _request_page(
                binary, root, wire, {"cursor": raw["after"], "direction": "after", "limit": 1}
            )
            successor = (peek.get("records") or [None])[0]
        except RecordingFallbackUnavailable:
            successor = None
    projected = project_history(prune_superseded_user_inputs(raw, successor), wire)
    return {**projected, "history_source": "recording"}
