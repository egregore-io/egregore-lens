"""Receipt-confirmed, bounded PACT recording of completed Nexus turns.

Native PACT owns transactions and receipts. This adapter never materializes a
ContextTree, seals staged trees, repairs histories, or enforces a lifetime file
size ceiling. Two lazy spawned workers serialize whole immutable batches; a
native receipt alone releases a predecessor. The sidecar is a disposable cache.

Replay stays tied to the captured Gateway/agent/runtime source. Old unbound
histories require an explicit continuity transition, not a guessed checkpoint.
Writer handles retire after thirty idle seconds (or when a waiting lane needs
an idle slot). Derived-depth file marking remains disabled.
"""

from __future__ import annotations

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None  # type: ignore[assignment]

import hashlib
import json
import logging
import multiprocessing
import os
import queue
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any
from urllib.parse import quote

from .payload_bounds import bounded_row, bounded_turn_rows
from .append_writer import AppendWriter, native_cursor
from .recording_gap import validate_recording_gap

logger = logging.getLogger(__name__)

_SEEN_TAIL = 500
_HANDOFF_BACKLOG = _SEEN_TAIL
_IDLE_RETRY_S = 1.0
_PARENT_QUEUE_MAX = 32
_CHILD_DRAIN_MAX = 8
_MAX_WORKERS = 2
_WORKER_IDLE_S = 30.0
_MAX_WAITING_SESSIONS = 128
_SIDECAR_NAME = "nexus_recorder.json"
_BATCH_ROWS_KEY = "__nexus_batch_rows__"
_PACTBIN1_MAGIC = b"PACTBIN1"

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

    return pactree


class _SessionState:
    def __init__(self, session_dir: Path) -> None:
        self.session_dir = session_dir
        self.pact_path = session_dir / "pact" / "session.pact"
        self.sidecar_path = session_dir / _SIDECAR_NAME
        self.tree: Any = None
        self.source = "lens"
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
        # Never hydrate durability from a disposable cache. The append handle
        # reloads the exact native source receipt after writer admission.
        self.cursor = None
        self.seen = []

    def try_acquire_writer(self, *, initial: bool = False) -> bool:
        if self.writer:
            return True
        try:
            if fcntl is not None:
                fcntl.flock(self._lock_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            else:
                import msvcrt

                self._lock_handle.seek(0)
                msvcrt.locking(self._lock_handle.fileno(), msvcrt.LK_NBLCK, 1)
        except (ImportError, OSError):
            return False
        self.writer = True
        if not initial:
            self.tree = None
            self._reload_sidecar()
            logger.info("pact recorder writer takeover acquired for %s", self.session_dir)
        return True

    def buffer(self, row: dict[str, Any], cursor: str | None) -> None:
        batch = row.get(_BATCH_ROWS_KEY)
        count = len(batch) if isinstance(batch, list) else 1
        if count < 1 or self._backlog_rows + count > _HANDOFF_BACKLOG:
            raise RuntimeError("pact recorder backlog capacity reached; predecessor retained")
        # Snapshot the complete envelope, never filter or drop rejected rows.
        frozen = json.loads(json.dumps(row, allow_nan=False))
        self.backlog.append((frozen, cursor))
        self._backlog_rows += count

    def drain_backlog(self, engine: Any) -> bool:
        if self._staged_cleanup_failed:
            raise RuntimeError("PACT recording stopped; unresolved predecessor retained")
        if not self.try_acquire_writer():
            return False
        while self.backlog:
            row, cursor = self.backlog[0]
            batch = row.get(_BATCH_ROWS_KEY)
            expanded = [(item, cursor) for item in batch] if isinstance(batch, list) else [(row, cursor)]
            try:
                _commit_rows(engine, self, expanded)
            except Exception:
                self._staged_cleanup_failed = True
                raise
            # Only a validated native receipt releases this predecessor.
            self.backlog.popleft()
            self._backlog_rows -= len(expanded)
        return self.dirty

    def ensure_tree(self, engine: Any) -> Any:
        """Compatibility-named seam: this is an append writer, never a tree."""
        if self._staged_cleanup_failed:
            raise RuntimeError("PACT recording stopped; unresolved predecessor retained")
        if self.tree is None:
            try:
                if self.pact_path.is_file():
                    with self.pact_path.open("rb") as handle:
                        if handle.read(8) == _PACTBIN1_MAGIC:
                            raise RuntimeError("PACTBIN1 is an offline legacy artifact")
                self.pact_path.parent.mkdir(parents=True, exist_ok=True)
                existed = self.pact_path.exists()
                self.tree = AppendWriter(self.pact_path, engine=engine, source=self.source)
                receipt = self.tree.latest_receipt()
                if receipt is None and (existed or self.sidecar_path.exists()):
                    raise RuntimeError("legacy sidecar has no native source receipt; continuity unavailable")
                self.cursor = receipt["checkpoint"] if receipt is not None else None
            except Exception:
                if self.tree is not None:
                    self.tree.close()
                    self.tree = None
                self._staged_cleanup_failed = True
                raise
        return self.tree

    def close(self) -> None:
        try:
            if self.tree is not None:
                self.tree.close()
                self.tree = None
        finally:
            self._lock_handle.close()

    def save(self) -> bool:
        if self._staged_cleanup_failed:
            raise RuntimeError("PACT recording stopped; unresolved predecessor retained")
        if not self.dirty:
            return False
        # This is a disposable cache AFTER the atomic native receipt. Failure
        # never changes the native checkpoint, and readers do not trust it.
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
    """Child entry: owns native append handles, drains rows, reports receipts.

    Runs niced — it is an archivist, never latency-critical.
    """
    if hasattr(os, "nice"):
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
    engine = None
    engine_error = None
    try:
        engine = _default_engine()
    except Exception as error:
        engine_error = error
    root = Path(sessions_root)
    states: dict[str, _SessionState] = {}
    failed_sessions: set[str] = set()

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
    ) -> tuple[list[str], list[str], list[tuple[str, str]]]:
        committed_sessions: list[str] = []
        flush_tokens: list[str] = []
        failures: list[tuple[str, str]] = []

        def failed(session: str, state: _SessionState, error: Exception) -> None:
            if state._staged_cleanup_failed and session not in failed_sessions:
                failed_sessions.add(session)
                failures.append((session, f"PACT recording stopped: {type(error).__name__}: {error}"[:1000]))

        with durability_lock:
            touched: dict[str, _SessionState] = {}
            buffered_states: dict[str, _SessionState] = {}
            for session, row, cursor in batch:
                token = row.get("__flush__")
                if isinstance(token, str):
                    flush_tokens.append(token)
                    continue
                if session in failed_sessions:
                    continue
                try:
                    if engine_error is not None:
                        raise engine_error
                    state = state_for(session)
                    source = row.get("__nexus_source__", "lens")
                    if state.tree is not None and state.source != source:
                        raise RuntimeError("recording source binding changed")
                    state.source = source
                    state.buffer(row, cursor)
                    buffered_states[session] = state
                except Exception as error:
                    state = states.get(session)
                    if state is not None:
                        state._staged_cleanup_failed = True
                        failed(session, state, error)
                    elif session not in failed_sessions:
                        failed_sessions.add(session)
                        failures.append((session, f"PACT recording stopped: {type(error).__name__}: {error}"[:1000]))

            for session, state in buffered_states.items():
                try:
                    if state.drain_backlog(engine):
                        touched[session] = state
                except Exception as error:  # noqa: BLE001
                    logger.exception("pact batch failed for session %s", session)
                    failed(session, state, error)

            if flush_tokens or retry_all:
                for session, state in states.items():
                    if session in failed_sessions:
                        continue
                    try:
                        if state.drain_backlog(engine):
                            touched[session] = state
                    except Exception as error:  # noqa: BLE001
                        logger.exception(
                            "pact takeover retry failed for session %s", session
                        )
                        failed(session, state, error)

            for session, state in touched.items():
                try:
                    saved = state.save()
                except OSError:
                    # Native receipt was already validated. A disposable cache
                    # write cannot undo it or authorize a second append.
                    logger.warning("pact recorder sidecar cache unavailable for %s", session)
                    state.dirty = False
                    saved = True
                except Exception as error:
                    state._staged_cleanup_failed = True
                    failed(session, state, error)
                    continue
                if saved:
                    # Saved → drop the resident tree: holding every observed
                    # agent's tree grew the recorder to 5.7GB.
                    # ensure_tree reloads from the .pact on the next settle.
                    committed_sessions.append(session)
        return committed_sessions, flush_tokens, failures

    try:
        while True:
            try:
                # Timeout drives handoff when the backlog's final row has no
                # later ObserveReader input. The parent-sentinel watchdog is
                # still required: Queue.get can hang after a partial frame.
                item = rows.get(timeout=_IDLE_RETRY_S)
            except queue.Empty:
                committed_sessions, _, failures = commit_batch([], retry_all=True)
                for failure in failures:
                    events.put(("error", failure))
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
            committed_sessions, flush_tokens, failures = commit_batch(batch)
            # Queue publication may block after the parent disappears. Keep it
            # outside the durability lock so the watchdog can always hard-exit.
            for failure in failures:
                events.put(("error", failure))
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
    if not state.writer:
        return
    if not rows:
        raise ValueError("empty completed recording batch")
    cursors = {cursor for _row, cursor in rows}
    if len(cursors) != 1:
        raise ValueError("completed recording batch has inconsistent checkpoints")
    writer = state.ensure_tree(engine)
    turn_key = _completed_turn_key(rows)
    messages = [_native_message(engine, row, turn_key=turn_key) for row, _ in rows]
    receipt = writer.append(turn_key, messages, rows[0][1])
    state.cursor = receipt["checkpoint"]
    state.seen = receipt["row_ids"][-_SEEN_TAIL:]
    state.dirty = True


def _native_message(engine: Any, row: dict[str, Any], *, turn_key: str) -> dict[str, Any]:
    if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not row["id"]:
        raise ValueError("recording row requires a stable nonempty id")
    row_id = row["id"]
    when = row.get("when")
    aux = _row_pact_aux(row, when_ms=when if type(when) is int else None, turn_key=turn_key)
    tool = row.get("tool")
    if isinstance(tool, dict):
        tool_id = str(tool.get("id") or row_id)
        name = str(tool.get("name") or "tool")
        raw_args = tool.get("args")
        params = _parse_args(raw_args)
        args_mode = row.get("toolArgsMode")
        if args_mode in {"append", "replace"} and isinstance(raw_args, str):
            stripped = raw_args.strip()
            if not stripped or params == {"args": raw_args} or (
                params == {} and stripped != "{}"
            ):
                aux["tool_args_raw"] = raw_args
        status = str(tool.get("status") or "").lower()
        action, refs = ((None, []) if status not in {"done", "completed", "success"}
                        else _artifact_external_refs(engine, name, params))
        aux["tool_status"] = status
        call = {"componentType": "tool_call", "tool_call_id": tool_id,
                "tool_name": name, "parameters": params, "aux": aux}
        if refs:
            call["external_refs"] = refs
            call["tags"] = ["artifact", f"artifact:{action}"]
        parts = [call]
        result = tool.get("result")
        if status in {"done", "completed", "success", "error", "failed", "cancelled", "canceled"}:
            parts.append({"componentType": "tool_result", "tool_call_id": tool_id,
                          "tool_name": name, "content": result if isinstance(result, str) else "",
                          "success": status not in {"error", "failed", "cancelled", "canceled"},
                          "aux": aux})
        elif isinstance(result, str):
            aux["tool_partial_result"] = result
        role = "assistant"
    else:
        text = row.get("text")
        # Empty user/assistant text is still a message: retain identity and leaf.
        # Keep missing/non-text and empty system rows invalid for the whole batch.
        if not isinstance(text, str) or (
            not text and row.get("role") not in {"operator", "user", "agent", "assistant"}
        ):
            raise ValueError(f"recording row {row_id!r} has no supported content")
        roles = {"operator": "user", "user": "user", "agent": "assistant",
                 "assistant": "assistant", "system": "system"}
        role = roles.get(row.get("role"))
        if role is None:
            raise ValueError(f"recording row {row_id!r} has unsupported role")
        parts = [{"componentType": "text_content", "content": text, "aux": aux}]
    return {"row_id": row_id, "role": role, "parts": parts, "aux": aux}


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


def _clean_aliases(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    cleaned: list[str] = []
    for item in value:
        if not isinstance(item, str):
            continue
        alias = item.strip()
        if 0 < len(alias) <= 512 and alias not in cleaned:
            cleaned.append(alias)
        if len(cleaned) >= 16:
            break
    return cleaned


def _row_pact_aux(
    row: dict[str, Any],
    *,
    when_ms: int | None,
    turn_key: str,
) -> dict[str, Any]:
    """Metadata needed for PACT-first/WebStream-tail reconciliation."""
    aux: dict[str, Any] = {"turn_id": turn_key}
    if "recording_gap" in row:
        aux["recording_gap"] = validate_recording_gap(row["recording_gap"])
    if when_ms is not None:
        aux["when_ms"] = when_ms
    for wire_key, pact_key in (
        ("id", "source_row_id"),
        ("messageId", "message_id"),
        ("occurrenceId", "occurrence_id"),
        ("channel", "channel"),
        ("streamEventId", "stream_event_id"),
        ("sourceSeq", "source_seq"),
        ("from", "source_from"),
        ("toolArgsMode", "tool_args_mode"),
        ("toolResultMode", "tool_result_mode"),
    ):
        value = row.get(wire_key)
        if isinstance(value, (str, int)) and not isinstance(value, bool) and str(value):
            aux[pact_key] = value
    aliases = _clean_aliases(row.get("aliases"))
    if aliases:
        aux["aliases"] = aliases
    turn_origin = row.get("turnOrigin")
    if isinstance(turn_origin, str) and turn_origin.strip():
        aux["turn_origin"] = turn_origin.strip()
    if row.get("isMeta") is True:
        aux["is_meta"] = True
    wakeup_source = row.get("wakeupSource")
    if isinstance(wakeup_source, str) and wakeup_source.strip():
        aux["wakeup_source"] = wakeup_source.strip()
    return aux



# -- parent-side facade ----------------------------------------------------------


class PactRecorder:
    """Session-isolated recorder workers over the existing native PACT writer.

    Workers start lazily on finalized rows, never on history reads. A slow or
    failed native open cannot block another session's queue or commit. Each
    worker retains the existing bounded queue, flock and parent-death handling.
    """

    def __init__(self, sessions_root: Path, engine: Any | None = None) -> None:
        self._sessions_root = Path(sessions_root)
        self._engine = engine
        self._recorders: dict[str, _RecorderWorker] = {}
        self._recording_errors: dict[str, str] = {}
        self._sources: dict[str, str] = {}
        self._fresh_pending: set[str] = set()
        self._waiting: dict[str, float] = {}
        self._retiring: set[str] = set()
        self._maintenance_stop = threading.Event()
        self._maintenance_thread: threading.Thread | None = None
        self._lock = threading.RLock()
        self._closed = False
        self._on_commit: Any | None = None
        self._on_error: Any | None = None

    def _for_session(self, session: str) -> "_RecorderWorker | None":
        with self._lock:
            if self._closed:
                raise RuntimeError("pact recorder is stopped")
            failure = self._recording_errors.get(session)
            if failure is not None:
                raise RuntimeError(failure)
            worker = self._recorders.get(session)
            if worker is None:
                now = time.monotonic()
                self._waiting = {key: at for key, at in self._waiting.items()
                                 if now - at < _WORKER_IDLE_S}
                if session not in self._waiting:
                    if len(self._waiting) >= _MAX_WAITING_SESSIONS:
                        return None
                    self._waiting[session] = now
                else:
                    self._waiting[session] = now
                if (len(self._recorders) >= _MAX_WORKERS
                        or next(iter(self._waiting)) != session):
                    return None
                self._waiting.pop(session)
                path = self._sessions_root / session
                if not (path / "pact/session.pact").exists() and not (path / _SIDECAR_NAME).exists():
                    self._fresh_pending.add(session)
                worker = _RecorderWorker(self._sessions_root, self._engine)
                worker.set_on_commit(self._notify_commit)
                worker.set_on_error(self._notify_error)
                self._recorders[session] = worker
                self._start_maintenance()
            elif session in self._retiring:
                return None
            elif not worker._worker.is_alive():
                raise RuntimeError("pact session recorder exited; restart recording before retry")
            return worker

    def _notify_commit(self, session: str) -> None:
        with self._lock:
            self._fresh_pending.discard(session)
        notify = self._on_commit
        if notify is not None:
            notify(session)

    def _notify_error(self, session: str, detail: str) -> None:
        with self._lock:
            self._recording_errors.setdefault(session, detail)
        notify = self._on_error
        if notify is not None:
            notify(session, detail)

    def set_on_error(self, callback: Any | None) -> None:
        self._on_error = callback

    def report_failure(self, session: str, detail: str) -> None:
        """Latch a source-continuity failure without opening or altering PACT."""
        with self._lock:
            if self._closed or session in self._recording_errors:
                return
            self._recording_errors[session] = detail
        self._notify_error(session, detail)

    def error(self, session: str) -> str | None:
        with self._lock:
            failure = self._recording_errors.get(session)
            if failure is not None:
                return failure
            worker = self._recorders.get(session)
        return worker.error(session) if worker is not None else None

    def bind_source(self, session: str, gateway: str, agent_id: str, runtime_id: str) -> None:
        if not all(isinstance(value, str) and value for value in (session, gateway, agent_id, runtime_id)):
            raise ValueError("recording needs exact Gateway/agent/session binding")
        encoded = json.dumps([gateway.rstrip("/"), agent_id, runtime_id], separators=(",", ":"))
        source = "lens:" + hashlib.sha256(encoded.encode()).hexdigest()
        with self._lock:
            previous = self._sources.get(session)
            if previous is not None and previous != source:
                raise RuntimeError("recording name is already bound to another runtime")
            if previous is None and session in self._recorders:
                raise RuntimeError("cannot bind an already-started unbound recorder")
            self._sources[session] = source

    def record(self, session: str, row: dict[str, Any], *, cursor: str | None = None) -> bool:
        return self.record_batch(session, [row], cursor=cursor)

    def record_batch(self, session: str, rows: list[dict[str, Any]], *, cursor: str | None = None) -> bool:
        if not session or not isinstance(rows, list) or not rows:
            raise ValueError("recording requires a nonempty complete batch")
        if any(not isinstance(row, dict) for row in rows):
            raise ValueError("malformed recording row; whole batch retained")
        with self._lock:
            worker = self._for_session(session)
            if worker is None:
                return False
            return worker.record_batch(session, rows, cursor=cursor,
                                       source=self._sources.get(session, "lens"))

    def cursor(self, session: str) -> str | None:
        with self._lock:
            source = self._sources.get(session, "lens")
            fresh = session in self._fresh_pending
        return _recorded_cursor(self._sessions_root, session, source=source, allow_empty=fresh)

    def recording_state(self, session: str) -> dict[str, Any]:
        """Read this lane's readiness and full native receipt; never admit/flush."""
        with self._lock:
            if self._closed:
                raise RuntimeError("pact recorder is stopped")
            failure = self.error(session)
            if failure:
                raise RuntimeError(failure)
            worker = self._recorders.get(session)
            if session in self._retiring:
                return {"ready": False, "receipt": None}
            if worker is not None:
                if not worker._worker.is_alive():
                    raise RuntimeError("pact session recorder exited before receipt confirmation")
                if worker.pending:
                    return {"ready": False, "receipt": None}
            source = self._sources.get(session, "lens")
            allow_empty = session in self._fresh_pending
        # Indexed native I/O can be slow. Other lanes retain admission/control.
        receipt = _recorded_receipt(self._sessions_root, session,
                                   source=source, allow_empty=allow_empty)
        with self._lock:
            if self._closed:
                raise RuntimeError("pact recorder is stopped")
            failure = self.error(session)
            if failure:
                raise RuntimeError(failure)
            if self._sources.get(session, "lens") != source:
                raise RuntimeError("recording source changed during native receipt read")
            current = self._recorders.get(session)
            if current is not worker or session in self._retiring:
                return {"ready": False, "receipt": None}
            if current is not None and not current._worker.is_alive():
                raise RuntimeError("pact session recorder exited during receipt confirmation")
            if current is not None and current.pending:
                return {"ready": False, "receipt": None}
            return {"ready": True, "receipt": receipt}

    def _start_maintenance(self) -> None:
        if self._maintenance_thread is None:
            self._maintenance_thread = threading.Thread(target=self._maintenance,
                                                       name="nexus-pact-retirement", daemon=True)
            self._maintenance_thread.start()

    def _maintenance(self) -> None:
        while not self._maintenance_stop.wait(1.0):
            with self._lock:
                workers = [(session, worker) for session, worker in self._recorders.items()
                           if session not in self._retiring]
            for session, worker in workers:
                if not worker._worker.is_alive():
                    worker.fail(session, "PACT recording stopped: worker exited before orderly retirement")
            self._retire_idle()

    def _retire_idle(self, *, now: float | None = None) -> None:
        now = time.monotonic() if now is None else now
        with self._lock:
            retiring = [(session, worker) for session, worker in self._recorders.items()
                        if session not in self._retiring and not worker.pending
                        and (now - worker.last_activity >= _WORKER_IDLE_S or self._waiting)]
            self._retiring.update(session for session, _ in retiring)
        for session, worker in retiring:
            # Slot remains occupied through confirmed process exit. No new
            # worker can temporarily exceed the two-process budget.
            if worker.stop() is not True:
                self._notify_error(session, "PACT recording stopped: writer exit is unconfirmed; slot quarantined")
                continue
            with self._lock:
                if self._recorders.get(session) is worker:
                    del self._recorders[session]
                self._retiring.discard(session)

    def set_on_commit(self, callback: Any | None) -> None:
        self._on_commit = callback

    def flush(self, timeout: float = 10.0) -> None:
        with self._lock:
            if self._recording_errors:
                raise RuntimeError(next(iter(self._recording_errors.values())))
            workers = list(self._recorders.values())
        deadline = time.monotonic() + timeout
        for worker in workers:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("PACT flush budget exhausted before durable confirmation")
            worker.flush(timeout=remaining)
        with self._lock:
            if self._recording_errors:
                raise RuntimeError(next(iter(self._recording_errors.values())))

    def stop(self) -> None:
        with self._lock:
            self._closed = True
            self._maintenance_stop.set()
            workers = list(self._recorders.values())
            self._recorders.clear()
        # Start every drain/termination budget together; a blocked first
        # session must not multiply shutdown latency by the number of agents.
        closers = [threading.Thread(target=worker.stop, daemon=True) for worker in workers]
        for closer in closers:
            closer.start()
        for closer in closers:
            closer.join()


def _recorded_cursor(sessions_root: Path, session: str, *, source: str = "lens", allow_empty: bool = False) -> str | None:
    receipt = _recorded_receipt(sessions_root, session, source=source, allow_empty=allow_empty)
    return None if receipt is None else receipt["checkpoint"]


def _recorded_receipt(sessions_root: Path, session: str, *, source: str = "lens", allow_empty: bool = False):
    path = sessions_root / session / "pact" / "session.pact"
    sidecar = sessions_root / session / _SIDECAR_NAME
    try:
        path.stat()
    except FileNotFoundError:
        try:
            sidecar.stat()
        except FileNotFoundError:
            return None
        else:
            raise RuntimeError("recording sidecar exists without native history")
    receipt = native_cursor(path, source=source)
    if receipt is None:
        if allow_empty:
            return None  # This facade observed genesis absence before admission.
        raise RuntimeError("native history has no exact source receipt; continuity unavailable")
    return receipt


class _RecorderWorker:
    """One session's commit work lives in a child process.

    `record()` ships picklable rows over an mp queue; a thin parent listener
    thread relays the child's commit notifications and flush acks. `cursor()`
    reads indexed native receipts; the sidecar is not durable authority."""

    def __init__(self, sessions_root: Path, engine: Any | None = None) -> None:
        self._sessions_root = Path(sessions_root)
        if engine is not None:
            # host.pact cannot cross the process boundary; the child imports
            # pactree itself (same package in this venv — no version drift).
            logger.info("pact recorder: host engine noted; child uses its own pactree")
        self._on_commit: Any | None = None
        self._on_error: Any | None = None
        self._errors: dict[str, str] = {}
        self._flush_events: dict[str, threading.Event] = {}
        self._flush_lock = threading.Lock()
        self._admission_lock = threading.Lock()
        self._stop_lock = threading.Lock()
        self.pending = False
        self.last_activity = time.monotonic()
        self._pending_done = threading.Event()
        self._pending_done.set()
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
    def record(self, session: str, row: dict[str, Any], *, cursor: str | None = None) -> bool:
        return self.record_batch(session, [row], cursor=cursor)

    def record_batch(self, session: str, rows: list[dict[str, Any]], *,
                     cursor: str | None = None, source: str = "lens") -> bool:
        self._raise_if_failed(session)
        if not rows or any(not isinstance(row, dict) for row in rows):
            raise ValueError("recording needs a complete batch; malformed row retained")
        snapshots = bounded_turn_rows(rows)
        # Force serialization before transfer; a queue feeder cannot silently
        # lose an unpicklable admitted request.
        snapshots = json.loads(json.dumps(snapshots, allow_nan=False))
        with self._admission_lock:
            if self.pending:
                return False
            self.pending = True
            self._pending_done.clear()
            self.last_activity = time.monotonic()
            try:
                self._rows.put_nowait((session, {_BATCH_ROWS_KEY: snapshots,
                                                 "__nexus_source__": source}, cursor))
            except queue.Full:
                self.pending = False
                self._pending_done.set()
                return False
            except Exception:
                # Ambiguous transport failure stays pending. Never admit B.
                raise
        return True

    def cursor(self, session: str) -> str | None:
        """Last native-confirmed opaque checkpoint, never a sidecar cursor."""
        return _recorded_cursor(self._sessions_root, session)

    def set_on_commit(self, callback: Any | None) -> None:
        """Install (or replace) the post-commit notifier: callback(session)."""
        self._on_commit = callback

    def set_on_error(self, callback: Any | None) -> None:
        self._on_error = callback

    def error(self, session: str) -> str | None:
        return self._errors.get(session)

    def _raise_if_failed(self, session: str | None = None) -> None:
        errors = getattr(self, "_errors", {})
        detail = errors.get(session) if session is not None else next(iter(errors.values()), None)
        if detail:
            raise RuntimeError(detail)

    def flush(self, timeout: float = 10.0) -> None:
        self._raise_if_failed()
        if not self._pending_done.wait(timeout):
            self._raise_if_failed()
            raise TimeoutError("PACT batch is not durably confirmed")
        self._raise_if_failed()

    def stop(self) -> bool:
        with self._stop_lock:
            try:
                self._rows.put(None, timeout=5.0)
            except (queue.Full, ValueError, OSError):
                pass
            self._worker.join(timeout=10.0)
            if self._worker.is_alive():
                self._worker.terminate()
                self._worker.join(timeout=2.0)
            if self._worker.is_alive():
                self._worker.kill()
                self._worker.join(timeout=2.0)
            if self._worker.is_alive():
                return False
            try:
                self._events.put_nowait(None)
            except (queue.Full, ValueError, OSError):
                pass
            self._listener.join(timeout=2.0)
            return True

    def fail(self, session: str, detail: str) -> None:
        if session in self._errors:
            return
        self._errors[session] = detail
        notify = self._on_error
        if notify is not None:
            try:
                notify(session, detail)
            except Exception:
                logger.exception("pact error notify failed for %s", session)
        # This releases process capacity only after the parent has quarantined
        # the source. It never releases the source's unresolved predecessor.
        with self._admission_lock:
            self.pending = False
            self.last_activity = time.monotonic()
            self._pending_done.set()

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
            if kind == "error":
                session, detail = value
                self.fail(session, detail)
                continue
            if kind == "flush_ack":
                with self._flush_lock:
                    marker = self._flush_events.get(value)
                if marker is not None:
                    marker.set()
                continue
            if kind == "commit":
                with self._admission_lock:
                    self.pending = False
                    self.last_activity = time.monotonic()
                    self._pending_done.set()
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
