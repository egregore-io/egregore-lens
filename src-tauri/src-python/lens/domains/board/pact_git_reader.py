"""Unified deterministic PACT git-work reader for live incremental capture and 7-day backfill.

Design invariants (D-87, D-88, D-89):
- Single reader for both live incremental attribution and historical backfill.
- Primary read path uses ``pactree``'s O(batch) paged extension API
  (``handle.extensions(kind="nexus.recording.hook.v1", cursor=..., direction="after", limit=...)``)
  with chunk reassembly for ``nexus.recording.hook.chunk.v1`` (verifying kind, index, byteLength,
  and sha256), falling back to ``handle.traces()`` only for legacy trace-embedded hook files or
  standard ``session.pact`` node-event files.
- Strictly read-only on all ``.pact`` files and recording directories; rejects symlinks.
- Zero LLM calls; 100% deterministic parsing and secret redaction via ``attribution.py``.
- Strictly CPU-capped per pass (wall-clock budget, max files, max records per file, max envelopes)
  so live background scanning never spikes CPU or contends with recording or UI work.
- All persistence flows through Lens's Action Board tables and ``attribution.ingest_event()``.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from lens.appspace import SESSIONS_ROOT
from lens.recording_root import configured_recording_root
from lens.context_artifact_reader import pact_projection as pp
from lens.domains.board import attribution as board_attribution
from lens.stores.board_schema import ensure_board_schema
from lens.stores.scaffold_cache import _connect_ui_cache_db

logger = logging.getLogger(__name__)

HOOK_RECORD_KIND = "nexus.recording.hook.v1"
HOOK_CHUNK_KIND = "nexus.recording.hook.chunk.v1"

DEFAULT_INCREMENTAL_WALL_MS = 150
DEFAULT_INCREMENTAL_MAX_FILES = 8
DEFAULT_INCREMENTAL_MAX_TRACES_PER_FILE = 500
DEFAULT_INCREMENTAL_MAX_ENVELOPES = 40
# Unbounded handle.traces deserializes every historical trace in a.pact
# file at once (~25-30x file size in Python/Rust RAM: a 66 MiB agent.pact spikes
# to ~1.8 GiB RSS + 4.8s CPU). Only fall back to handle.traces() on small legacy
# files when handle.extensions() is unavailable or corrupt.
DEFAULT_MAX_TRACE_FALLBACK_BYTES = 4 * 1024 * 1024  # 4 MiB
DEFAULT_BACKFILL_MAX_TRACE_FALLBACK_BYTES = 16 * 1024 * 1024  # 16 MiB

DEFAULT_BACKFILL_SINCE = "7d"
DEFAULT_BACKFILL_MAX_FILES = 200
DEFAULT_BACKFILL_WALL_MS = 30_000


def _resolve_max_trace_fallback_bytes(override: int | None, default_bytes: int) -> int:
    if override is not None:
        return max(0, int(override))
    raw = os.environ.get("LENS_PACT_MAX_TRACE_FALLBACK_BYTES", "").strip()
    if raw:
        try:
            return max(0, int(raw))
        except ValueError:
            pass
    return default_bytes

_SHELL_TOOL_NAMES = frozenset(
    {
        "shell",
        "run_command",
        "bash",
        "exec_command",
        "shell_command",
        "terminal",
        "cmd",
        "command",
        "execute_command",
    }
)
_ACTIVE_STATUSES = frozenset(
    {
        "in_progress",
        "pending",
        "running",
        "started",
        "queued",
        "streaming",
        "calling",
    }
)
_COMPLETED_STATUSES = frozenset({"completed", "done", "ok", "success", "succeeded"})
_FAILED_STATUSES = frozenset({"failed", "error", "errored", "cancelled", "canceled"})
_EXIT_CODE_TEXT_RE = re.compile(
    r"(?:Command exited with code|Exit code:?|Process exited with code)\s*(-?\d+)",
    re.IGNORECASE,
)
_DURATION_RE = re.compile(r"^\s*(\d+)\s*([smhdw])\s*$", re.IGNORECASE)
_MAX_MANIFEST_BYTES = 1024 * 1024
_MAX_STDOUT_CHARS = 8192
_MAX_CHUNKED_EVENT_BYTES = 16 * 1024 * 1024
_MAX_PENDING_INPUTS = 32
_EXT_FALLBACK_WARN_INTERVAL_S = 300.0
_MAX_EXT_FALLBACK_WARN_ENTRIES = 512
_ext_fallback_warn_lock = threading.Lock()
# Maps (path_key, exc_type_name) -> (last_warn_monotonic, suppressed_count)
_ext_fallback_warn_state: dict[tuple[str, str], tuple[float, int]] = {}


def parse_since_to_ms(since: str | int | float | None, *, now_ms: int | None = None) -> int | None:
    """Parse ``'7d'``, ``'24h'``, ``'all'``, epoch ms/sec, or ISO-8601 into epoch ms cutoff (or None)."""
    if since is None:
        return None
    base_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    if isinstance(since, (int, float)) and not isinstance(since, bool):
        val = float(since)
        if val <= 0:
            return None
        return int(val if val > 1e11 else val * 1000)
    raw = str(since).strip()
    if not raw or raw.lower() in ("all", "none", "0"):
        return None
    m = _DURATION_RE.match(raw)
    if m:
        amount = int(m.group(1))
        unit = m.group(2).lower()
        mult = {"s": 1, "m": 60, "h": 3600, "d": 86400, "w": 7 * 86400}[unit]
        return max(0, base_ms - amount * mult * 1000)
    try:
        iso = raw[:-1] + "+00:00" if raw.endswith(("Z", "z")) else raw
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except ValueError as exc:
        raise ValueError(f"Invalid --since value {raw!r}; use e.g. 7d, 24h, all, or YYYY-MM-DD") from exc


def default_pact_recording_roots() -> list[Path]:
    """Return candidate PACT recording roots (overridable via ``LENS_PACT_RECORDINGS_DIRS``)."""
    home = Path.home()
    nexus_home_env = os.environ.get("NEXUS_HOME")
    nexus_home = Path(nexus_home_env).expanduser() if nexus_home_env and nexus_home_env.strip() else home / ".nexus"
    configured = configured_recording_root(nexus_home)
    if configured is not None:
        return [configured / "hooks", nexus_home / "identities/agents", SESSIONS_ROOT]
    override = os.environ.get("LENS_PACT_RECORDINGS_DIRS")
    if override is not None:
        roots: list[Path] = []
        for part in override.split(os.pathsep):
            clean = part.strip()
            if clean:
                roots.append(Path(clean).expanduser())
        return roots

    candidates = [
        nexus_home / "recordings/hooks",
        home / ".local/share/nexus/recordings-sdk-20261006/hooks",
        nexus_home / "identities/agents",
        SESSIONS_ROOT,
    ]
    out: list[Path] = []
    seen: set[str] = set()
    for p in candidates:
        key = str(p)
        if key not in seen:
            seen.add(key)
            out.append(p)
    return out


def _read_small_json(path: Path) -> dict[str, Any]:
    try:
        if path.is_symlink() or not path.is_file():
            return {}
        if path.stat().st_size > _MAX_MANIFEST_BYTES:
            return {}
        data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _is_safe_pact_file(path: Path) -> bool:
    try:
        if path.is_symlink() or not path.is_file():
            return False
        if path.suffix != ".pact":
            return False
        return path.stat().st_size > 0
    except OSError:
        return False


def discover_pact_recordings(
    roots: list[Path] | None = None,
    *,
    since_ms: int | None = None,
) -> list[dict[str, Any]]:
    """Discover local ``.pact`` recordings strictly read-only, sorted newest-first by mtime."""
    search_roots = roots if roots is not None else default_pact_recording_roots()
    discovered: list[dict[str, Any]] = []
    seen_paths: set[str] = set()

    def _add_candidate(pact_path: Path, meta: dict[str, Any], recording_id: str) -> None:
        if not _is_safe_pact_file(pact_path):
            return
        try:
            st = pact_path.stat()
        except OSError:
            return
        mtime_ms = int(st.st_mtime * 1000)
        if since_ms is not None and mtime_ms < since_ms:
            return
        key = str(pact_path)
        if key in seen_paths:
            return
        seen_paths.add(key)
        discovered.append(
            {
                "pactPath": pact_path,
                "recordingId": recording_id,
                "fileSize": int(st.st_size),
                "mtimeNs": int(st.st_mtime_ns),
                "mtimeMs": mtime_ms,
                "meta": meta,
            }
        )

    for root in search_roots:
        try:
            if not root.exists() or root.is_symlink():
                continue
        except OSError:
            continue

        if root.is_file() and root.suffix == ".pact":
            _add_candidate(root, _read_small_json(root.parent / "manifest.json"), root.stem)
            continue
        if not root.is_dir():
            continue

        try:
            children = sorted(root.iterdir(), key=lambda p: p.name)
        except OSError:
            continue

        for child in children:
            try:
                if child.is_symlink():
                    continue
            except OSError:
                continue

            if child.is_file() and child.suffix == ".pact":
                manifest = _read_small_json(root / "manifest.json") or _read_small_json(root / "meta.json")
                _add_candidate(child, manifest, str(manifest.get("recording_id") or child.stem))
                continue
            if not child.is_dir():
                continue

            # Layout A: nexus_agent_*/manifest.json + pact/agent*.pact (or session.pact)
            manifest_path = child / "manifest.json"
            pact_dir = child / "pact"
            if pact_dir.is_dir() and not pact_dir.is_symlink():
                meta = _read_small_json(manifest_path) if manifest_path.is_file() else _read_small_json(child / "meta.json")
                rec_id = str(meta.get("recording_id") or meta.get("session_id") or child.name)
                try:
                    pact_files = sorted(pact_dir.glob("*.pact"))
                except OSError:
                    pact_files = []
                for pf in pact_files:
                    seg_id = rec_id if pf.name in ("agent.pact", "session.pact") else f"{rec_id}:{pf.stem}"
                    _add_candidate(pf, meta, seg_id)
                continue

            # Layout B: identities/agents/<id>/identity.json + memory/agent*.pact
            mem_dir = child / "memory"
            if mem_dir.is_dir() and not mem_dir.is_symlink():
                ident = _read_small_json(child / "identity.json")
                profile = ident.get("profile") if isinstance(ident.get("profile"), dict) else {}
                meta = {
                    "agent_id": ident.get("id") or child.name,
                    "agent_name": ident.get("name") or profile.get("name") or "",
                    "harness": profile.get("harness") or "",
                    "model": profile.get("model") or "",
                    "recording_id": str(ident.get("id") or child.name),
                }
                try:
                    pact_files = sorted(mem_dir.glob("*.pact"))
                except OSError:
                    pact_files = []
                for pf in pact_files:
                    seg_id = meta["recording_id"] if pf.name == "agent.pact" else f"{meta['recording_id']}:{pf.stem}"
                    _add_candidate(pf, meta, seg_id)

    discovered.sort(key=lambda item: (-item["mtimeNs"], str(item["pactPath"])))
    return discovered


def _load_runtime_provenance_index_conn(conn: Any) -> dict[str, dict[str, str]]:
    """Map durable agent IDs -> ``{agentName, harness, model}`` from ``project_runtime_links``."""
    out: dict[str, dict[str, str]] = {}
    try:
        has_table = (
            conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_runtime_links'"
            ).fetchone()
            is not None
        )
        if not has_table:
            return out
        rows = conn.execute("SELECT target_id, metadata_json FROM project_runtime_links").fetchall()
    except Exception:
        return out
    for target_id, meta_raw in rows:
        tid = str(target_id or "").strip()
        if not tid or not meta_raw:
            continue
        try:
            meta = json.loads(meta_raw)
        except ValueError:
            continue
        if not isinstance(meta, dict):
            continue
        entry: dict[str, str] = {}
        label = str(meta.get("label") or meta.get("name") or "").strip()
        harness = str(meta.get("harness") or "").strip()
        model = str(meta.get("model") or "").strip()
        if label:
            entry["agentName"] = label
        if harness:
            entry["harness"] = harness
        if model:
            entry["model"] = model
        if entry:
            out.setdefault(tid, {}).update(entry)
    return out


def _flatten_output_and_exit_code(
    raw_output: Any,
    raw_content: Any,
    status: str,
) -> tuple[str, int]:
    """Extract bounded stdout text and integer exit code from hook/ACP tool outputs."""
    exit_code: int | None = None
    chunks: list[str] = []

    def _visit(val: Any) -> None:
        nonlocal exit_code
        if val is None:
            return
        if isinstance(val, str):
            if val:
                chunks.append(val)
            return
        if isinstance(val, dict):
            for code_key in ("exit_code", "exitCode", "code"):
                if code_key in val and isinstance(val[code_key], int) and not isinstance(val[code_key], bool):
                    if exit_code is None:
                        exit_code = int(val[code_key])
            for text_key in ("output", "stdout", "text", "result", "content"):
                if text_key in val and val[text_key] is not None:
                    _visit(val[text_key])
            return
        if isinstance(val, list):
            for item in val[:32]:
                _visit(item)

    _visit(raw_output)
    if not chunks:
        _visit(raw_content)

    text = "\n".join(c for c in chunks if c)
    if len(text) > _MAX_STDOUT_CHARS:
        text = text[:_MAX_STDOUT_CHARS]

    if exit_code is None and text:
        m = _EXIT_CODE_TEXT_RE.search(text)
        if m:
            try:
                exit_code = int(m.group(1))
            except ValueError:
                pass
    if exit_code is None:
        exit_code = 1 if status in _FAILED_STATUSES else 0
    return text, exit_code


def _extract_command_and_cwd(raw_input: Any, default_cwd: str = "") -> tuple[str, str]:
    if isinstance(raw_input, str):
        return raw_input.strip(), default_cwd
    if not isinstance(raw_input, dict):
        return "", default_cwd
    cmd = ""
    for key in ("CommandLine", "command", "cmd", "script"):
        val = raw_input.get(key)
        if isinstance(val, str) and val.strip():
            cmd = val.strip()
            break
    cwd = default_cwd
    for key in ("cwd", "workdir", "working_directory", "Cwd", "dir"):
        val = raw_input.get(key)
        if isinstance(val, str) and val.strip():
            cwd = val.strip()
            break
    return cmd, cwd


def _coerce_ts_ms(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        v = float(value)
        if v <= 0:
            return None
        return int(v if v > 1e11 else v * 1000)
    if isinstance(value, str) and value.strip():
        try:
            iso = value.strip()
            if iso.endswith(("Z", "z")):
                iso = iso[:-1] + "+00:00"
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return int(dt.timestamp() * 1000)
        except ValueError:
            pass
    return None


def decode_hook_record_event(
    record: dict[str, Any],
    *,
    handle: Any | None = None,
) -> dict[str, Any] | None:
    """Decode one ``nexus.recording.hook.v1`` record's ``event`` payload.

    Supports both inline ``payload.event`` rows and chunked ``nexus.recording.hook.chunk.v1``
    manifests (verifying chunk ``kind``, ``index``, ``byteLength``, and ``sha256``).
    """
    payload = record.get("payload") if isinstance(record.get("payload"), dict) else None
    if payload is None:
        return None
    inline_event = payload.get("event")
    if isinstance(inline_event, dict):
        return inline_event

    chunk_ids = payload.get("chunkIds")
    if not isinstance(chunk_ids, list) or not chunk_ids:
        return None
    expected_len = payload.get("byteLength")
    expected_sha = payload.get("sha256")
    if (
        not isinstance(expected_len, int)
        or isinstance(expected_len, bool)
        or expected_len < 0
        or expected_len > _MAX_CHUNKED_EVENT_BYTES
        or not isinstance(expected_sha, str)
        or not expected_sha.strip()
    ):
        return None
    if handle is None or not callable(getattr(handle, "extension", None)):
        return None

    parts: list[str] = []
    total_chars = 0
    for idx, raw_chunk_id in enumerate(chunk_ids):
        if not isinstance(raw_chunk_id, str) or not raw_chunk_id.strip():
            return None
        try:
            chunk_row = handle.extension(raw_chunk_id)
        except Exception:
            logger.debug("[pact-git-reader] failed fetching hook chunk %s", raw_chunk_id, exc_info=True)
            return None
        if not isinstance(chunk_row, dict):
            return None
        chunk_rec = chunk_row.get("record") if isinstance(chunk_row.get("record"), dict) else chunk_row
        if chunk_rec.get("kind") != HOOK_CHUNK_KIND:
            return None
        chunk_payload = chunk_rec.get("payload") if isinstance(chunk_rec.get("payload"), dict) else None
        if chunk_payload is None:
            return None
        if chunk_payload.get("index") != idx:
            return None
        chunk_data = chunk_payload.get("data")
        if not isinstance(chunk_data, str):
            return None
        total_chars += len(chunk_data)
        if total_chars > _MAX_CHUNKED_EVENT_BYTES:
            return None
        parts.append(chunk_data)

    raw_bytes = "".join(parts).encode("utf-8")
    if len(raw_bytes) != expected_len:
        logger.debug(
            "[pact-git-reader] hook chunk byteLength mismatch: expected=%d actual=%d",
            expected_len,
            len(raw_bytes),
        )
        return None
    actual_sha = hashlib.sha256(raw_bytes).hexdigest()
    if actual_sha != expected_sha.strip().lower():
        logger.debug("[pact-git-reader] hook chunk sha256 mismatch")
        return None
    try:
        decoded = json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    return decoded if isinstance(decoded, dict) else None


def _redact_preserving_newlines(text: str) -> str:
    """Redact secrets while preserving newlines for multiline shell chains and heredocs."""
    if not text:
        return ""
    cleaned = board_attribution._PEM_BLOCK_RE.sub("[REDACTED_PEM]", text)
    return "\n".join(board_attribution.redact_secrets(line) for line in cleaned.splitlines())


def _trim_pending_inputs(pending: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    if len(pending) <= _MAX_PENDING_INPUTS:
        return pending
    keys = list(pending.keys())[-_MAX_PENDING_INPUTS:]
    return {k: pending[k] for k in keys}


def _extract_envelope_from_hook_record(
    record: dict[str, Any],
    *,
    recording_id: str,
    rec_meta: dict[str, Any],
    prov_index: dict[str, dict[str, str]],
    pending: dict[str, dict[str, Any]],
    fallback_ts_ms: int,
    since_ms: int | None = None,
    handle: Any | None = None,
    fallback_key: str = "ext",
) -> dict[str, Any] | None:
    """Process one ``nexus.recording.hook.v1`` record, updating ``pending`` and returning a git envelope if terminal."""
    if not isinstance(record, dict) or record.get("kind") != HOOK_RECORD_KIND:
        return None
    payload = record.get("payload") if isinstance(record.get("payload"), dict) else {}
    event = decode_hook_record_event(record, handle=handle)
    if not isinstance(event, dict):
        return None
    doc = event.get("document") if isinstance(event.get("document"), dict) else {}
    if doc.get("kind") != "tool_call":
        return None
    data = doc.get("data") if isinstance(doc.get("data"), dict) else {}

    tool_id = str(data.get("id") or "").strip()
    raw_tool = str(data.get("tool") or data.get("name") or "").strip()
    status = str(data.get("status") or "").strip().lower()
    raw_input = data.get("input")
    default_cwd = str(rec_meta.get("cwd") or "").strip()

    # Cache compact, redacted command/cwd on active/in-progress records so split completed rows join cleanly.
    if tool_id and raw_input is not None:
        in_cmd, in_cwd = _extract_command_and_cwd(raw_input, default_cwd=default_cwd)
        if in_cmd:
            pending[tool_id] = {
                "tool": raw_tool or (pending.get(tool_id) or {}).get("tool") or "",
                "command": _redact_preserving_newlines(in_cmd),
                "cwd": board_attribution.redact_secrets(in_cwd, max_len=board_attribution.MAX_COMMAND_CHARS),
            }
            if len(pending) > _MAX_PENDING_INPUTS:
                oldest = next(iter(pending))
                pending.pop(oldest, None)

    # Finding #3: NEVER emit while status is an active/non-terminal state (even if output == "").
    if status in _ACTIVE_STATUSES:
        return None

    cached = pending.get(tool_id) if tool_id else None
    eff_tool = (raw_tool or (cached.get("tool") if cached else "") or "").strip()
    if raw_input is not None:
        command, cwd = _extract_command_and_cwd(raw_input, default_cwd=default_cwd)
    elif cached is not None:
        command = str(cached.get("command") or "")
        cwd = str(cached.get("cwd") or default_cwd)
    else:
        command, cwd = "", default_cwd

    stdout_text, exit_code = _flatten_output_and_exit_code(
        data.get("output"), data.get("content"), status
    )
    is_terminal = status in _COMPLETED_STATUSES or status in _FAILED_STATUSES
    if not is_terminal and not stdout_text.strip():
        return None
    if tool_id and tool_id in pending:
        pending.pop(tool_id, None)

    if eff_tool and eff_tool.lower() not in _SHELL_TOOL_NAMES:
        return None
    if not command or "git" not in command:
        return None
    if not board_attribution.parse_git_commands(command, stdout=stdout_text, cwd=cwd):
        return None

    binding = (
        event.get("binding")
        if isinstance(event.get("binding"), dict)
        else payload.get("binding")
        if isinstance(payload.get("binding"), dict)
        else {}
    )
    default_agent_id = str(rec_meta.get("agent_id") or rec_meta.get("agentId") or "").strip()
    default_agent_name = str(rec_meta.get("agent_name") or rec_meta.get("agentName") or "").strip()
    default_harness = str(rec_meta.get("harness") or "").strip()
    default_model = str(rec_meta.get("model") or "").strip()
    default_session_id = str(rec_meta.get("session_id") or rec_meta.get("sessionId") or "").strip()

    agent_id = str(binding.get("agentId") or default_agent_id).strip()
    session_id = str(binding.get("sessionId") or default_session_id).strip()
    rt_prov = prov_index.get(agent_id) or {}
    agent_name = str(
        binding.get("agentName")
        or event.get("agentName")
        or default_agent_name
        or rt_prov.get("agentName")
        or ""
    ).strip()
    harness = str(
        binding.get("harness")
        or event.get("harness")
        or data.get("harness")
        or default_harness
        or rt_prov.get("harness")
        or ""
    ).strip()
    model = str(
        binding.get("model")
        or event.get("model")
        or data.get("model")
        or default_model
        or rt_prov.get("model")
        or ""
    ).strip()

    ev_ts = (
        _coerce_ts_ms(data.get("timestampMs") or data.get("timestamp"))
        or _coerce_ts_ms(event.get("timestampMs") or event.get("ts"))
        or _coerce_ts_ms(payload.get("timestampMs") or payload.get("ts"))
        or fallback_ts_ms
    )
    if since_ms is not None and ev_ts < since_ms:
        return None

    rec_key = tool_id or str(record.get("record_id") or fallback_key)
    return {
        "schemaVersion": 1,
        "idempotencyKey": f"pact:{recording_id}:{rec_key}",
        "timestampMs": ev_ts,
        "source": "pact.recording",
        "agentId": agent_id,
        "agentName": agent_name,
        "sessionId": session_id,
        "harness": harness or None,
        "model": model or None,
        "cwd": cwd,
        "kind": "cmd.exec",
        "exitCode": exit_code,
        "payload": {
            "command": command,
            "stdout": stdout_text,
        },
    }


def _row_cursor(row: dict[str, Any]) -> dict[str, Any] | None:
    rec = row.get("record") if isinstance(row.get("record"), dict) else {}
    rev = row.get("revision")
    ordinal = row.get("ordinal")
    rec_id = rec.get("record_id")
    if isinstance(rev, int) and isinstance(ordinal, int) and isinstance(rec_id, str) and rec_id:
        return {"revision": rev, "ordinal": ordinal, "record_id": rec_id}
    return None


def _seed_pending_inputs_from_traces(
    traces: list[dict[str, Any]],
    *,
    handle: Any | None = None,
) -> dict[str, dict[str, Any]]:
    """Pre-seed ``pending_inputs`` from a bounded trace lookback window."""
    pending: dict[str, dict[str, Any]] = {}
    for trace in traces:
        if not isinstance(trace, dict):
            continue
        aux = trace.get("aux") if isinstance(trace.get("aux"), dict) else {}
        exts = aux.get("pact.extensions") if isinstance(aux.get("pact.extensions"), list) else []
        for ext in exts:
            if not isinstance(ext, dict) or ext.get("kind") != HOOK_RECORD_KIND:
                continue
            event = decode_hook_record_event(ext, handle=handle)
            if not isinstance(event, dict):
                continue
            doc = event.get("document") if isinstance(event.get("document"), dict) else {}
            if doc.get("kind") != "tool_call":
                continue
            data = doc.get("data") if isinstance(doc.get("data"), dict) else {}
            tool_id = str(data.get("id") or "").strip()
            if not tool_id:
                continue
            status = str(data.get("status") or "").strip().lower()
            raw_input = data.get("input")
            raw_tool = str(data.get("tool") or data.get("name") or "").strip()
            if raw_input is not None:
                in_cmd, in_cwd = _extract_command_and_cwd(raw_input)
                if in_cmd:
                    pending[tool_id] = {
                        "tool": raw_tool or (pending.get(tool_id) or {}).get("tool") or "",
                        "command": _redact_preserving_newlines(in_cmd),
                        "cwd": board_attribution.redact_secrets(in_cwd, max_len=board_attribution.MAX_COMMAND_CHARS),
                    }
            if status in _COMPLETED_STATUSES or status in _FAILED_STATUSES:
                pending.pop(tool_id, None)
    return _trim_pending_inputs(pending)


def extract_git_envelopes_from_traces(
    traces: list[dict[str, Any]],
    *,
    recording_id: str,
    meta: dict[str, Any] | None = None,
    fallback_ts_ms: int | None = None,
    runtime_provenance: dict[str, dict[str, str]] | None = None,
    pending_inputs: dict[str, dict[str, Any]] | None = None,
    since_ms: int | None = None,
    start_trace_index: int = 0,
    handle: Any | None = None,
) -> list[dict[str, Any]]:
    """Extract normalized §10.2 git ``cmd.exec`` envelopes from legacy trace-embedded PACT hook rows."""
    rec_meta = meta or {}
    prov_index = runtime_provenance or {}
    pending = pending_inputs if pending_inputs is not None else {}
    base_ts_ms = int(fallback_ts_ms) if fallback_ts_ms is not None else int(time.time() * 1000)

    envelopes: list[dict[str, Any]] = []
    for rel_idx, trace in enumerate(traces):
        if not isinstance(trace, dict):
            continue
        aux = trace.get("aux") if isinstance(trace.get("aux"), dict) else {}
        exts = aux.get("pact.extensions") if isinstance(aux.get("pact.extensions"), list) else []
        trace_ts = (
            _coerce_ts_ms(trace.get("timestamp"))
            or _coerce_ts_ms(trace.get("created_at"))
            or _coerce_ts_ms((trace.get("commit") or {}).get("timestamp") if isinstance(trace.get("commit"), dict) else None)
        )
        for ext in exts:
            if isinstance(ext, dict) and ext.get("kind") == "pactree.append.receipt.v1":
                rp = ext.get("payload") if isinstance(ext.get("payload"), dict) else {}
                rts = _coerce_ts_ms(rp.get("recorded_at_ms") or rp.get("timestamp_ms") or rp.get("created_at"))
                if rts is not None:
                    trace_ts = rts
                    break

        for ext_idx, ext in enumerate(exts):
            env = _extract_envelope_from_hook_record(
                ext,
                recording_id=recording_id,
                rec_meta=rec_meta,
                prov_index=prov_index,
                pending=pending,
                fallback_ts_ms=trace_ts or base_ts_ms,
                since_ms=since_ms,
                handle=handle,
                fallback_key=f"ext{ext_idx}",
            )
            if env is not None:
                env["_traceIndex"] = start_trace_index + rel_idx
                envelopes.append(env)
    return envelopes


def extract_git_envelopes_from_tool_rows(
    tool_rows: list[dict[str, Any]],
    *,
    recording_id: str,
    meta: dict[str, Any] | None = None,
    runtime_provenance: dict[str, dict[str, str]] | None = None,
    since_ms: int | None = None,
) -> list[dict[str, Any]]:
    """Extract §10.2 git envelopes from ``pact_projection.trace_tool_rows_from_pact_file`` rows."""
    rec_meta = meta or {}
    prov_index = runtime_provenance or {}
    agent_id = str(rec_meta.get("agent_id") or rec_meta.get("agentId") or "").strip()
    rt_prov = prov_index.get(agent_id) or {}
    agent_name = str(rec_meta.get("agent_name") or rec_meta.get("agentName") or rt_prov.get("agentName") or "").strip()
    harness = str(rec_meta.get("harness") or rt_prov.get("harness") or "").strip()
    model = str(rec_meta.get("model") or rt_prov.get("model") or "").strip()
    session_id = str(rec_meta.get("session_id") or rec_meta.get("sessionId") or recording_id).strip()
    default_cwd = str(rec_meta.get("cwd") or "").strip()

    envelopes: list[dict[str, Any]] = []
    for row in tool_rows:
        if not isinstance(row, dict):
            continue
        status = str(row.get("status") or "").strip().lower()
        if status in _ACTIVE_STATUSES:
            continue
        name = str(row.get("name") or "").strip()
        if name and name.lower() not in _SHELL_TOOL_NAMES:
            continue
        command, cwd = _extract_command_and_cwd(row.get("params"), default_cwd=default_cwd)
        if not command or "git" not in command:
            continue
        stdout_text, exit_code = _flatten_output_and_exit_code(row.get("result"), row.get("error"), status)
        if not board_attribution.parse_git_commands(command, stdout=stdout_text, cwd=cwd):
            continue
        ev_ts = _coerce_ts_ms(row.get("timestamp")) or int(time.time() * 1000)
        if since_ms is not None and ev_ts < since_ms:
            continue
        row_key = str(row.get("toolCallId") or row.get("pactNodeId") or row.get("id") or "")
        if not row_key:
            continue
        envelopes.append(
            {
                "schemaVersion": 1,
                "idempotencyKey": f"pact:{recording_id}:{row_key}",
                "timestampMs": ev_ts,
                "source": "pact.recording",
                "agentId": agent_id,
                "agentName": agent_name,
                "sessionId": session_id,
                "harness": harness or None,
                "model": model or None,
                "cwd": cwd,
                "kind": "cmd.exec",
                "exitCode": exit_code,
                "payload": {
                    "command": command,
                    "stdout": stdout_text,
                },
            }
        )
    return envelopes


def _log_extensions_fallback_warning(
    exc: Exception,
    *,
    pact_path: Path | str | None = None,
    now_monotonic: float | None = None,
) -> bool:
    """Log ``handle.extensions()`` failure at WARNING with per-file rate limiting.

    Returns ``True`` when a warning was emitted, ``False`` when rate-limited.
    """
    now = time.monotonic() if now_monotonic is None else float(now_monotonic)
    path_label = str(pact_path) if pact_path is not None else "<unknown>"
    key = (path_label, type(exc).__name__)
    with _ext_fallback_warn_lock:
        prev = _ext_fallback_warn_state.get(key)
        if prev is not None and (now - prev[0]) < _EXT_FALLBACK_WARN_INTERVAL_S:
            _ext_fallback_warn_state[key] = (prev[0], prev[1] + 1)
            logger.debug(
                "[pact-git-reader] handle.extensions unavailable/corrupt (rate-limited) path=%s: %s: %s",
                path_label,
                type(exc).__name__,
                exc,
            )
            return False
        suppressed = prev[1] if prev is not None else 0
        if len(_ext_fallback_warn_state) >= _MAX_EXT_FALLBACK_WARN_ENTRIES and key not in _ext_fallback_warn_state:
            oldest_key = min(_ext_fallback_warn_state, key=lambda k: _ext_fallback_warn_state[k][0])
            _ext_fallback_warn_state.pop(oldest_key, None)
        _ext_fallback_warn_state[key] = (now, 0)
    if suppressed > 0:
        logger.warning(
            "[pact-git-reader] handle.extensions unavailable/corrupt, falling back to traces() path=%s (%d suppressed): %s: %s",
            path_label,
            suppressed,
            type(exc).__name__,
            exc,
        )
    else:
        logger.warning(
            "[pact-git-reader] handle.extensions unavailable/corrupt, falling back to traces() path=%s: %s: %s",
            path_label,
            type(exc).__name__,
            exc,
        )
    return True


def _try_read_hook_extensions_page(
    handle: Any,
    *,
    cursor: dict[str, Any] | None,
    limit: int,
    pact_path: Path | str | None = None,
) -> tuple[bool, list[dict[str, Any]], bool, dict[str, Any] | None]:
    """Read one O(batch) page of ``nexus.recording.hook.v1`` extension rows.

    Returns ``(supported_and_ok, rows, has_after, after_cursor)``.
    """
    ext_fn = getattr(handle, "extensions", None)
    if not callable(ext_fn):
        return False, [], False, None
    kwargs: dict[str, Any] = {
        "kind": HOOK_RECORD_KIND,
        "direction": "after",
        "limit": max(1, int(limit)),
    }
    if cursor is not None:
        kwargs["cursor"] = cursor
    try:
        page = ext_fn(**kwargs)
    except Exception as exc:
        _log_extensions_fallback_warning(exc, pact_path=pact_path)
        return False, [], False, None
    if not isinstance(page, dict):
        return False, [], False, None
    raw_rows = page.get("rows")
    rows = [r for r in raw_rows if isinstance(r, dict)] if isinstance(raw_rows, list) else []
    has_after = bool(page.get("has_after"))
    after_cursor = page.get("after_cursor") if isinstance(page.get("after_cursor"), dict) else None
    return True, rows, has_after, after_cursor


def _load_cursor_conn(conn: Any, pact_path: str) -> dict[str, Any] | None:
    row = conn.execute(
        """
        SELECT file_size, mtime_ns, last_trace_index, last_revision, ext_cursor_json, pending_inputs_json
        FROM board_pact_git_cursors
        WHERE pact_path = ?
        """,
        (pact_path,),
    ).fetchone()
    if row is None:
        return None
    ext_cursor = None
    if row[4]:
        try:
            parsed = json.loads(row[4])
            if isinstance(parsed, dict):
                ext_cursor = parsed
        except ValueError:
            ext_cursor = None
    pending_inputs: dict[str, dict[str, Any]] = {}
    if row[5]:
        try:
            parsed_p = json.loads(row[5])
            if isinstance(parsed_p, dict):
                pending_inputs = parsed_p
        except ValueError:
            pending_inputs = {}
    return {
        "fileSize": int(row[0]),
        "mtimeNs": int(row[1]),
        "lastTraceIndex": int(row[2]),
        "lastRevision": int(row[3]),
        "extCursor": ext_cursor,
        "pendingInputs": pending_inputs,
    }


def _save_cursor_conn(
    conn: Any,
    *,
    pact_path: str,
    file_size: int,
    mtime_ns: int,
    last_trace_index: int,
    last_revision: int,
    ext_cursor: dict[str, Any] | None,
    pending_inputs: dict[str, dict[str, Any]],
    now_ms: int,
) -> None:
    trimmed_pending = _trim_pending_inputs(pending_inputs)
    conn.execute(
        """
        INSERT INTO board_pact_git_cursors
        (pact_path, file_size, mtime_ns, last_trace_index, last_revision, ext_cursor_json, pending_inputs_json, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pact_path) DO UPDATE SET
            file_size = excluded.file_size,
            mtime_ns = excluded.mtime_ns,
            last_trace_index = excluded.last_trace_index,
            last_revision = excluded.last_revision,
            ext_cursor_json = excluded.ext_cursor_json,
            pending_inputs_json = excluded.pending_inputs_json,
            updated_at_ms = excluded.updated_at_ms
        """,
        (
            pact_path,
            int(file_size),
            int(mtime_ns),
            int(last_trace_index),
            int(last_revision),
            json.dumps(ext_cursor, ensure_ascii=False) if ext_cursor is not None else None,
            json.dumps(trimmed_pending, ensure_ascii=False),
            int(now_ms),
        ),
    )


def scan_pact_git_incremental(
    *,
    roots: list[Path] | None = None,
    max_wall_ms: int = DEFAULT_INCREMENTAL_WALL_MS,
    max_files: int = DEFAULT_INCREMENTAL_MAX_FILES,
    max_traces_per_file: int = DEFAULT_INCREMENTAL_MAX_TRACES_PER_FILE,
    max_envelopes: int = DEFAULT_INCREMENTAL_MAX_ENVELOPES,
    max_trace_fallback_bytes: int | None = None,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Low-priority, strictly CPU-capped incremental PACT scan for live git attribution (D-87).

    Uses O(batch) ``handle.extensions(kind="nexus.recording.hook.v1", cursor=..., direction="after")``
    paging as the primary path and falls back to ``handle.traces()`` only for small legacy
    trace-embedded hook recordings or standard ``session.pact`` node-event files within
    ``max_trace_fallback_bytes``.
    """
    if os.environ.get("LENS_PACT_GIT_SCAN_DISABLED") == "1" and roots is None:
        return {
            "filesChecked": 0,
            "filesOpened": 0,
            "envelopesIngested": 0,
            "attributed": 0,
            "skippedOversizedTraceFallback": 0,
            "budgetExceeded": False,
        }

    ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    deadline = time.monotonic() + (max(1, int(max_wall_ms)) / 1000.0)
    trace_fallback_cap = _resolve_max_trace_fallback_bytes(
        max_trace_fallback_bytes, DEFAULT_MAX_TRACE_FALLBACK_BYTES
    )
    candidates = discover_pact_recordings(roots)

    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        runtime_prov = _load_runtime_provenance_index_conn(conn)
        cursors: dict[str, dict[str, Any] | None] = {
            str(c["pactPath"]): _load_cursor_conn(conn, str(c["pactPath"]))
            for c in candidates
        }
    finally:
        conn.close()

    files_checked = 0
    files_opened = 0
    envelopes_ingested = 0
    attributed = 0
    skipped_oversized_trace_fallback = 0
    budget_exceeded = False

    for cand in candidates:
        if time.monotonic() >= deadline or files_opened >= max_files or envelopes_ingested >= max_envelopes:
            budget_exceeded = True
            break
        files_checked += 1
        path_str = str(cand["pactPath"])
        cur = cursors.get(path_str)
        if cur is not None and cur["fileSize"] == cand["fileSize"] and cur["mtimeNs"] == cand["mtimeNs"]:
            continue

        # Detect file truncation/rotation -> reset cursors cleanly (idempotency keys prevent dupes)
        truncated = cur is not None and cand["fileSize"] < cur["fileSize"]
        ext_cursor: dict[str, Any] | None = None if (cur is None or truncated) else cur["extCursor"]
        pending_inputs: dict[str, dict[str, Any]] = (
            {} if (cur is None or truncated) else dict(cur["pendingInputs"])
        )
        start_idx = 0 if (cur is None or truncated) else cur["lastTraceIndex"]
        last_rev = 0 if (cur is None or truncated) else cur["lastRevision"]

        files_opened += 1
        handle = pp._open_read_handle(cand["pactPath"])
        if handle is None:
            continue

        hit_env_cap = False
        reached_eof = True
        saved_ext_cursor = ext_cursor
        saved_idx = start_idx
        saved_rev = last_rev

        try:
            ext_ok, ext_rows, has_after, after_cursor = _try_read_hook_extensions_page(
                handle,
                cursor=ext_cursor,
                limit=max_traces_per_file,
                pact_path=cand["pactPath"],
            )
            use_ext_path = ext_ok and (bool(ext_rows) or ext_cursor is not None)

            if use_ext_path:
                # Primary O(batch) paged extension path (Finding #1 & #2)
                for row_idx, row in enumerate(ext_rows):
                    if envelopes_ingested >= max_envelopes or time.monotonic() >= deadline:
                        hit_env_cap = True
                        budget_exceeded = True
                        break
                    rec = row.get("record") if isinstance(row.get("record"), dict) else {}
                    env = _extract_envelope_from_hook_record(
                        rec,
                        recording_id=cand["recordingId"],
                        rec_meta=cand["meta"],
                        prov_index=runtime_prov,
                        pending=pending_inputs,
                        fallback_ts_ms=cand["mtimeMs"],
                        handle=handle,
                        fallback_key=f"row{row_idx}",
                    )
                    if env is not None:
                        res = board_attribution.ingest_event(env)
                        envelopes_ingested += 1
                        if res.get("attributed"):
                            attributed += 1
                    rc = _row_cursor(row)
                    if rc is not None:
                        saved_ext_cursor = rc
                        saved_rev = max(saved_rev, int(rc["revision"]))
                if not hit_env_cap and after_cursor is not None:
                    saved_ext_cursor = after_cursor
                    if isinstance(after_cursor.get("revision"), int):
                        saved_rev = max(saved_rev, int(after_cursor["revision"]))
                reached_eof = (not hit_env_cap) and (not has_after)
            elif cand["fileSize"] > trace_fallback_cap:
                # Refuse unbounded handle.traces on large files when paged
                # handle.extensions() is unavailable/corrupt; record cursor size/mtime
                # so the scheduler does not re-open the same unchanged file every tick.
                skipped_oversized_trace_fallback += 1
                logger.debug(
                    "[pact-git-reader] skipping unbounded traces() fallback on %s (%d bytes > %d cap)",
                    cand["pactPath"],
                    cand["fileSize"],
                    trace_fallback_cap,
                )
                reached_eof = True
            else:
                # Fallback path for small legacy trace-embedded hook files or standard session.pact node files
                traces_fn = getattr(handle, "traces", None)
                all_traces = traces_fn() if callable(traces_fn) else []
                if not isinstance(all_traces, list):
                    all_traces = []
                total_traces = len(all_traces)
                eff_start = 0 if start_idx > total_traces else max(0, start_idx)
                eff_end = min(total_traces, eff_start + max(1, max_traces_per_file))
                sliced = [t for t in all_traces[eff_start:eff_end] if isinstance(t, dict)]
                if eff_start > 0 and not pending_inputs:
                    pending_inputs.update(
                        _seed_pending_inputs_from_traces(
                            all_traces[max(0, eff_start - 32) : eff_start],
                            handle=handle,
                        )
                    )
                for t in reversed(sliced):
                    commit = t.get("commit") if isinstance(t.get("commit"), dict) else {}
                    pact_ref = commit.get("pact_ref") if isinstance(commit.get("pact_ref"), dict) else {}
                    if isinstance(pact_ref.get("revision"), int):
                        saved_rev = max(saved_rev, int(pact_ref["revision"]))
                        break

                envelopes = extract_git_envelopes_from_traces(
                    sliced,
                    recording_id=cand["recordingId"],
                    meta=cand["meta"],
                    fallback_ts_ms=cand["mtimeMs"],
                    runtime_provenance=runtime_prov,
                    pending_inputs=pending_inputs,
                    start_trace_index=eff_start,
                    handle=handle,
                )
                has_node_events = any(
                    isinstance((t.get("aux") or {}).get("events"), list) and bool((t.get("aux") or {}).get("events"))
                    for t in sliced
                )
                if has_node_events:
                    tool_rows = pp.trace_tool_rows_from_pact_file(cand["pactPath"], row_source="pact_git")
                    envelopes.extend(
                        extract_git_envelopes_from_tool_rows(
                            tool_rows,
                            recording_id=cand["recordingId"],
                            meta=cand["meta"],
                            runtime_provenance=runtime_prov,
                        )
                    )

                last_completed_trace_idx = eff_start
                for env in envelopes:
                    if envelopes_ingested >= max_envelopes or time.monotonic() >= deadline:
                        hit_env_cap = True
                        budget_exceeded = True
                        break
                    trace_idx = env.pop("_traceIndex", None)
                    res = board_attribution.ingest_event(env)
                    if not res.get("deduped"):
                        envelopes_ingested += 1
                    if isinstance(trace_idx, int):
                        last_completed_trace_idx = max(last_completed_trace_idx, trace_idx + 1)
                    if res.get("attributed") and not res.get("deduped"):
                        attributed += 1

                saved_idx = eff_end if not hit_env_cap else max(eff_start, last_completed_trace_idx)
                reached_eof = (not hit_env_cap) and (eff_end >= total_traces)
        except Exception as exc:
            if pp.is_pact_integrity_error(exc):
                logger.debug("[pact-git-reader] skipping damaged pact file %s: %s", cand["pactPath"], exc)
            else:
                logger.debug("[pact-git-reader] failed reading pact file %s: %s", cand["pactPath"], exc)
            continue
        finally:
            pp._close_pact_read_handle(handle)

        saved_size = cand["fileSize"] if reached_eof else (cur["fileSize"] if (cur and not truncated) else 0)
        saved_mtime = cand["mtimeNs"] if reached_eof else (cur["mtimeNs"] if (cur and not truncated) else 0)

        conn = _connect_ui_cache_db()
        try:
            ensure_board_schema(conn)
            conn.execute("BEGIN IMMEDIATE")
            _save_cursor_conn(
                conn,
                pact_path=path_str,
                file_size=saved_size,
                mtime_ns=saved_mtime,
                last_trace_index=saved_idx,
                last_revision=saved_rev,
                ext_cursor=saved_ext_cursor,
                pending_inputs=pending_inputs,
                now_ms=ts_ms,
            )
            conn.commit()
        finally:
            conn.close()

    return {
        "filesChecked": files_checked,
        "filesOpened": files_opened,
        "envelopesIngested": envelopes_ingested,
        "attributed": attributed,
        "skippedOversizedTraceFallback": skipped_oversized_trace_fallback,
        "budgetExceeded": budget_exceeded,
    }


def _collect_all_git_envelopes_for_backfill(
    cand: dict[str, Any],
    *,
    runtime_prov: dict[str, dict[str, str]],
    since_ms: int | None,
    deadline: float,
    max_trace_fallback_bytes: int | None = None,
) -> tuple[list[dict[str, Any]], bool]:
    """Read all git envelopes from one ``.pact`` file for backfill using paged extensions first."""
    handle = pp._open_read_handle(cand["pactPath"])
    if handle is None:
        return [], False

    envelopes: list[dict[str, Any]] = []
    budget_hit = False
    pending: dict[str, dict[str, Any]] = {}
    try:
        ext_cursor: dict[str, Any] | None = None
        used_ext = False
        while True:
            if time.monotonic() >= deadline:
                budget_hit = True
                break
            ext_ok, ext_rows, has_after, after_cursor = _try_read_hook_extensions_page(
                handle,
                cursor=ext_cursor,
                limit=500,
                pact_path=cand["pactPath"],
            )
            if not ext_ok:
                break
            if ext_rows:
                used_ext = True
                for row_idx, row in enumerate(ext_rows):
                    rec = row.get("record") if isinstance(row.get("record"), dict) else {}
                    env = _extract_envelope_from_hook_record(
                        rec,
                        recording_id=cand["recordingId"],
                        rec_meta=cand["meta"],
                        prov_index=runtime_prov,
                        pending=pending,
                        fallback_ts_ms=cand["mtimeMs"],
                        since_ms=since_ms,
                        handle=handle,
                        fallback_key=f"bf{row_idx}",
                    )
                    if env is not None:
                        envelopes.append(env)
            if not has_after or after_cursor is None or after_cursor == ext_cursor:
                break
            ext_cursor = after_cursor

        trace_fallback_cap = _resolve_max_trace_fallback_bytes(
            max_trace_fallback_bytes, DEFAULT_BACKFILL_MAX_TRACE_FALLBACK_BYTES
        )
        if not used_ext and not budget_hit:
            if cand["fileSize"] > trace_fallback_cap:
                logger.debug(
                    "[pact-git-reader] backfill skipping unbounded traces() fallback on %s (%d bytes > %d cap)",
                    cand["pactPath"],
                    cand["fileSize"],
                    trace_fallback_cap,
                )
            else:
                traces_fn = getattr(handle, "traces", None)
                all_traces = traces_fn() if callable(traces_fn) else []
                if isinstance(all_traces, list) and all_traces:
                    envelopes.extend(
                        extract_git_envelopes_from_traces(
                            [t for t in all_traces if isinstance(t, dict)],
                            recording_id=cand["recordingId"],
                            meta=cand["meta"],
                            fallback_ts_ms=cand["mtimeMs"],
                            runtime_provenance=runtime_prov,
                            pending_inputs=pending,
                            since_ms=since_ms,
                            handle=handle,
                        )
                    )
                    has_node_events = any(
                        isinstance(t, dict)
                        and isinstance((t.get("aux") or {}).get("events"), list)
                        and bool((t.get("aux") or {}).get("events"))
                        for t in all_traces
                    )
                    if has_node_events:
                        tool_rows = pp.trace_tool_rows_from_pact_file(cand["pactPath"], row_source="pact_git")
                        envelopes.extend(
                            extract_git_envelopes_from_tool_rows(
                                tool_rows,
                                recording_id=cand["recordingId"],
                                meta=cand["meta"],
                                runtime_provenance=runtime_prov,
                                since_ms=since_ms,
                            )
                        )
    except Exception as exc:
        if pp.is_pact_integrity_error(exc):
            logger.debug("[pact-git-reader] skipping damaged pact file %s: %s", cand["pactPath"], exc)
        else:
            logger.debug("[pact-git-reader] failed backfilling pact file %s: %s", cand["pactPath"], exc)
    finally:
        pp._close_pact_read_handle(handle)

    for env in envelopes:
        env.pop("_traceIndex", None)
    return envelopes, budget_hit


def backfill_git_work_from_pact(
    *,
    since: str | int | float | None = DEFAULT_BACKFILL_SINCE,
    roots: list[Path] | None = None,
    max_files: int = DEFAULT_BACKFILL_MAX_FILES,
    max_wall_ms: int = DEFAULT_BACKFILL_WALL_MS,
    dry_run: bool = False,
    now_ms: int | None = None,
) -> dict[str, Any]:
    """Capped, idempotent historical backfill from PACT recordings (default 7 days, matched tickets only, D-89)."""
    ts_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    since_ms = parse_since_to_ms(since, now_ms=ts_ms)
    deadline = time.monotonic() + (max(1, int(max_wall_ms)) / 1000.0)
    candidates = discover_pact_recordings(roots, since_ms=since_ms)

    conn = _connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        runtime_prov = _load_runtime_provenance_index_conn(conn)
    finally:
        conn.close()

    files_scanned = 0
    envelopes_seen = 0
    matched_events = 0
    skipped_unmatched = 0
    links_created = 0
    matched_tickets: set[str] = set()
    budget_exceeded = False
    preview: list[dict[str, Any]] = []

    for cand in candidates:
        if files_scanned >= max_files or time.monotonic() >= deadline:
            budget_exceeded = True
            break
        files_scanned += 1
        envelopes, file_budget_hit = _collect_all_git_envelopes_for_backfill(
            cand,
            runtime_prov=runtime_prov,
            since_ms=since_ms,
            deadline=deadline,
        )
        if file_budget_hit:
            budget_exceeded = True

        for env in envelopes:
            if time.monotonic() >= deadline:
                budget_exceeded = True
                break
            envelopes_seen += 1
            if dry_run:
                payload = dict(env.get("payload") or {})
                parsed_list = board_attribution.parse_git_commands(
                    str(payload.get("command") or ""),
                    stdout=str(payload.get("stdout") or ""),
                    cwd=str(env.get("cwd") or ""),
                )
                conn = _connect_ui_cache_db()
                try:
                    ensure_board_schema(conn)
                    for seg in parsed_list:
                        sim_env = dict(env)
                        sim_payload = dict(payload)
                        sim_env["kind"] = seg["kind"]
                        for k, v in seg.items():
                            if k != "kind" and v:
                                sim_payload[k] = v
                        sim_env["payload"] = sim_payload
                        res = board_attribution.resolve_attribution_conn(conn, sim_env)
                        if res["targets"]:
                            matched_events += 1
                            for _tid, ref in res["targets"]:
                                matched_tickets.add(ref)
                            specs = board_attribution._auto_link_specs_for_envelope(sim_env)
                            links_created += len(specs)
                            if len(preview) < 50:
                                preview.append(
                                    {
                                        "tickets": [ref for _tid, ref in res["targets"]],
                                        "rule": res["rule"],
                                        "kind": seg["kind"],
                                        "branch": seg.get("branch") or "",
                                        "worktree": seg.get("worktree") or "",
                                        "commitSha": seg.get("commitSha") or "",
                                        "agentId": env.get("agentId") or "",
                                    }
                                )
                        else:
                            skipped_unmatched += 1
                finally:
                    conn.close()
                continue

            res = board_attribution.ingest_event(
                env,
                skip_unattributed=True,
                skip_reminders=True,
            )
            if res.get("attributed"):
                matched_events += 1
                for t in res.get("targets") or []:
                    if t.get("ref"):
                        matched_tickets.add(str(t["ref"]))
                links_created += sum(
                    1
                    for lnk in (res.get("links") or [])
                    if isinstance(lnk, dict)
                    and not lnk.get("suppressed")
                    and not lnk.get("preservedManual")
                    and not lnk.get("unchanged")
                )
            else:
                skipped_unmatched += 1

    return {
        "dryRun": dry_run,
        "since": str(since) if since is not None else "all",
        "sinceMs": since_ms,
        "filesDiscovered": len(candidates),
        "filesScanned": files_scanned,
        "envelopesSeen": envelopes_seen,
        "matchedEvents": matched_events,
        "skippedUnmatched": skipped_unmatched,
        "linksAffected": links_created,
        "tickets": sorted(matched_tickets),
        "budgetExceeded": budget_exceeded,
        **({"preview": preview} if dry_run else {}),
    }
