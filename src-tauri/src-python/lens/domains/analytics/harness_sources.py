"""Read-only direct-harness usage readers for Lens analytics (T-1775).

Captures body-free token usage from harness-native session records when an agent
bypasses Nexus Proxy (for example, a legacy-pinned Codex thread running under
`model_provider=openai`). Every record is attributed to a Nexus agent & session,
deduplicated against `proxy.usage.observed` events from `logs.db`, and tagged
`source="harness"`.

Strictly reads counts, model IDs, timestamps, and opaque thread/session IDs —
NEVER prompt text, response messages, tool payloads, or credentials.
"""

from __future__ import annotations

from bisect import bisect_left
from collections import OrderedDict, defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone as dt_timezone
import json
import logging
import mmap
import os
from pathlib import Path
import re
import sqlite3
import threading
from typing import Any, BinaryIO, Iterator, Sequence

from lens.domains.analytics.cache import (
    CachedRolloutBlob,
    TAIL_SIG_BYTES,
    read_codex_rollout_cache_batch,
    write_codex_rollout_cache_batch,
)
from lens.domains.analytics.sources import (
    BoardContext,
    RawUsageEvent,
    _clean_str,
    _open_readonly,
    _parse_int,
)

logger = logging.getLogger(__name__)

MAX_HARNESS_ROLLOUT_FILES = 512
MAX_HARNESS_EVENTS = 50_000
MAX_ROLLOUT_META_LINE_BYTES = 128 * 1024
MAX_ROLLOUT_LINE_BYTES = 2 * 1024 * 1024
MAX_SCAN_DEPTH = 6
MAX_PARENT_CHAIN_DEPTH = 8
MTIME_SLACK_SECS = 120.0
PROXY_DEDUPE_WINDOW_MS = 15_000
PROXY_SESSION_OVERLAP_SLACK_MS = 60_000

BINARY_SEARCH_MIN_BYTES = 256 * 1024
TAIL_PROBE_BYTES = 128 * 1024
BACKSCAN_CHUNK_BYTES = 256 * 1024
MAX_MODEL_BACKSCAN_BYTES = 8 * 1024 * 1024
FORK_BURST_WINDOW_MS = 120_000
FORK_BURST_GAP_MS = 250
FORK_SEEK_MIN_BYTES = 1024 * 1024
FORK_SEEK_SKIP_MS = 1_500
MAX_ROLLOUT_CACHE_ENTRIES = 1024


@dataclass(slots=True)
class CodexThreadBinding:
    thread_id: str
    agent_id: str
    session_id: str | None
    agent_name: str | None = None


@dataclass(slots=True)
class HarnessUsageRecord:
    event: RawUsageEvent
    model_provider: str | None = None
    cumulative_key: tuple[int, int, int, int, int] | None = None


@dataclass(slots=True)
class _RolloutMeta:
    path: Path
    realpath: str
    mtime: float
    mtime_ns: int
    size: int
    thread_id: str
    created_ts_ms: int | None
    parent_thread_id: str | None
    model_provider: str | None


@dataclass(slots=True)
class _ParsedTokenRow:
    line_no: int
    ts_ms: int
    model: str | None
    uncached_input: int
    output_tokens: int
    cache_read_tokens: int
    cache_creation_tokens: int
    cumulative_key: tuple[int, int, int, int, int] | None


@dataclass(slots=True)
class _RolloutCacheEntry:
    mtime_ns: int
    size: int
    min_ts_ms: int
    tail_sig: bytes
    state: dict[str, Any]
    rows: list[_ParsedTokenRow]


_ROLLOUT_CACHE_LOCK = threading.Lock()
# Keyed by realpath -> _RolloutCacheEntry so narrower windows reuse parsed rows
# and append-only growing rollouts parse only newly appended bytes.
_ROLLOUT_CACHE: OrderedDict[str, _RolloutCacheEntry] = OrderedDict()
_META_CACHE: OrderedDict[tuple[str, int, int], _RolloutMeta | None] = OrderedDict()
MAX_META_CACHE_ENTRIES = 2048
SCAN_CHUNK_BYTES = 4 * 1024 * 1024


def _encode_parsed_rows(rows: list[_ParsedTokenRow]) -> list[list[Any]]:
    return [
        [
            r.line_no,
            r.ts_ms,
            r.model,
            r.uncached_input,
            r.output_tokens,
            r.cache_read_tokens,
            r.cache_creation_tokens,
            list(r.cumulative_key) if r.cumulative_key is not None else None,
        ]
        for r in rows
    ]


def _decode_parsed_rows(raw_rows: list[list[Any]]) -> list[_ParsedTokenRow]:
    out: list[_ParsedTokenRow] = []
    for item in raw_rows:
        if not isinstance(item, list) or len(item) < 8:
            continue
        ck = item[7]
        ck_tuple = (
            (int(ck[0]), int(ck[1]), int(ck[2]), int(ck[3]), int(ck[4]))
            if isinstance(ck, list) and len(ck) == 5
            else None
        )
        out.append(
            _ParsedTokenRow(
                line_no=int(item[0]),
                ts_ms=int(item[1]),
                model=str(item[2]) if isinstance(item[2], str) else None,
                uncached_input=int(item[3]),
                output_tokens=int(item[4]),
                cache_read_tokens=int(item[5]),
                cache_creation_tokens=int(item[6]),
                cumulative_key=ck_tuple,
            )
        )
    return out


def resolve_nexus_home() -> Path:
    explicit = os.environ.get("NEXUS_HOME", "").strip()
    if explicit:
        return Path(explicit).expanduser()
    return Path.home() / ".nexus"


def resolve_nexus_gateway_db_path(nexus_home: Path | None = None) -> Path:
    root = nexus_home if nexus_home is not None else resolve_nexus_home()
    return root / "gateway.db"


def resolve_nexus_state_db_path(nexus_home: Path | None = None) -> Path:
    root = nexus_home if nexus_home is not None else resolve_nexus_home()
    return root / "nexus.db"


def resolve_codex_homes(nexus_home: Path | None = None) -> list[Path]:
    """Return candidate non-symlink Codex home roots (`CODEX_HOME` + managed Nexus homes)."""
    candidates: list[Path] = []
    explicit = os.environ.get("CODEX_HOME", "").strip()
    candidates.append(Path(explicit).expanduser() if explicit else Path.home() / ".codex")

    n_home = nexus_home if nexus_home is not None else resolve_nexus_home()
    managed_root = n_home / "codex-sessions"
    if not managed_root.is_symlink() and managed_root.is_dir():
        try:
            for entry in sorted(managed_root.iterdir(), key=lambda p: p.name):
                if entry.is_symlink() or not entry.is_dir():
                    continue
                ch = entry / "codex-home"
                if not ch.is_symlink() and ch.is_dir():
                    candidates.append(ch)
        except OSError as exc:
            logger.debug("analytics.harness: unable to enumerate %s: %s", managed_root, exc)

    unique: list[Path] = []
    seen: set[str] = set()
    for path in candidates:
        if path.is_symlink() or not path.is_dir():
            continue
        try:
            key = os.path.realpath(path)
        except OSError:
            continue
        if key not in seen:
            seen.add(key)
            unique.append(path)
    return unique


def _parse_iso_ts_ms(value: Any) -> int | None:
    if not isinstance(value, str):
        return None
    raw = value.strip()
    if not raw or len(raw) > 64:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=dt_timezone.utc)
    return int(dt.timestamp() * 1000)


def _extract_line_ts_ms(raw_line: bytes) -> int | None:
    """Fast timestamp extraction from the leading `{"timestamp":"..."}` prefix without full JSON parse."""
    idx = raw_line.find(b'"timestamp"')
    if idx < 0 or idx > 64:
        return None
    colon = raw_line.find(b":", idx + 11)
    if colon < 0 or colon > idx + 20:
        return None
    q1 = raw_line.find(b'"', colon + 1)
    if q1 < 0 or q1 > colon + 8:
        return None
    q2 = raw_line.find(b'"', q1 + 1)
    if q2 < 0 or q2 - q1 > 48:
        return None
    try:
        return _parse_iso_ts_ms(raw_line[q1 + 1 : q2].decode("ascii"))
    except UnicodeDecodeError:
        return None


def _read_tail_ts_ms(fh: BinaryIO, file_size: int) -> int | None:
    """Return the latest parseable timestamp from the end of a rollout file."""
    if file_size <= 0:
        return None
    start = max(0, file_size - TAIL_PROBE_BYTES)
    fh.seek(start)
    chunk = fh.read(file_size - start)
    for line in reversed(chunk.splitlines()):
        if not line:
            continue
        ts = _extract_line_ts_ms(line)
        if ts is not None:
            return ts
    return None


def _seek_rollout_start_offset(fh: BinaryIO, file_size: int, target_ts_ms: int) -> int:
    """Binary-search byte offset of the earliest line whose timestamp >= `target_ts_ms`."""
    if file_size <= BINARY_SEARCH_MIN_BYTES or target_ts_ms <= 0:
        return 0

    lo = 0
    hi = file_size
    best = 0
    for _ in range(28):
        if hi - lo <= 8192:
            break
        mid = (lo + hi) // 2
        fh.seek(mid)
        if mid > 0:
            fh.readline()  # align to next full line
        line_pos = fh.tell()
        if line_pos >= hi:
            hi = mid
            continue
        line = fh.readline(MAX_ROLLOUT_LINE_BYTES)
        if not line:
            hi = mid
            continue
        ts = _extract_line_ts_ms(line)
        if ts is None:
            # Skip one malformed/oversized line forward
            line = fh.readline(MAX_ROLLOUT_LINE_BYTES)
            ts = _extract_line_ts_ms(line) if line else None
        if ts is None:
            hi = mid
            continue
        if ts < target_ts_ms:
            lo = fh.tell()
            best = lo
        else:
            hi = line_pos

    return max(0, best)


def _find_preceding_model(fh: BinaryIO, offset: int) -> str | None:
    """Scan backwards in bounded chunks before `offset` to find the latest `turn_context` model."""
    if offset <= 0:
        return None
    scanned = 0
    end = offset
    while end > 0 and scanned < MAX_MODEL_BACKSCAN_BYTES:
        start = max(0, end - BACKSCAN_CHUNK_BYTES)
        fh.seek(start)
        chunk = fh.read(end - start)
        scanned += len(chunk)
        end = start
        if b'"turn_context"' not in chunk:
            continue
        for raw_line in reversed(chunk.splitlines()):
            if b'"turn_context"' not in raw_line or len(raw_line) > MAX_ROLLOUT_LINE_BYTES:
                continue
            try:
                obj = json.loads(raw_line.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                continue
            if isinstance(obj, dict) and obj.get("type") == "turn_context":
                payload = obj.get("payload")
                if isinstance(payload, dict):
                    model = _clean_str(payload.get("model"), 128)
                    if model:
                        return model
    return None


def read_codex_thread_bindings(
    *,
    gateway_db_path: Path | None = None,
    nexus_db_path: Path | None = None,
) -> dict[str, CodexThreadBinding]:
    """Map Codex native thread UUID -> `(agent_id, session_id, agent_name)` read-only."""
    bindings: dict[str, CodexThreadBinding] = {}

    gw_path = gateway_db_path if gateway_db_path is not None else resolve_nexus_gateway_db_path()
    if not gw_path.is_symlink() and gw_path.is_file():
        conn: sqlite3.Connection | None = None
        try:
            conn = _open_readonly(gw_path)
            rows = conn.execute(
                """
                SELECT r.native_resume_key, r.agent_id, r.session_id, i.name
                  FROM runtime_descriptors r
                  LEFT JOIN identities i ON i.agent_id = r.agent_id
                 WHERE lower(coalesce(r.harness, '')) = 'codex'
                   AND r.native_resume_key IS NOT NULL
                   AND trim(r.native_resume_key) != ''
                 ORDER BY r.updated_at DESC
                """
            ).fetchall()
            for row in rows:
                tid = _clean_str(row["native_resume_key"], 128)
                aid = _clean_str(row["agent_id"], 128)
                if not tid or not aid or tid in bindings:
                    continue
                bindings[tid] = CodexThreadBinding(
                    thread_id=tid,
                    agent_id=aid,
                    session_id=_clean_str(row["session_id"], 128),
                    agent_name=_clean_str(row["name"], 128),
                )
        except sqlite3.Error as exc:
            logger.debug("analytics.harness: gateway.db codex bindings read skipped: %s", exc)
        finally:
            if conn is not None:
                conn.close()

    nx_path = nexus_db_path if nexus_db_path is not None else resolve_nexus_state_db_path()
    if not nx_path.is_symlink() and nx_path.is_file():
        conn = None
        try:
            conn = _open_readonly(nx_path)
            rows = conn.execute(
                """
                SELECT b.native_thread_id, b.agent_id, b.last_runtime_id, b.first_runtime_id, a.name
                  FROM native_thread_bindings b
                  LEFT JOIN agents a ON a.agent_id = b.agent_id
                 WHERE lower(coalesce(b.provider, '')) = 'codex'
                   AND b.native_thread_id IS NOT NULL
                   AND trim(b.native_thread_id) != ''
                 ORDER BY b.updated_at DESC
                """
            ).fetchall()
            for row in rows:
                tid = _clean_str(row["native_thread_id"], 128)
                aid = _clean_str(row["agent_id"], 128)
                if not tid or not aid or tid in bindings:
                    continue
                sid = _clean_str(row["last_runtime_id"], 128) or _clean_str(row["first_runtime_id"], 128)
                bindings[tid] = CodexThreadBinding(
                    thread_id=tid,
                    agent_id=aid,
                    session_id=sid,
                    agent_name=_clean_str(row["name"], 128),
                )
        except sqlite3.Error as exc:
            logger.debug("analytics.harness: nexus.db codex bindings read skipped: %s", exc)
        finally:
            if conn is not None:
                conn.close()

    return bindings


def _discover_codex_rollout_files(
    codex_homes: Sequence[Path],
    *,
    min_mtime_secs: float,
    max_files: int = MAX_HARNESS_ROLLOUT_FILES,
) -> tuple[list[tuple[float, int, int, Path]], bool, bool]:
    """Return newest-first `(mtime, mtime_ns, size, path)` list of non-symlink Codex rollout files.

    Returns `(files, sessions_dir_available, truncated)`.
    """
    candidates: list[tuple[float, int, int, Path]] = []
    seen_inodes: set[tuple[int, int]] = set()
    any_available = False

    for home in codex_homes:
        if home.is_symlink() or not home.is_dir():
            continue
        sessions_dir = home / "sessions"
        if sessions_dir.is_symlink() or not sessions_dir.is_dir():
            continue
        any_available = True

        stack: list[tuple[Path, int]] = [(sessions_dir, 0)]
        while stack:
            cur, depth = stack.pop()
            try:
                entries = list(os.scandir(cur))
            except OSError:
                continue
            for entry in entries:
                try:
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        if depth < MAX_SCAN_DEPTH:
                            stack.append((Path(entry.path), depth + 1))
                        continue
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    name = entry.name
                    if not (name.startswith("rollout-") and name.endswith(".jsonl")):
                        continue
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if st.st_mtime < min_mtime_secs or st.st_size <= 0:
                    continue
                inode_key = (st.st_dev, st.st_ino)
                if inode_key in seen_inodes:
                    continue
                seen_inodes.add(inode_key)
                candidates.append((st.st_mtime, st.st_mtime_ns, st.st_size, Path(entry.path)))

    candidates.sort(key=lambda item: item[0], reverse=True)
    truncated = len(candidates) > max_files
    if truncated:
        candidates = candidates[:max_files]
    return candidates, any_available, truncated


def _read_rollout_meta(path: Path, mtime: float, mtime_ns: int, size: int) -> _RolloutMeta | None:
    """Read only the leading `session_meta` line of a Codex rollout file."""
    if path.is_symlink():
        return None
    try:
        realpath = os.path.realpath(path)
    except OSError:
        return None
    meta_key = (realpath, mtime_ns, size)
    with _ROLLOUT_CACHE_LOCK:
        if meta_key in _META_CACHE:
            _META_CACHE.move_to_end(meta_key)
            return _META_CACHE[meta_key]
    try:
        with path.open("rb") as fh:
            raw = fh.readline(MAX_ROLLOUT_META_LINE_BYTES + 1)
    except OSError:
        return None
    meta: _RolloutMeta | None = None
    if raw and len(raw) <= MAX_ROLLOUT_META_LINE_BYTES and b'"session_meta"' in raw:
        try:
            obj = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            obj = None
        if isinstance(obj, dict) and obj.get("type") == "session_meta":
            payload = obj.get("payload")
            if isinstance(payload, dict):
                thread_id = _clean_str(payload.get("id"), 128)
                if thread_id:
                    model_provider = _clean_str(payload.get("model_provider"), 64)
                    created_ts_ms = _parse_iso_ts_ms(obj.get("timestamp"))
                    parent_thread_id: str | None = None
                    source_obj = payload.get("source")
                    if isinstance(source_obj, dict):
                        subagent = source_obj.get("subagent")
                        if isinstance(subagent, dict):
                            thread_spawn = subagent.get("thread_spawn")
                            if isinstance(thread_spawn, dict):
                                parent_thread_id = _clean_str(thread_spawn.get("parent_thread_id"), 128)
                    meta = _RolloutMeta(
                        path=path,
                        realpath=realpath,
                        mtime=mtime,
                        mtime_ns=mtime_ns,
                        size=size,
                        thread_id=thread_id,
                        created_ts_ms=created_ts_ms,
                        parent_thread_id=parent_thread_id,
                        model_provider=model_provider,
                    )
    with _ROLLOUT_CACHE_LOCK:
        _META_CACHE[meta_key] = meta
        _META_CACHE.move_to_end(meta_key)
        while len(_META_CACHE) > MAX_META_CACHE_ENTRIES:
            _META_CACHE.popitem(last=False)
    return meta


def _resolve_binding_for_thread(
    thread_id: str,
    bindings: dict[str, CodexThreadBinding],
    parent_by_thread: dict[str, str],
) -> CodexThreadBinding | None:
    """Resolve a rollout thread (or subagent chain) to its owning Nexus agent & session."""
    cur = thread_id
    visited: set[str] = set()
    for _ in range(MAX_PARENT_CHAIN_DEPTH + 1):
        if cur in bindings:
            return bindings[cur]
        if cur in visited:
            return None
        visited.add(cur)
        parent = parent_by_thread.get(cur)
        if not parent:
            return None
        cur = parent
    return None


def _probe_forked_subagent_copy(fh: BinaryIO, file_size: int, created_ts_ms: int | None) -> bool:
    """Return True if a large subagent rollout begins with a fast copied parent history dump."""
    if created_ts_ms is not None and file_size >= FORK_SEEK_MIN_BYTES:
        # Probe at most 8 MiB into the file so even multi-gigabyte copies (which can take
        # 50-80s to copy at ~25-40 MB/s) are recognized immediately by write throughput.
        probe_off = min(file_size // 4, 8 * 1024 * 1024)
        fh.seek(probe_off)
        fh.readline()
        sample_line = fh.readline(MAX_ROLLOUT_LINE_BYTES)
        sample_ts = _extract_line_ts_ms(sample_line) if sample_line else None
        if sample_ts is not None:
            delta_ms = sample_ts - created_ts_ms
            if 0 <= delta_ms <= 10_000:
                return True
            if delta_ms > 0 and (probe_off / delta_ms) >= 1024.0:
                return True

    fh.seek(0)
    bytes_read = 0
    while bytes_read < BACKSCAN_CHUNK_BYTES:
        raw_line = fh.readline(MAX_ROLLOUT_LINE_BYTES)
        if not raw_line:
            return False
        bytes_read += len(raw_line)
        if b'"token_count"' not in raw_line:
            continue
        try:
            obj = json.loads(raw_line.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            continue
        if not isinstance(obj, dict) or obj.get("type") != "event_msg":
            continue
        payload = obj.get("payload")
        if not isinstance(payload, dict) or payload.get("type") != "token_count":
            continue
        info = payload.get("info")
        if not isinstance(info, dict):
            continue
        last_usage = info.get("last_token_usage")
        total_usage = info.get("total_token_usage")
        if not isinstance(last_usage, dict) or not isinstance(total_usage, dict):
            continue
        raw_in = max(0, _parse_int(last_usage.get("input_tokens")) or 0)
        out = max(0, _parse_int(last_usage.get("output_tokens")) or 0)
        cw = max(0, _parse_int(last_usage.get("cache_write_input_tokens")) or 0)
        tot = max(0, _parse_int(total_usage.get("total_tokens")) or 0)
        if raw_in == 0 and out == 0 and cw == 0:
            continue
        return tot > (raw_in + out + cw)
    return False


def _read_ts_near_offset(fh: BinaryIO, file_size: int, offset: int) -> int | None:
    if offset < 0 or offset >= file_size:
        return None
    fh.seek(offset)
    if offset > 0:
        fh.readline()
    for _ in range(2):
        line = fh.readline(MAX_ROLLOUT_LINE_BYTES)
        if not line:
            return None
        ts = _extract_line_ts_ms(line)
        if ts is not None:
            return ts
    return None


def _seek_fork_copy_end_offset(fh: BinaryIO, file_size: int, created_ts_ms: int) -> int:
    """Binary-search the byte offset where a high-speed forked parent history dump ends."""
    if file_size < FORK_SEEK_MIN_BYTES:
        return 0
    lo = 0
    hi = file_size
    step_back = 256 * 1024
    for _ in range(24):
        if hi - lo <= 128 * 1024:
            break
        mid = (lo + hi) // 2
        ts_mid = _read_ts_near_offset(fh, file_size, mid)
        if ts_mid is None:
            hi = mid
            continue
        delta_ms = ts_mid - created_ts_ms
        if delta_ms < 0:
            # Copied line carries an older parent timestamp; still inside the fork dump.
            lo = mid
            continue
        avg_bytes_per_ms = mid / max(1, delta_ms)
        if avg_bytes_per_ms < 512.0:
            hi = mid
            continue
        ts_prev = _read_ts_near_offset(fh, file_size, max(0, mid - step_back))
        if ts_prev is not None and (ts_mid - ts_prev) > 1_500:
            hi = mid
            continue
        lo = mid
    # Back off 512 KiB so the tail scan always captures the last `thread_settings_applied`
    # and never clips the subagent's first real turn.
    return max(0, lo - 512 * 1024)


def _read_tail_sig(fh: BinaryIO, end_offset: int) -> bytes:
    if end_offset < TAIL_SIG_BYTES:
        return b""
    fh.seek(end_offset - TAIL_SIG_BYTES)
    sig = fh.read(TAIL_SIG_BYTES)
    return sig if len(sig) == TAIL_SIG_BYTES else b""


_RX_USAGE_ONLY = re.compile(rb'"(?:token_count|turn_context)"')
_RX_USAGE_AND_TSA = re.compile(rb'"(?:token_count|turn_context|thread_settings_applied)"')
_MMAP_MIN_BYTES = 256 * 1024


def _iter_relevant_rollout_lines(
    fh: BinaryIO,
    start_offset: int,
    end_offset: int,
    *,
    include_tsa: bool,
) -> Iterator[tuple[int, bytes]]:
    """Yield `(line_start_offset, raw_line)` for lines containing usage/context markers.

    Uses a single-pass C-level bytes regex over zero-copy `mmap` for large files
    (and a single `read()` buffer for small files), skipping non-matching megabyte
    tool/image lines without allocating Python line objects.
    """
    if start_offset >= end_offset:
        return
    rx = _RX_USAGE_AND_TSA if include_tsa else _RX_USAGE_ONLY
    span = end_offset - start_offset

    if span < _MMAP_MIN_BYTES:
        fh.seek(start_offset)
        buf = fh.read(span)
        blen = len(buf)
        pos = 0
        while pos < blen:
            m = rx.search(buf, pos)
            if m is None:
                break
            idx = m.start()
            nl_prev = buf.rfind(b"\n", 0, idx)
            line_start = 0 if nl_prev < 0 else (nl_prev + 1)
            nl_next = buf.find(b"\n", idx)
            line_end = blen if nl_next < 0 else nl_next
            if line_end - line_start <= MAX_ROLLOUT_LINE_BYTES:
                yield start_offset + line_start, buf[line_start:line_end]
            pos = line_end + 1
        return

    try:
        with mmap.mmap(fh.fileno(), 0, access=mmap.ACCESS_READ) as mm:
            actual_end = min(len(mm), end_offset)
            pos = start_offset
            while pos < actual_end:
                m = rx.search(mm, pos, actual_end)
                if m is None:
                    break
                idx = m.start()
                search_lo = max(start_offset, idx - MAX_ROLLOUT_LINE_BYTES)
                nl_prev = mm.rfind(b"\n", search_lo, idx)
                if nl_prev < 0:
                    if search_lo > start_offset:
                        # Oversized line (> MAX_ROLLOUT_LINE_BYTES): skip to next newline.
                        nl_skip = mm.find(b"\n", idx, actual_end)
                        if nl_skip < 0:
                            break
                        pos = nl_skip + 1
                        continue
                    line_start = start_offset
                else:
                    line_start = nl_prev + 1
                nl_next = mm.find(b"\n", idx, min(actual_end, line_start + MAX_ROLLOUT_LINE_BYTES + 1))
                if nl_next < 0:
                    if line_start + MAX_ROLLOUT_LINE_BYTES < actual_end:
                        nl_skip = mm.find(b"\n", idx, actual_end)
                        if nl_skip < 0:
                            break
                        pos = nl_skip + 1
                        continue
                    line_end = actual_end
                else:
                    line_end = nl_next
                if line_end - line_start <= MAX_ROLLOUT_LINE_BYTES:
                    yield line_start, mm[line_start:line_end]
                pos = line_end + 1
        return
    except (OSError, ValueError):
        pass

    # Safe streaming fallback if mmap is unavailable on the underlying descriptor.
    fh.seek(start_offset)
    cur_offset = start_offset
    while cur_offset < end_offset:
        raw_line = fh.readline(MAX_ROLLOUT_LINE_BYTES + 1)
        if not raw_line:
            break
        line_off = cur_offset
        cur_offset += len(raw_line)
        if len(raw_line) > MAX_ROLLOUT_LINE_BYTES:
            while not raw_line.endswith(b"\n") and cur_offset < end_offset:
                raw_line = fh.readline(MAX_ROLLOUT_LINE_BYTES)
                if not raw_line:
                    break
                cur_offset += len(raw_line)
            continue
        if rx.search(raw_line) is not None:
            yield line_off, raw_line.rstrip(b"\r\n")


def _decode_state_total_key(raw: Any) -> tuple[int, int, int, int, int] | None:
    if isinstance(raw, list) and len(raw) == 5:
        try:
            return (int(raw[0]), int(raw[1]), int(raw[2]), int(raw[3]), int(raw[4]))
        except (TypeError, ValueError):
            return None
    return None


def _parse_rollout_rows(
    meta: _RolloutMeta,
    *,
    floor_since_ms: int,
    prior_entry: _RolloutCacheEntry | None = None,
) -> _RolloutCacheEntry:
    """Parse token_count rows from `meta.path` starting near `floor_since_ms`.

    Reuses `prior_entry` (from RAM or SQLite) directly on exact `(mtime_ns, size)` match,
    or performs O(new_bytes) append-only tail scanning when the file grew without truncation.
    """
    if (
        prior_entry is not None
        and prior_entry.mtime_ns == meta.mtime_ns
        and prior_entry.size == meta.size
        and prior_entry.min_ts_ms <= floor_since_ms
    ):
        return prior_entry

    with _ROLLOUT_CACHE_LOCK:
        cached = _ROLLOUT_CACHE.get(meta.realpath)
        if (
            cached is not None
            and cached.mtime_ns == meta.mtime_ns
            and cached.size == meta.size
            and cached.min_ts_ms <= floor_since_ms
        ):
            _ROLLOUT_CACHE.move_to_end(meta.realpath)
            return cached
        if prior_entry is None and cached is not None:
            prior_entry = cached

    empty_entry = _RolloutCacheEntry(
        mtime_ns=meta.mtime_ns,
        size=meta.size,
        min_ts_ms=floor_since_ms,
        tail_sig=b"",
        state={},
        rows=[],
    )
    if meta.path.is_symlink():
        return empty_entry

    rows: list[_ParsedTokenRow] = []
    current_model: str | None = None
    prev_total_key: tuple[int, int, int, int, int] | None = None
    is_subagent = meta.parent_thread_id is not None
    is_forked_copy = False
    fork_cutoff_row_idx = 0
    prev_tc_ts_ms: int | None = None
    effective_min_ts_ms = floor_since_ms
    end_tail_sig = b""
    fork_burst_window_ms = max(FORK_BURST_WINDOW_MS, int(meta.size / 100_000) + 10_000)

    try:
        with meta.path.open("rb") as fh:
            end_tail_sig = _read_tail_sig(fh, meta.size)
            resumed = False
            start_offset = 0

            # Append-only fast path: if the file only grew since our cached parse and
            # the 32-byte signature at `prior_entry.size` still matches, parse ONLY the new tail.
            if (
                prior_entry is not None
                and meta.size > prior_entry.size >= TAIL_SIG_BYTES
                and len(prior_entry.tail_sig) == TAIL_SIG_BYTES
                and prior_entry.min_ts_ms <= floor_since_ms
                and _read_tail_sig(fh, prior_entry.size) == prior_entry.tail_sig
            ):
                resumed = True
                start_offset = prior_entry.size
                effective_min_ts_ms = prior_entry.min_ts_ms
                rows = list(prior_entry.rows)
                st = prior_entry.state
                current_model = _clean_str(st.get("model"), 128)
                prev_total_key = _decode_state_total_key(st.get("prev_total_key"))
                is_forked_copy = bool(st.get("is_forked_copy", False))
                prev_tc_ts_ms = _parse_int(st.get("prev_tc_ts_ms"))

            if not resumed:
                tail_ts = _read_tail_ts_ms(fh, meta.size)
                if tail_ts is not None and tail_ts < floor_since_ms:
                    rows = []
                    start_offset = meta.size
                else:
                    seek_target_ms = floor_since_ms
                    fork_end_offset = 0
                    if (
                        is_subagent
                        and meta.size >= FORK_SEEK_MIN_BYTES
                        and meta.created_ts_ms is not None
                        and _probe_forked_subagent_copy(fh, meta.size, meta.created_ts_ms)
                    ):
                        is_forked_copy = True
                        fork_end_offset = _seek_fork_copy_end_offset(fh, meta.size, meta.created_ts_ms)
                        seek_target_ms = max(floor_since_ms, meta.created_ts_ms + FORK_SEEK_SKIP_MS)

                    ts_start_offset = _seek_rollout_start_offset(fh, meta.size, seek_target_ms)
                    start_offset = max(fork_end_offset, ts_start_offset)
                    if start_offset > 0:
                        current_model = _find_preceding_model(fh, start_offset)

            if start_offset < meta.size:
                for line_offset, raw_line in _iter_relevant_rollout_lines(
                    fh,
                    start_offset,
                    meta.size,
                    include_tsa=is_subagent,
                ):
                    is_tc = b'"token_count"' in raw_line
                    is_ctx = (not is_tc) and (b'"turn_context"' in raw_line)
                    is_tsa = (
                        is_subagent
                        and (not is_tc)
                        and (not is_ctx)
                        and (b'"thread_settings_applied"' in raw_line)
                    )
                    if not is_tc and not is_ctx and not is_tsa:
                        continue
                    try:
                        obj = json.loads(raw_line.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        continue
                    if not isinstance(obj, dict):
                        continue
                    row_type = obj.get("type")
                    payload = obj.get("payload")
                    if not isinstance(payload, dict):
                        continue

                    if is_tsa:
                        if row_type == "event_msg" and payload.get("type") == "thread_settings_applied":
                            ts_tsa = _parse_iso_ts_ms(obj.get("timestamp"))
                            # Older Codex forks replay parent history + `thread_settings_applied`
                            # right after `session_meta.timestamp` before the subagent's own turns.
                            if is_forked_copy and (
                                meta.created_ts_ms is None
                                or ts_tsa is None
                                or (ts_tsa - meta.created_ts_ms) <= fork_burst_window_ms
                            ):
                                fork_cutoff_row_idx = len(rows)
                        continue

                    if row_type == "turn_context":
                        model = _clean_str(payload.get("model"), 128)
                        if model:
                            current_model = model
                        continue

                    if row_type != "event_msg" or payload.get("type") != "token_count":
                        continue

                    info = payload.get("info")
                    if not isinstance(info, dict):
                        continue
                    last_usage = info.get("last_token_usage")
                    if not isinstance(last_usage, dict):
                        continue

                    total_usage = info.get("total_token_usage")
                    tot_key: tuple[int, int, int, int, int] | None = None
                    if isinstance(total_usage, dict):
                        tot_key = (
                            max(0, _parse_int(total_usage.get("input_tokens")) or 0),
                            max(0, _parse_int(total_usage.get("cached_input_tokens")) or 0),
                            max(0, _parse_int(total_usage.get("cache_write_input_tokens")) or 0),
                            max(0, _parse_int(total_usage.get("output_tokens")) or 0),
                            max(0, _parse_int(total_usage.get("total_tokens")) or 0),
                        )
                        if prev_total_key is not None and tot_key == prev_total_key:
                            continue
                        prev_total_key = tot_key

                    ts_ms = _parse_iso_ts_ms(obj.get("timestamp"))
                    if ts_ms is None:
                        continue

                    raw_input = max(0, _parse_int(last_usage.get("input_tokens")) or 0)
                    cached_input = max(0, _parse_int(last_usage.get("cached_input_tokens")) or 0)
                    cache_write = max(0, _parse_int(last_usage.get("cache_write_input_tokens")) or 0)
                    output_tokens = max(0, _parse_int(last_usage.get("output_tokens")) or 0)
                    last_total = raw_input + output_tokens + cache_write

                    if raw_input == 0 and cached_input == 0 and cache_write == 0 and output_tokens == 0:
                        continue

                    # Detect forked subagent rollouts that copied parent cumulative history.
                    if (
                        is_subagent
                        and not rows
                        and tot_key is not None
                        and tot_key[4] > last_total
                    ):
                        is_forked_copy = True

                    # Drop rapid-fire copied parent burst lines in forked subagents.
                    if (
                        is_forked_copy
                        and meta.created_ts_ms is not None
                        and (ts_ms - meta.created_ts_ms) <= fork_burst_window_ms
                        and prev_tc_ts_ms is not None
                        and (ts_ms - prev_tc_ts_ms) <= FORK_BURST_GAP_MS
                    ):
                        prev_tc_ts_ms = ts_ms
                        fork_cutoff_row_idx = len(rows)
                        continue

                    prev_tc_ts_ms = ts_ms
                    if ts_ms < effective_min_ts_ms:
                        continue

                    uncached_input = max(0, raw_input - cached_input)
                    rows.append(
                        _ParsedTokenRow(
                            line_no=line_offset,
                            ts_ms=ts_ms,
                            model=current_model,
                            uncached_input=uncached_input,
                            output_tokens=output_tokens,
                            cache_read_tokens=cached_input,
                            cache_creation_tokens=cache_write,
                            cumulative_key=tot_key,
                        )
                    )

                if is_forked_copy and fork_cutoff_row_idx > 0:
                    rows = rows[fork_cutoff_row_idx:]
    except OSError as exc:
        logger.debug("analytics.harness: unable to read rollout %s: %s", meta.path, exc)
        return empty_entry

    entry = _RolloutCacheEntry(
        mtime_ns=meta.mtime_ns,
        size=meta.size,
        min_ts_ms=effective_min_ts_ms,
        tail_sig=end_tail_sig,
        state={
            "model": current_model,
            "prev_total_key": list(prev_total_key) if prev_total_key is not None else None,
            "is_forked_copy": is_forked_copy,
            "prev_tc_ts_ms": prev_tc_ts_ms,
        },
        rows=rows,
    )
    with _ROLLOUT_CACHE_LOCK:
        existing = _ROLLOUT_CACHE.get(meta.realpath)
        if (
            existing is None
            or existing.mtime_ns != entry.mtime_ns
            or existing.size != entry.size
            or entry.min_ts_ms < existing.min_ts_ms
        ):
            _ROLLOUT_CACHE[meta.realpath] = entry
        _ROLLOUT_CACHE.move_to_end(meta.realpath)
        while len(_ROLLOUT_CACHE) > MAX_ROLLOUT_CACHE_ENTRIES:
            _ROLLOUT_CACHE.popitem(last=False)
    return entry


def read_codex_harness_usage_events(
    *,
    since_ms: int,
    until_ms: int,
    codex_homes: Sequence[Path] | None = None,
    gateway_db_path: Path | None = None,
    nexus_db_path: Path | None = None,
    cache_db_path: Path | None = None,
    limit: int = MAX_HARNESS_EVENTS,
) -> tuple[list[HarnessUsageRecord], bool, bool]:
    """Read bounded, body-free Codex `token_count` usage records attributed to Nexus agents.

    Returns `(records, harness_source_available, truncated)`.
    """
    homes = list(codex_homes) if codex_homes is not None else resolve_codex_homes()
    if not homes:
        return [], False, False

    min_mtime_secs = max(0.0, (since_ms / 1000.0) - MTIME_SLACK_SECS)
    candidate_files, sessions_avail, files_truncated = _discover_codex_rollout_files(
        homes,
        min_mtime_secs=min_mtime_secs,
    )
    if not sessions_avail or not candidate_files:
        return [], sessions_avail, files_truncated

    bindings = read_codex_thread_bindings(
        gateway_db_path=gateway_db_path,
        nexus_db_path=nexus_db_path,
    )
    if not bindings:
        return [], sessions_avail, files_truncated

    metas: list[_RolloutMeta] = []
    parent_by_thread: dict[str, str] = {}
    for mtime, mtime_ns, size, path in candidate_files:
        meta = _read_rollout_meta(path, mtime, mtime_ns, size)
        if meta is None:
            continue
        metas.append(meta)
        if meta.parent_thread_id:
            parent_by_thread[meta.thread_id] = meta.parent_thread_id

    # Process root threads before subagents so root records win cumulative-total dedupe.
    metas.sort(key=lambda m: (m.parent_thread_id is not None, -m.mtime))

    # Floor cache key to hour boundary so repeated queries across filters reuse parsed rows.
    floor_since_ms = since_ms - (since_ms % 3_600_000) if since_ms > 0 else 0
    cap = max(1, min(limit, MAX_HARNESS_EVENTS))

    bound_items: list[tuple[_RolloutMeta, CodexThreadBinding]] = []
    for meta in metas:
        binding = _resolve_binding_for_thread(meta.thread_id, bindings, parent_by_thread)
        if binding is not None:
            bound_items.append((meta, binding))

    # Hydrate in-memory cache first, then batch-read persistent SQLite cache for misses
    # or append-only growth candidates, then parse remaining files sequentially (no GIL thrash)
    # and persist updates in a single batch transaction.
    parsed_by_path: dict[str, list[_ParsedTokenRow]] = {}
    prior_by_path: dict[str, _RolloutCacheEntry] = {}
    need_disk: list[_RolloutMeta] = []
    with _ROLLOUT_CACHE_LOCK:
        for meta, _ in bound_items:
            hit = _ROLLOUT_CACHE.get(meta.realpath)
            if (
                hit is not None
                and hit.mtime_ns == meta.mtime_ns
                and hit.size == meta.size
                and hit.min_ts_ms <= floor_since_ms
            ):
                _ROLLOUT_CACHE.move_to_end(meta.realpath)
                parsed_by_path[meta.realpath] = hit.rows
            else:
                if hit is not None and meta.size > hit.size and hit.min_ts_ms <= floor_since_ms:
                    prior_by_path[meta.realpath] = hit
                need_disk.append(meta)

    cold_metas: list[_RolloutMeta] = []
    if need_disk:
        disk_hits = read_codex_rollout_cache_batch(
            [(m.realpath, m.mtime_ns, m.size, floor_since_ms) for m in need_disk],
            cache_db_path=cache_db_path,
        )
        if disk_hits:
            with _ROLLOUT_CACHE_LOCK:
                for m in need_disk:
                    blob: CachedRolloutBlob | None = disk_hits.get(m.realpath)
                    if blob is None:
                        cold_metas.append(m)
                        continue
                    decoded = _decode_parsed_rows(blob.rows)
                    entry = _RolloutCacheEntry(
                        mtime_ns=blob.mtime_ns,
                        size=blob.size,
                        min_ts_ms=blob.min_ts_ms,
                        tail_sig=blob.tail_sig,
                        state=blob.state,
                        rows=decoded,
                    )
                    if blob.mtime_ns == m.mtime_ns and blob.size == m.size:
                        parsed_by_path[m.realpath] = decoded
                        _ROLLOUT_CACHE[m.realpath] = entry
                        _ROLLOUT_CACHE.move_to_end(m.realpath)
                        while len(_ROLLOUT_CACHE) > MAX_ROLLOUT_CACHE_ENTRIES:
                            _ROLLOUT_CACHE.popitem(last=False)
                    else:
                        # Append-only growth candidate: prefer the newer prior entry (disk vs RAM).
                        existing_prior = prior_by_path.get(m.realpath)
                        if existing_prior is None or entry.size > existing_prior.size:
                            prior_by_path[m.realpath] = entry
                        cold_metas.append(m)
        else:
            cold_metas = need_disk

    if cold_metas:
        to_persist: list[tuple[str, int, int, int, bytes, dict[str, Any], list[list[Any]]]] = []
        for m in cold_metas:
            entry = _parse_rollout_rows(
                m,
                floor_since_ms=floor_since_ms,
                prior_entry=prior_by_path.get(m.realpath),
            )
            parsed_by_path[m.realpath] = entry.rows
            if cache_db_path is not None:
                to_persist.append(
                    (
                        m.realpath,
                        entry.mtime_ns,
                        entry.size,
                        entry.min_ts_ms,
                        entry.tail_sig,
                        entry.state,
                        _encode_parsed_rows(entry.rows),
                    )
                )
        if to_persist and cache_db_path is not None:
            write_codex_rollout_cache_batch(to_persist, cache_db_path=cache_db_path)

    all_records: list[HarnessUsageRecord] = []
    seen_cumulative_by_agent: dict[str, set[tuple[int, int, int, int, int]]] = defaultdict(set)
    truncated = files_truncated

    for meta, binding in bound_items:
        remaining = cap - len(all_records)
        if remaining <= 0:
            truncated = True
            break

        parsed_rows = parsed_by_path.get(meta.realpath, [])
        in_range: list[HarnessUsageRecord] = []
        seen_agent_totals = seen_cumulative_by_agent[binding.agent_id]
        for row in parsed_rows:
            if row.ts_ms < since_ms or row.ts_ms > until_ms:
                continue
            # Deduplicate identical cumulative totals copied from parent into forked subagents.
            if meta.parent_thread_id is not None and row.cumulative_key is not None:
                if row.cumulative_key in seen_agent_totals:
                    continue
            if row.cumulative_key is not None:
                seen_agent_totals.add(row.cumulative_key)
            in_range.append(
                HarnessUsageRecord(
                    event=RawUsageEvent(
                        id=f"harness-codex:{meta.thread_id}:{row.line_no}",
                        ts_ms=row.ts_ms,
                        agent_id=binding.agent_id,
                        session_id=binding.session_id,
                        provider="openai",
                        harness="codex",
                        account_ref=None,
                        model=row.model,
                        status=200,
                        latency_ms=None,
                        input_tokens=row.uncached_input,
                        output_tokens=row.output_tokens,
                        cache_read_tokens=row.cache_read_tokens,
                        cache_creation_tokens=row.cache_creation_tokens,
                        source="harness",
                        agent_name_hint=binding.agent_name,
                    ),
                    model_provider=meta.model_provider,
                    cumulative_key=row.cumulative_key,
                )
            )
        if len(in_range) > remaining:
            truncated = True
            in_range = in_range[-remaining:]
        all_records.extend(in_range)

    all_records.sort(key=lambda r: (r.event.ts_ms, r.event.id))
    return all_records, sessions_avail, truncated


def _canonical_key(raw_agent: str, board: BoardContext) -> str:
    cleaned = raw_agent.strip().lower()
    if not cleaned:
        return "unknown"
    return board.alias_to_agent_id.get(cleaned, cleaned).lower()


def _is_codex_or_openai_proxy_event(ev: RawUsageEvent) -> bool:
    harness = (ev.harness or "").strip().lower()
    provider = (ev.provider or "").strip().lower()
    return harness == "codex" or provider == "openai"


def _tokens_match_proxy_event(proxy_ev: RawUsageEvent, harness_ev: RawUsageEvent) -> bool:
    if proxy_ev.output_tokens != harness_ev.output_tokens:
        return False
    if proxy_ev.cache_read_tokens != harness_ev.cache_read_tokens:
        return False
    raw_input = harness_ev.input_tokens + harness_ev.cache_read_tokens
    return proxy_ev.input_tokens in (harness_ev.input_tokens, raw_input)


def merge_proxy_and_harness_events(
    proxy_events: Sequence[RawUsageEvent],
    harness_records: Sequence[HarnessUsageRecord],
    board: BoardContext,
) -> list[RawUsageEvent]:
    """Merge proxy and harness usage streams with zero double-counting.

    Proxy events (`source="proxy"`) are always authoritative when present:
    1. A rollout marked `model_provider="nexus_proxy"` is skipped when `proxy_events`
       already observed Codex/OpenAI calls for that `session_id` (or that canonical agent
       within `PROXY_SESSION_OVERLAP_SLACK_MS`).
    2. Any individual harness event whose `(session_id or agent_id)` and token counts
       match a proxy event within `±PROXY_DEDUPE_WINDOW_MS` is dropped (1-to-1).
    """
    if not harness_records:
        return list(proxy_events)

    proxy_sessions_with_codex: set[str] = set()
    proxy_codex_by_agent: dict[str, list[tuple[int, int, RawUsageEvent]]] = defaultdict(list)
    proxy_codex_by_session: dict[str, list[tuple[int, int, RawUsageEvent]]] = defaultdict(list)

    for idx, pev in enumerate(proxy_events):
        if not _is_codex_or_openai_proxy_event(pev):
            continue
        if pev.session_id:
            proxy_sessions_with_codex.add(pev.session_id)
            proxy_codex_by_session[pev.session_id].append((pev.ts_ms, idx, pev))
        proxy_codex_by_agent[_canonical_key(pev.agent_id, board)].append((pev.ts_ms, idx, pev))

    agent_ts_index: dict[str, tuple[list[int], list[tuple[int, int, RawUsageEvent]]]] = {}
    for key, items in proxy_codex_by_agent.items():
        items.sort(key=lambda t: (t[0], t[1]))
        agent_ts_index[key] = ([t[0] for t in items], items)

    session_ts_index: dict[str, tuple[list[int], list[tuple[int, int, RawUsageEvent]]]] = {}
    for key, items in proxy_codex_by_session.items():
        items.sort(key=lambda t: (t[0], t[1]))
        session_ts_index[key] = ([t[0] for t in items], items)

    matched_proxy_indices: set[int] = set()
    kept_harness: list[RawUsageEvent] = []

    for rec in harness_records:
        hev = rec.event
        agent_key = _canonical_key(hev.agent_id, board)
        is_proxy_provider = (rec.model_provider or "").strip().lower() == "nexus_proxy"

        # Layer 1: proxy-routed rollout whose session/agent already has proxy telemetry.
        if is_proxy_provider:
            if hev.session_id and hev.session_id in proxy_sessions_with_codex:
                continue
            a_entry = agent_ts_index.get(agent_key)
            if a_entry is not None:
                a_ts, _ = a_entry
                pos = bisect_left(a_ts, hev.ts_ms - PROXY_SESSION_OVERLAP_SLACK_MS)
                if pos < len(a_ts) and a_ts[pos] <= hev.ts_ms + PROXY_SESSION_OVERLAP_SLACK_MS:
                    continue

        # Layer 2: per-event timestamp + token signature dedupe against proxy events.
        cand_entry = (
            session_ts_index.get(hev.session_id)
            if hev.session_id and hev.session_id in session_ts_index
            else agent_ts_index.get(agent_key)
        )
        matched_idx: int | None = None
        if cand_entry is not None:
            c_ts, c_items = cand_entry
            lo = bisect_left(c_ts, hev.ts_ms - PROXY_DEDUPE_WINDOW_MS)
            hi = hev.ts_ms + PROXY_DEDUPE_WINDOW_MS
            n_items = len(c_items)
            for j in range(lo, n_items):
                pts, idx, pev = c_items[j]
                if pts > hi:
                    break
                if idx in matched_proxy_indices:
                    continue
                if _tokens_match_proxy_event(pev, hev):
                    matched_idx = idx
                    break
        if matched_idx is not None:
            matched_proxy_indices.add(matched_idx)
            continue

        kept_harness.append(hev)

    if not kept_harness:
        return list(proxy_events)

    merged = list(proxy_events) + kept_harness
    merged.sort(key=lambda ev: (ev.ts_ms, ev.id))
    return merged
