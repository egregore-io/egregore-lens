"""Durable PACT copy of nexus agent sessions — our own record, in our substrate.

One `.pact` per observed session at `<sessions_root>/<session>/pact/session.pact`.
Commits happen ONCE per finalized turn batch — never per streaming delta or
per tool hop (Earl, 2026-07-11). Tool calls carry `aux={"when_ms": …}` so the
plugin-local artifact reader can order without kernel projections. A dropped
socket leaves the current turn uncommitted; the Nexus stream store redraws it
and the eventual RUN_FINISHED seals the authoritative batch into PACT.

Nexus agents never manipulate their context (no rewind/branch/selectors), so
every session is a strictly linear append: `add_message` → `seal_staged` →
`save`. A sidecar (`nexus_recorder.json`) carries the replay cursor (the
gateway `streamEventId` consumed at settle time → ObserveReader reconnects
with `afterId`) plus a bounded seen-row tail so at-least-once redelivery
around a restart cannot double-commit. Multiple Lens instances share one
data root, so each session dir takes an ADVISORY WRITER LOCK (flock) — the
first recorder wins; losers buffer finalized rows while observing and retry
ownership on later rows, flushes, and one-second idle ticks (C24 L-A
discipline).

The production Pact v1 substrate is `PACTBIN1`. The experimental one-spine
`PACTBIN2` format is deliberately rejected rather than treated as production
truth. On recorder startup, experimental bytes and their cursor sidecar are
retired under the session writer lock. The originals remain archival evidence;
ObserveReader then replays retained Nexus rows into a fresh v1 ledger.

PROCESS ISOLATION (2026-07-10, non-negotiable): all commit work runs in a
CHILD PROCESS. pactree's `seal_staged` is O(tree) per commit and holds the
GIL for the duration — in-process (even on a thread, even with yields
between commits) a catch-up burst starved the sidecar's asyncio loop, every
plugin invoke hung, and daemon errors were silently swallowed ("Launching…"
forever under Earl, twice). A separate process has a separate GIL; the
archivist can never outrank the app again. The child builds its own pactree
via `import pactree` — in this venv that is the same package `host.pact`
exposes, so writer and platform reader still cannot drift.
"""

from __future__ import annotations

import fcntl
import hashlib
import json
import logging
import multiprocessing
import os
import queue
import threading
import uuid
from collections import deque
from pathlib import Path
from typing import Any
from urllib.parse import quote

from lens_nexus.payload_bounds import bounded_row, bounded_turn_rows

logger = logging.getLogger(__name__)

_SEEN_TAIL = 500
_HANDOFF_BACKLOG = _SEEN_TAIL
_IDLE_RETRY_S = 1.0
_PARENT_QUEUE_MAX = 32
_CHILD_DRAIN_MAX = 8
_SIDECAR_NAME = "nexus_recorder.json"
_BATCH_ROWS_KEY = "__nexus_batch_rows__"
_UNSUPPORTED_PACT_MAGIC = b"PACTBIN2"
_CURRENT_PACT_MAGIC = b"PACTBIN1"
_UNSUPPORTED_ARCHIVE_MARKER = "experimental-v01"

_ARTIFACT_ACTION_BY_TOOL = {
    "read": "read",
    "read_file": "read",
    "file_manager_read": "read",
    "view_image": "read",
    "write": "write",
    "write_file": "write",
    "create_file": "write",
    "file_manager_write": "write",
    "edit": "edit",
    "multi_edit": "edit",
    "multiedit": "edit",
    "file_manager_edit": "edit",
}
_ARTIFACT_ROLE_BY_ACTION = {
    "read": "opened_file",
    "write": "written_file",
    "edit": "edited_file",
}
_ARTIFACT_PATH_KEYS = ("file_path", "filePath", "path")


def _normalized_tool_name(name: str) -> str:
    normalized = str(name or "").strip().replace("-", "_").lower()
    for separator in (".", ":", "__"):
        if separator in normalized:
            normalized = normalized.rsplit(separator, 1)[-1]
    return normalized


def _explicit_file_paths(params: Any) -> list[str]:
    """Return only paths carried in typed tool input — never result prose."""
    found: list[str] = []

    def visit(value: Any) -> None:
        if isinstance(value, list):
            for item in value:
                visit(item)
            return
        if not isinstance(value, dict):
            return
        for key in _ARTIFACT_PATH_KEYS:
            path = value.get(key)
            if isinstance(path, str) and path.strip():
                found.append(path.strip())
                break
        for key in ("artifacts", "changes", "files"):
            if key in value:
                visit(value[key])

    visit(params)
    return list(dict.fromkeys(found))


def _artifact_external_refs(
    engine: Any, tool_name: str, params: Any
) -> tuple[str | None, list[dict[str, Any]]]:
    action = _ARTIFACT_ACTION_BY_TOOL.get(_normalized_tool_name(tool_name))
    if action is None:
        return None, []
    paths = _explicit_file_paths(params)
    if not paths:
        return action, []
    ref_factory = getattr(engine, "external_ref", None)
    role = _ARTIFACT_ROLE_BY_ACTION[action]
    refs: list[dict[str, Any]] = []
    for path in paths:
        if "://" in path:
            uri = path
        elif path.startswith("/"):
            uri = f"file://{quote(path, safe='/')}"
        else:
            uri = f"workspace:///{quote(path.lstrip('./'), safe='/')}"
        metadata = {
            "kind": "workspace_file",
            "role": role,
            "path": path,
        }
        ref = (
            ref_factory(uri, **metadata)
            if callable(ref_factory)
            else {"uri": uri, **metadata}
        )
        if isinstance(ref, dict):
            refs.append(ref)
    return action, refs


def _next_archive_path(source: Path) -> Path:
    """Return a non-destructive archival name beside ``source``."""
    candidate = source.with_name(
        f"{source.stem}.{_UNSUPPORTED_ARCHIVE_MARKER}{source.suffix}"
    )
    serial = 1
    while candidate.exists():
        candidate = source.with_name(
            f"{source.stem}.{_UNSUPPORTED_ARCHIVE_MARKER}.{serial}{source.suffix}"
        )
        serial += 1
    return candidate


def _rollover_unsupported_pact_locked(session_dir: Path) -> Path | None:
    """Retire one experimental PACT while the caller owns ``.writer.lock``."""
    pact_path = session_dir / "pact" / "session.pact"
    if not pact_path.is_file():
        return None
    with pact_path.open("rb") as handle:
        magic = handle.read(len(_UNSUPPORTED_PACT_MAGIC))
    if magic != _UNSUPPORTED_PACT_MAGIC:
        return None

    sidecar_path = session_dir / _SIDECAR_NAME
    pact_archive = _next_archive_path(pact_path)
    sidecar_archive = (
        _next_archive_path(sidecar_path) if sidecar_path.is_file() else None
    )

    pact_path.replace(pact_archive)
    try:
        if sidecar_archive is not None:
            sidecar_path.replace(sidecar_archive)
    except OSError:
        # The PACT/cursor pair is one replay boundary. If the second rename
        # fails, restore the first so startup cannot combine a fresh ledger
        # with a stale settled cursor.
        pact_archive.replace(pact_path)
        raise

    logger.warning(
        "retired unsupported experimental PACT for %s to %s; "
        "retained Nexus rows will rebuild %s",
        session_dir.name,
        pact_archive,
        pact_path,
    )
    return pact_archive


def _rollover_unsupported_pacts(sessions_root: Path) -> list[str]:
    """Retire known experimental PACT files before replay cursors are read.

    Pact v1's production contract is ``PACTBIN1``. Preserve incompatible
    experimental bytes and their sidecar under archival names, then let normal
    stream replay recreate production durable truth.

    The same advisory lock used by the worker makes rollover single-owner. If
    another Lens instance owns a session, that instance remains authoritative
    and this startup leaves its files untouched.
    """
    root = Path(sessions_root)
    if not root.is_dir():
        return []

    retired: list[str] = []
    for session_dir in sorted(root.iterdir(), key=lambda item: item.name):
        if not session_dir.is_dir():
            continue
        if not (session_dir / "pact" / "session.pact").is_file():
            continue

        lock_handle = None
        try:
            lock_handle = open(session_dir / ".writer.lock", "a+")
            fcntl.flock(lock_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            if lock_handle is not None:
                lock_handle.close()
            logger.info(
                "pact format rollover skipped; writer lock held for %s",
                session_dir,
            )
            continue

        try:
            if _rollover_unsupported_pact_locked(session_dir) is not None:
                retired.append(session_dir.name)
        except OSError:
            logger.exception(
                "could not retire unsupported PACT for %s", session_dir
            )
        finally:
            try:
                fcntl.flock(lock_handle, fcntl.LOCK_UN)
            except OSError:
                pass
            lock_handle.close()
    return retired


def _row_count(row: dict[str, Any]) -> int:
    batch = row.get(_BATCH_ROWS_KEY)
    if isinstance(batch, list):
        return sum(isinstance(item, dict) for item in batch)
    return 1


def _default_engine():
    """Standalone engine: the recorder child always imports its own pactree
    (see PROCESS ISOLATION above — a host-provided engine object cannot cross
    the process boundary)."""
    import pactree
    import pactree.components
    import pactree.context.base

    return pactree


class _SessionState:
    def __init__(self, session_dir: Path) -> None:
        self.session_dir = session_dir
        self.pact_path = session_dir / "pact" / "session.pact"
        self.sidecar_path = session_dir / _SIDECAR_NAME
        self.tree: Any = None
        self.cursor: str | None = None
        self.seen: list[str] = []
        self.dirty = False
        self._staged_cleanup_failed = False
        self.backlog: deque[tuple[dict[str, Any], str | None]] = deque()
        self._backlog_rows = 0
        self.dropped_backlog_rows = 0
        # Advisory single-writer lock: two Lens instances observing the same
        # agent must not interleave saves on one .pact. First recorder wins;
        # a loser buffers finalized rows and retries ownership on every row,
        # flush, and worker idle tick.
        session_dir.mkdir(parents=True, exist_ok=True)
        self._lock_handle = open(session_dir / ".writer.lock", "a+")
        self.writer = False
        if not self.try_acquire_writer(initial=True):
            logger.warning(
                "another recorder holds %s — buffering while observing",
                session_dir,
            )
        self._reload_sidecar()

    def _reload_sidecar(self) -> None:
        self.cursor = None
        self.seen = []
        if not self.sidecar_path.is_file():
            return
        try:
            sidecar = json.loads(self.sidecar_path.read_text())
            cursor = sidecar.get("cursor")
            self.cursor = str(cursor) if cursor is not None else None
            seen = sidecar.get("seen")
            if isinstance(seen, list):
                self.seen = [str(item) for item in seen]
        except (json.JSONDecodeError, OSError):
            logger.exception("unreadable recorder sidecar: %s", self.sidecar_path)

    def try_acquire_writer(self, *, initial: bool = False) -> bool:
        if self.writer:
            return True
        try:
            fcntl.flock(self._lock_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return False
        try:
            retired = _rollover_unsupported_pact_locked(self.session_dir)
        except OSError:
            logger.exception(
                "pact recorder cannot safely take over %s", self.session_dir
            )
            try:
                fcntl.flock(self._lock_handle, fcntl.LOCK_UN)
            except OSError:
                pass
            return False
        self.writer = True
        if retired is not None:
            self.tree = None
        if not initial:
            self.tree = None
            self._reload_sidecar()
            logger.info("pact recorder writer takeover acquired for %s", self.session_dir)
        return True

    def buffer(self, row: dict[str, Any], cursor: str | None) -> None:
        dropped_before = self.dropped_backlog_rows
        batch = row.get(_BATCH_ROWS_KEY)
        row_count = len([item for item in batch if isinstance(item, dict)]) \
            if isinstance(batch, list) else 1
        if row_count <= 0:
            return
        if row_count > _HANDOFF_BACKLOG:
            keep = [item for item in batch if isinstance(item, dict)][-_HANDOFF_BACKLOG:]
            self.dropped_backlog_rows += row_count - len(keep)
            row = {_BATCH_ROWS_KEY: keep}
            row_count = len(keep)
        while self.backlog and self._backlog_rows + row_count > _HANDOFF_BACKLOG:
            dropped, _ = self.backlog.popleft()
            dropped_count = _row_count(dropped)
            self._backlog_rows -= dropped_count
            self.dropped_backlog_rows += dropped_count
        if self.dropped_backlog_rows > dropped_before:
            logger.warning(
                "pact recorder backlog overflow for %s; dropped=%d",
                self.session_dir,
                self.dropped_backlog_rows,
            )
        self.backlog.append((row, cursor))
        self._backlog_rows += row_count

    def drain_backlog(self, engine: Any) -> bool:
        if self._staged_cleanup_failed:
            raise RuntimeError("pact staged cleanup failed; session is unsafe")
        if not self.try_acquire_writer():
            return False
        if not self.backlog:
            return self.dirty
        while self.backlog:
            row, cursor = self.backlog[0]
            batch = row.get(_BATCH_ROWS_KEY)
            try:
                if isinstance(batch, list):
                    valid_rows = [item for item in batch if isinstance(item, dict)]
                    self.backlog.popleft()
                    self._backlog_rows -= len(valid_rows)
                    # One envelope is one completed runtime turn. Preserve that
                    # canonical boundary while staging every finalized row in
                    # the turn into a single seal. The cursor names the turn
                    # boundary, so each member carries it for malformed-row
                    # isolation without coalescing adjacent turns.
                    expanded = [(item, cursor) for item in valid_rows]
                    _commit_rows(engine, self, expanded)
                else:
                    self.backlog.popleft()
                    self._backlog_rows -= 1
                    _commit_row(engine, self, row, cursor)
            except Exception:  # noqa: BLE001 — isolate malformed buffered rows
                logger.exception(
                    "pact buffered row failed for session %s: %r",
                    self.session_dir,
                    row,
                )
                if self._staged_cleanup_failed:
                    raise
                _discard_staged_or_fail_closed(self)
        return self.dirty

    def ensure_tree(self, engine: Any) -> Any:
        if self.tree is None:
            ContextTree = engine.context.base.ContextTree
            if self.pact_path.is_file():
                try:
                    self.tree = ContextTree.from_file(self.pact_path)
                except Exception:
                    # Opening durable state is a SESSION failure, never a
                    # malformed-row failure. Stop this state after one attempt
                    # so a corrupt/unsupported file cannot be reopened once
                    # per row on every idle retry.
                    self._staged_cleanup_failed = True
                    raise
            else:
                self.pact_path.parent.mkdir(parents=True, exist_ok=True)
                self.tree = ContextTree.builder().build()
        return self.tree

    def close(self) -> None:
        try:
            self._lock_handle.close()
        except OSError:
            pass

    def save(self) -> bool:
        if self._staged_cleanup_failed:
            raise RuntimeError("pact staged cleanup failed; session is unsafe")
        if not self.dirty:
            return False
        # ContextTree.from_file() binds the resolver to this path, so the
        # completed seal above already persisted it. Calling save_file again
        # is both redundant and rejected by newer PACT identity guards. A new
        # in-memory tree still needs its one initial create-and-bind save.
        if not self.pact_path.is_file():
            self.tree.save(self.pact_path)
        payload = json.dumps({"cursor": self.cursor, "seen": self.seen[-_SEEN_TAIL:]})
        tmp = self.sidecar_path.with_suffix(".json.tmp")
        tmp.write_text(payload)
        tmp.replace(self.sidecar_path)
        self.dirty = False
        return True


# -- child process -------------------------------------------------------------


def _exit_when_parent_disappears(
    parent_pid: int, durability_lock: Any
) -> None:
    """Release OS-owned locks even if the worker's main thread is wedged.

    ``multiprocessing.Queue.get(timeout=...)`` can still block forever after
    consuming a frame header whose payload writer dies. Event publication can
    likewise block when the vanished parent no longer drains its queue. A
    dedicated thread waits on multiprocessing's original-parent sentinel,
    which is immune to PID reuse, then exits the whole child without running
    queue finalizers. The kernel closes every file descriptor and flock.
    """
    parent = multiprocessing.parent_process()
    if parent is not None and parent.pid == parent_pid:
        try:
            parent.join()
        except (OSError, ValueError):
            pass
    # Never cut through seal/save. Potentially blocking queue publication is
    # deliberately outside this lock, so it cannot prevent parent-loss exit.
    with durability_lock:
        os._exit(0)


def _worker_main(sessions_root: str, rows: Any, events: Any, parent_pid: int) -> None:
    """Child entry: owns every tree, drains `rows`, reports on `events`.

    Runs niced — it is an archivist, never latency-critical.
    """
    try:
        os.nice(10)
    except OSError:
        pass
    durability_lock = threading.Lock()
    threading.Thread(
        target=_exit_when_parent_disappears,
        args=(parent_pid, durability_lock),
        daemon=True,
        name="nexus-pact-recorder-parent-watchdog",
    ).start()
    engine = _default_engine()
    root = Path(sessions_root)
    states: dict[str, _SessionState] = {}

    def state_for(session: str) -> _SessionState:
        state = states.get(session)
        if state is None:
            state = _SessionState(root / session)
            states[session] = state
        return state

    def commit_batch(
        batch: list[tuple[str, dict[str, Any], str | None]],
        *,
        retry_all: bool = False,
    ) -> tuple[list[str], list[str]]:
        committed_sessions: list[str] = []
        flush_tokens: list[str] = []
        with durability_lock:
            touched: dict[str, _SessionState] = {}
            buffered_states: dict[str, _SessionState] = {}
            for session, row, cursor in batch:
                token = row.get("__flush__")
                if isinstance(token, str):
                    flush_tokens.append(token)
                    continue
                try:
                    state = state_for(session)
                    state.buffer(row, cursor)
                    buffered_states[session] = state
                except Exception:  # noqa: BLE001 — isolate one malformed row
                    logger.exception(
                        "pact record failed for session %s: %r", session, row
                    )

            for session, state in buffered_states.items():
                try:
                    if state.drain_backlog(engine):
                        touched[session] = state
                except Exception:  # noqa: BLE001
                    logger.exception("pact batch failed for session %s", session)

            if flush_tokens or retry_all:
                for session, state in states.items():
                    try:
                        if state.drain_backlog(engine):
                            touched[session] = state
                    except Exception:  # noqa: BLE001
                        logger.exception(
                            "pact takeover retry failed for session %s", session
                        )

            for session, state in touched.items():
                try:
                    saved = state.save()
                except Exception:  # noqa: BLE001
                    logger.exception("pact save failed for session %s", session)
                    continue
                if saved:
                    # Saved → drop the resident tree: holding every observed
                    # agent's tree grew the recorder to 5.7GB (2026-07-10).
                    # ensure_tree reloads from the .pact on the next settle.
                    state.tree = None
                    committed_sessions.append(session)
        return committed_sessions, flush_tokens

    try:
        while True:
            try:
                # Timeout drives handoff when the backlog's final row has no
                # later ObserveReader input. The parent-sentinel watchdog is
                # still required: Queue.get can hang after a partial frame.
                item = rows.get(timeout=_IDLE_RETRY_S)
            except queue.Empty:
                committed_sessions, _ = commit_batch([], retry_all=True)
                for session in committed_sessions:
                    events.put(("commit", session))
                continue
            if item is None:
                break
            batch = [item]
            stop_after_batch = False
            # Drain whatever queued behind (replay catch-up bursts). Each
            # completed-turn envelope keeps its own canonical seal; one save
            # and one session commit notification are amortized per drain.
            while len(batch) < _CHILD_DRAIN_MAX:
                try:
                    extra = rows.get_nowait()
                except queue.Empty:
                    break
                if extra is None:
                    stop_after_batch = True
                    break
                batch.append(extra)
            committed_sessions, flush_tokens = commit_batch(batch)
            # Queue publication may block after the parent disappears. Keep it
            # outside the durability lock so the watchdog can always hard-exit.
            for session in committed_sessions:
                events.put(("commit", session))
            for token in flush_tokens:
                events.put(("flush_ack", token))
            if stop_after_batch:
                break
    finally:
        for state in states.values():
            state.close()
        try:
            events.put(None)
        except (ValueError, OSError):
            pass


def _commit_row(
    engine: Any, state: _SessionState, row: dict[str, Any], cursor: str | None
) -> None:
    """Compatibility wrapper for one finalized row.

    The recorder hot path calls ``_commit_rows`` with every finalized row from
    one completed turn. Tests and narrow legacy callers can still exercise a
    single-row turn through this wrapper.
    """
    _commit_rows(engine, state, [(row, cursor)])


def _commit_rows(
    engine: Any,
    state: _SessionState,
    rows: list[tuple[dict[str, Any], str | None]],
) -> None:
    """Stage finalized rows and seal them as one canonical PACT transaction.

    PACT's public contract deliberately separates authoring from sealing:
    repeated ``add_message`` calls stage operations, then one ``seal_staged``
    advances the branch head and persists the whole batch. Sealing every tool
    hop forced a full ledger reopen/commit per row and pinned the archivist at
    ~90% CPU on active sessions.

    A malformed authoring row is excluded and the remaining rows are restaged
    before the one turn seal, so it cannot contaminate later rows or fragment
    the turn into per-row commits. A late seal failure remains fail-closed: no
    durable sidecar cursor/seen metadata advances, and an ambiguous in-memory
    tree is dropped.
    """
    if not state.writer:
        return  # another Lens instance owns this session's .pact
    # Fail fast at the session/storage boundary. If this open fails,
    # ``ensure_tree`` marks the state unsafe and callers stop retrying it; the
    # per-row isolation loop below is reserved for authoring-row failures.
    state.ensure_tree(engine)
    rejected: set[int] = set()
    turn_key = _completed_turn_key(rows)
    while True:
        accepted: list[tuple[str, str | None]] = []
        batch_seen = set(state.seen)
        failed_index: int | None = None
        try:
            for index, (row, cursor) in enumerate(rows):
                if index in rejected:
                    continue
                row_id = str(row.get("id") or "")
                if row_id and row_id in batch_seen:
                    continue
                staged = _stage_row(
                    engine,
                    state,
                    row,
                    turn_key=turn_key,
                )
                if staged is not None:
                    accepted.append((staged, cursor))
                    if staged:
                        batch_seen.add(staged)
        except Exception:  # noqa: BLE001 — isolate one malformed authoring row
            failed_index = index
            logger.exception(
                "pact buffered row excluded from completed turn for session %s: %r",
                state.session_dir,
                row,
            )
            _discard_staged_or_fail_closed(state)

        if failed_index is None:
            break
        rejected.add(failed_index)
        if len(rejected) >= len(rows):
            return

    if not accepted:
        return
    tree = state.ensure_tree(engine)
    try:
        tree.seal_staged("adhoc")
    except Exception:  # noqa: BLE001 — late seal failure can advance the tree
        try:
            still_staged = tree.has_staged()
        except Exception:  # noqa: BLE001 — an unreadable seal state is unsafe
            still_staged = False
        if not still_staged:
            # A seal can advance the in-memory head before surfacing an error.
            # With no staged trace left, discard_staged cannot roll it back and
            # a later save would persist the row without its seen/cursor metadata.
            # Drop the suspect tree and stop this session until worker restart,
            # which reloads only durable PACT + sidecar state.
            state.tree = None
            state._staged_cleanup_failed = True
        raise

    for row_id, _cursor in accepted:
        if row_id:
            state.seen.append(row_id)
    if accepted:
        del state.seen[:-_SEEN_TAIL]
    for _row_id, cursor in accepted:
        if cursor:
            state.cursor = str(cursor)
    state.dirty = True


def _completed_turn_key(rows: list[tuple[dict[str, Any], str | None]]) -> str:
    """Return one replay-stable identity for a completed-turn PACT seal."""
    cursor = next((str(value) for _row, value in rows if value), None)
    if cursor:
        return f"cursor:{cursor}"
    digest = hashlib.sha1()
    for index, (row, _cursor) in enumerate(rows):
        digest.update(str(row.get("id") or f"row:{index}").encode("utf-8"))
        digest.update(b"\0")
    return f"rows:{digest.hexdigest()}"


def _row_pact_aux(
    row: dict[str, Any],
    *,
    when_ms: int | None,
    turn_key: str,
) -> dict[str, Any]:
    """Metadata needed for PACT-first/WebStream-tail reconciliation."""
    aux: dict[str, Any] = {"turn_id": turn_key}
    if when_ms is not None:
        aux["when_ms"] = when_ms
    for wire_key, pact_key in (
        ("id", "source_row_id"),
        ("messageId", "message_id"),
        ("streamEventId", "stream_event_id"),
        ("sourceSeq", "source_seq"),
        ("from", "source_from"),
    ):
        value = row.get(wire_key)
        if isinstance(value, (str, int)) and str(value):
            aux[pact_key] = value
    return aux


def _stage_row(
    engine: Any,
    state: _SessionState,
    row: dict[str, Any],
    *,
    turn_key: str = "legacy",
) -> str | None:
    row_id = str(row.get("id") or "")
    if row_id and row_id in state.seen:
        return None

    tree = state.ensure_tree(engine)
    components_mod = engine.components
    TextContent = components_mod.TextContent
    ToolCall = components_mod.ToolCall
    ToolResult = components_mod.ToolResult
    when_ms = row.get("when") if isinstance(row.get("when"), int) else None
    row_aux = _row_pact_aux(row, when_ms=when_ms, turn_key=turn_key)

    tool = row.get("tool")
    if isinstance(tool, dict):
        tool_id = str(tool.get("id") or row_id or "")
        name = str(tool.get("name") or "tool")
        params = _parse_args(tool.get("args"))
        status = str(tool.get("status") or "").lower()
        artifact_action, artifact_refs = (
            (None, [])
            if status in {"error", "failed", "cancelled", "canceled"}
            else _artifact_external_refs(engine, name, params)
        )
        components: list[Any] = [
            ToolCall(
                tool_call_id=tool_id,
                tool_name=name,
                parameters=params,
                tags=(
                    ["artifact", f"artifact:{artifact_action}"]
                    if artifact_refs and artifact_action
                    else None
                ),
                aux=row_aux,
                external_refs=artifact_refs or None,
            )
        ]
        result = tool.get("result")
        if isinstance(result, str) or status in ("done", "error"):
            components.append(
                ToolResult(
                    tool_call_id=tool_id,
                    tool_name=name,
                    content=result if isinstance(result, str) else "",
                    success=status != "error",
                    aux=row_aux,
                )
            )
        tree.add_message("assistant", components)
        return row_id

    text = row.get("text")
    if not isinstance(text, str) or not text:
        return None
    role = "user" if row.get("role") == "operator" else "assistant"
    tree.add_message(role, TextContent(text, aux=row_aux))
    return row_id


def _discard_staged_or_fail_closed(state: _SessionState) -> None:
    try:
        if state.tree is not None and state.tree.has_staged():
            state.tree.discard_staged()
    except Exception:  # noqa: BLE001 — unsafe to continue after cleanup failure
        state._staged_cleanup_failed = True
        logger.exception("pact staged cleanup failed for session %s", state.session_dir)
        raise


# -- parent-side facade ----------------------------------------------------------


class PactRecorder:
    """Same API as before; all commit work lives in a child process.

    `record()` ships picklable rows over an mp queue; a thin parent listener
    thread relays the child's commit notifications and flush acks. `cursor()`
    reads the on-disk sidecar (the durable truth the child writes)."""

    def __init__(self, sessions_root: Path, engine: Any | None = None) -> None:
        self._sessions_root = Path(sessions_root)
        # This must precede cursor() and worker startup: retiring the matching
        # sidecar forces ObserveReader to replay retained stream truth into the
        # fresh current-format ledger instead of skipping already-seen rows.
        _rollover_unsupported_pacts(self._sessions_root)
        if engine is not None:
            # host.pact cannot cross the process boundary; the child imports
            # pactree itself (same package in this venv — no version drift).
            logger.info("pact recorder: host engine noted; child uses its own pactree")
        self._on_commit: Any | None = None
        self._flush_events: dict[str, threading.Event] = {}
        self._flush_lock = threading.Lock()
        ctx = multiprocessing.get_context("spawn")
        self._rows: Any = ctx.Queue(maxsize=_PARENT_QUEUE_MAX)
        self._events: Any = ctx.Queue()
        self._worker = ctx.Process(
            target=_worker_main,
            args=(str(self._sessions_root), self._rows, self._events, os.getpid()),
            daemon=True,
            name="nexus-pact-recorder",
        )
        self._worker.start()
        self._listener = threading.Thread(
            target=self._listen, daemon=True, name="nexus-pact-recorder-events"
        )
        self._listener.start()

    # -- public API ------------------------------------------------------------
    def record(self, session: str, row: dict[str, Any], *, cursor: str | None = None) -> None:
        """Enqueue one FINALIZED row (text message or settled tool call)."""
        if not session or not isinstance(row, dict):
            return
        try:
            self._rows.put_nowait((session, bounded_row(row), cursor))
        except queue.Full as error:
            raise RuntimeError(
                "pact recorder queue capacity reached; durable cursor not advanced"
            ) from error

    def record_batch(
        self,
        session: str,
        rows: list[dict[str, Any]],
        *,
        cursor: str | None = None,
    ) -> None:
        """Enqueue one finalized turn as a canonical PACT transaction.

        The envelope crosses the process queue once, then ``_SessionState``
        expands it into its 500-row handoff FIFO so lock-loss bounds remain in
        finalized rows rather than batches.
        """
        if not session or not isinstance(rows, list):
            return
        snapshots = bounded_turn_rows(
            [row for row in rows if isinstance(row, dict)]
        )
        if not snapshots:
            return
        try:
            self._rows.put_nowait(
                (session, {_BATCH_ROWS_KEY: snapshots}, cursor)
            )
        except queue.Full as error:
            raise RuntimeError(
                "pact recorder queue capacity reached; durable cursor not advanced"
            ) from error

    def cursor(self, session: str) -> str | None:
        """Last recorded streamEventId for `session` — feed to ws `afterId`.
        Read from the durable sidecar; the in-memory state lives in the child."""
        sidecar = self._sessions_root / session / _SIDECAR_NAME
        try:
            payload = json.loads(sidecar.read_text())
        except (OSError, json.JSONDecodeError):
            return None
        cursor = payload.get("cursor")
        return str(cursor) if cursor is not None else None

    def set_on_commit(self, callback: Any | None) -> None:
        """Install (or replace) the post-commit notifier: callback(session)."""
        self._on_commit = callback

    def flush(self, timeout: float = 10.0) -> None:
        """Block until every row enqueued so far is processed by the child.

        Rows buffered behind another recorder's writer lock are not durable
        until this recorder later acquires ownership and saves them.
        """
        token = uuid.uuid4().hex
        done = threading.Event()
        with self._flush_lock:
            self._flush_events[token] = done
        try:
            self._rows.put(("", {"__flush__": token}, None), timeout=timeout)
        except queue.Full as error:
            with self._flush_lock:
                self._flush_events.pop(token, None)
            raise RuntimeError("pact recorder queue did not drain") from error
        done.wait(timeout)
        with self._flush_lock:
            self._flush_events.pop(token, None)

    def stop(self) -> None:
        try:
            self._rows.put(None, timeout=5.0)
        except (queue.Full, ValueError, OSError):
            pass
        self._worker.join(timeout=10.0)
        if self._worker.is_alive():
            self._worker.terminate()
            self._worker.join(timeout=2.0)
        self._listener.join(timeout=2.0)

    # -- parent listener ---------------------------------------------------------
    def _listen(self) -> None:
        while True:
            try:
                event = self._events.get()
            except (EOFError, OSError):
                return
            if event is None:
                return
            kind, value = event
            if kind == "flush_ack":
                with self._flush_lock:
                    marker = self._flush_events.get(value)
                if marker is not None:
                    marker.set()
                continue
            if kind == "commit":
                notify = self._on_commit
                if notify is not None:
                    try:
                        notify(value)
                    except Exception:  # noqa: BLE001
                        logger.exception("pact commit notify failed for %s", value)


def _parse_args(raw: Any) -> Any:
    """Tool-call args from the accumulated ARGS deltas.

    Harnesses stream args as JSON fragments that CONCATENATE — opencode sends
    an empty snapshot then the real one ('{}{"filePath":...}'), or literal
    nulls ('nullnull'). Decode every fragment in sequence and keep the last
    structured JSON value. Codex fileChange/edit uses a LIST of explicit path
    records; discarding it to {} makes Session Brief artifacts impossible.
    Only a genuinely undecodable string falls back to {"args": raw}.
    """
    if isinstance(raw, (dict, list)):
        return raw
    if not isinstance(raw, str) or not raw.strip():
        return {}
    decoder = json.JSONDecoder()
    text = raw.strip()
    index = 0
    last_structured: dict[str, Any] | list[Any] | None = None
    decoded_any = False
    while index < len(text):
        try:
            value, end = decoder.raw_decode(text, index)
        except json.JSONDecodeError:
            break
        decoded_any = True
        if isinstance(value, (dict, list)):
            last_structured = value
        while end < len(text) and text[end].isspace():
            end += 1
        index = end
    if index < len(text) or not decoded_any:
        # Trailing garbage or nothing decodable — keep the raw string honest.
        if last_structured is None or index < len(text):
            return {"args": raw}
    return last_structured if last_structured is not None else {}
