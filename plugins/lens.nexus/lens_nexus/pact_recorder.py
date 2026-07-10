"""Durable PACT copy of nexus agent sessions — our own record, in our substrate.

One `.pact` per observed session at `<sessions_root>/<session>/pact/session.pact`
(the sessions root is the plugin's DECLARED folder space, contract C23; the
engine is LENS'S OWN pactree, handed over via the manifest `uses: ["pact"]`
provision so writer and platform reader never drift versions). Commits happen
ONCE per finalized message/tool call — never per streaming delta (Earl,
2026-07-11). Tool calls carry `aux={"when_ms": …}` so the plugin-local
artifact reader can order without kernel projections.

Nexus agents never manipulate their context (no rewind/branch/selectors), so
every session is a strictly linear append: `add_message` → `seal_staged` →
`save`. A sidecar (`nexus_recorder.json`) carries the replay cursor (the
gateway `streamEventId` consumed at settle time → ObserveReader reconnects
with `afterId`) plus a bounded seen-row tail so at-least-once redelivery
around a restart cannot double-commit. Multiple Lens instances share one
data root, so each session dir takes an ADVISORY WRITER LOCK (flock) — the
first recorder wins; losers observe without writing (C24 L-A discipline).
"""

from __future__ import annotations

import fcntl
import json
import logging
import queue
import threading
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

_SEEN_TAIL = 500
#: GIL-yield between row commits (see _commit_batch). 10ms/row caps catch-up
#: at ~100 rows/s — far above live settle rate, low enough that the asyncio
#: loop always breathes.
_COMMIT_YIELD_S = 0.01
_SIDECAR_NAME = "nexus_recorder.json"


def _default_engine():
    """Standalone fallback: a recorder may run without a host provision (the
    C23/uses contract prefers `host.pact`, but the recorder itself works with
    any pactree)."""
    import pactree
    import pactree.components
    import pactree.context.base

    return pactree


class _SessionState:
    def __init__(self, session_dir: Path) -> None:
        self.pact_path = session_dir / "pact" / "session.pact"
        self.sidecar_path = session_dir / _SIDECAR_NAME
        self.tree: Any = None
        self.cursor: str | None = None
        self.seen: list[str] = []
        self.dirty = False
        # Advisory single-writer lock: two Lens instances observing the same
        # agent must not interleave saves on one .pact. First recorder wins;
        # this state turns read-only (loud, once) when the lock is held
        # elsewhere.
        session_dir.mkdir(parents=True, exist_ok=True)
        self._lock_handle = open(session_dir / ".writer.lock", "a+")
        try:
            fcntl.flock(self._lock_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.writer = True
        except OSError:
            self.writer = False
            logger.warning(
                "another recorder holds %s — observing without writing",
                session_dir,
            )
        if self.sidecar_path.is_file():
            try:
                sidecar = json.loads(self.sidecar_path.read_text())
                cursor = sidecar.get("cursor")
                self.cursor = str(cursor) if cursor is not None else None
                seen = sidecar.get("seen")
                if isinstance(seen, list):
                    self.seen = [str(item) for item in seen]
            except (json.JSONDecodeError, OSError):
                logger.exception("unreadable recorder sidecar: %s", self.sidecar_path)

    def ensure_tree(self, engine: Any) -> Any:
        if self.tree is None:
            ContextTree = engine.context.base.ContextTree
            if self.pact_path.is_file():
                self.tree = ContextTree.from_file(self.pact_path)
            else:
                self.pact_path.parent.mkdir(parents=True, exist_ok=True)
                self.tree = ContextTree.builder().build()
        return self.tree

    def close(self) -> None:
        try:
            self._lock_handle.close()
        except OSError:
            pass

    def save(self) -> None:
        if not self.dirty:
            return
        self.tree.save(self.pact_path)
        payload = json.dumps({"cursor": self.cursor, "seen": self.seen[-_SEEN_TAIL:]})
        tmp = self.sidecar_path.with_suffix(".json.tmp")
        tmp.write_text(payload)
        tmp.replace(self.sidecar_path)
        self.dirty = False


class PactRecorder:
    """Thread-safe recorder: `record()` enqueues, one worker owns all trees."""

    def __init__(self, sessions_root: Path, engine: Any | None = None) -> None:
        self._sessions_root = Path(sessions_root)
        self._engine = engine if engine is not None else _default_engine()
        self._states: dict[str, _SessionState] = {}
        # Post-commit notifier (set late, once an AppHandle exists): called
        # with the session name after its .pact is saved, so the frontend can
        # refetch the artifact feed reactively instead of polling.
        self._on_commit: Any | None = None
        self._states_lock = threading.Lock()
        self._queue: queue.Queue[tuple[str, dict[str, Any], str | None] | None] = queue.Queue()
        self._worker = threading.Thread(
            target=self._run, daemon=True, name="nexus-pact-recorder"
        )
        self._worker.start()

    # -- public API ------------------------------------------------------------
    def record(self, session: str, row: dict[str, Any], *, cursor: str | None = None) -> None:
        """Enqueue one FINALIZED row (text message or settled tool call)."""
        if not session or not isinstance(row, dict):
            return
        self._queue.put((session, dict(row), cursor))

    def cursor(self, session: str) -> str | None:
        """Last recorded streamEventId for `session` — feed to ws `afterId`."""
        return self._state(session).cursor

    def set_on_commit(self, callback: Any | None) -> None:
        """Install (or replace) the post-commit notifier: callback(session)."""
        self._on_commit = callback

    def flush(self, timeout: float = 10.0) -> None:
        """Block until every row enqueued so far is committed and saved."""
        deadline = threading.Event()
        self._queue.put(("", {"__flush__": deadline}, None))
        deadline.wait(timeout)

    def stop(self) -> None:
        self._queue.put(None)
        self._worker.join(timeout=10.0)
        with self._states_lock:
            for state in self._states.values():
                state.close()
            self._states.clear()

    # -- worker ----------------------------------------------------------------
    def _state(self, session: str) -> _SessionState:
        with self._states_lock:
            state = self._states.get(session)
            if state is None:
                state = _SessionState(self._sessions_root / session)
                self._states[session] = state
            return state

    def _run(self) -> None:
        while True:
            item = self._queue.get()
            if item is None:
                return
            batch = [item]
            # Drain whatever queued behind (replay catch-up bursts): each row
            # still commits individually, but the save amortizes per drain.
            while True:
                try:
                    extra = self._queue.get_nowait()
                except queue.Empty:
                    break
                if extra is None:
                    self._commit_batch(batch)
                    return
                batch.append(extra)
            self._commit_batch(batch)

    def _commit_batch(self, batch: list[tuple[str, dict[str, Any], str | None]]) -> None:
        touched: dict[str, _SessionState] = {}
        flush_markers: list[threading.Event] = []
        for session, row, cursor in batch:
            marker = row.get("__flush__")
            if isinstance(marker, threading.Event):
                flush_markers.append(marker)
                continue
            try:
                state = self._state(session)
                self._commit_row(state, row, cursor)
                touched[session] = state
            except Exception:  # noqa: BLE001 — one bad row must not kill the recorder
                logger.exception("pact record failed for session %s: %r", session, row)
            # Yield the GIL between rows. pactree's seal_staged is O(tree) per
            # commit and runs pure-python: a snapshot catch-up burst (100 turns
            # × every attached agent) otherwise monopolizes the GIL and starves
            # the asyncio loop — every plugin invoke hangs, launches look dead
            # (faulthandler-proven, 2026-07-10). The archivist must never
            # outrank the app.
            time.sleep(_COMMIT_YIELD_S)
        for session, state in touched.items():
            try:
                state.save()
            except Exception:  # noqa: BLE001
                logger.exception("pact save failed for session %s", session)
                continue
            # Saved → drop the in-memory tree. Keeping every observed agent's
            # tree resident grew the sidecar to 5.7GB (2026-07-10);
            # ensure_tree reloads from the .pact (Rust parse) on the next
            # settle, trading a cheap re-read for bounded memory.
            state.tree = None
            notify = self._on_commit
            if notify is not None:
                try:
                    notify(session)
                except Exception:  # noqa: BLE001
                    logger.exception("pact commit notify failed for %s", session)
        for marker in flush_markers:
            marker.set()

    def _commit_row(self, state: _SessionState, row: dict[str, Any], cursor: str | None) -> None:
        if not state.writer:
            return  # another Lens instance owns this session's .pact
        row_id = str(row.get("id") or "")
        if row_id and row_id in state.seen:
            return

        tree = state.ensure_tree(self._engine)
        components_mod = self._engine.components
        TextContent = components_mod.TextContent
        ToolCall = components_mod.ToolCall
        ToolResult = components_mod.ToolResult
        when_ms = row.get("when") if isinstance(row.get("when"), int) else None

        tool = row.get("tool")
        if isinstance(tool, dict):
            tool_id = str(tool.get("id") or row_id or "")
            name = str(tool.get("name") or "tool")
            params = _parse_args(tool.get("args"))
            components: list[Any] = [
                ToolCall(
                    tool_call_id=tool_id,
                    tool_name=name,
                    parameters=params,
                    aux={"when_ms": when_ms} if when_ms else None,
                )
            ]
            result = tool.get("result")
            status = str(tool.get("status") or "")
            if isinstance(result, str) or status in ("done", "error"):
                components.append(
                    ToolResult(
                        tool_call_id=tool_id,
                        tool_name=name,
                        content=result if isinstance(result, str) else "",
                        success=status != "error",
                    )
                )
            tree.add_message("assistant", components)
        else:
            text = row.get("text")
            if not isinstance(text, str) or not text:
                return
            role = "user" if row.get("role") == "operator" else "assistant"
            tree.add_message(role, TextContent(text))

        tree.seal_staged()
        if row_id:
            state.seen.append(row_id)
            del state.seen[:-_SEEN_TAIL]
        if cursor:
            state.cursor = str(cursor)
        state.dirty = True


def _parse_args(raw: Any) -> dict[str, Any]:
    """Tool-call args from the accumulated ARGS deltas.

    Harnesses stream args as JSON fragments that CONCATENATE — opencode sends
    an empty snapshot then the real one ('{}{"filePath":...}'), or literal
    nulls ('nullnull'). Decode every fragment in sequence and keep the last
    dict; only a genuinely undecodable string falls back to {"args": raw}.
    """
    if isinstance(raw, dict):
        return raw
    if not isinstance(raw, str) or not raw.strip():
        return {}
    decoder = json.JSONDecoder()
    text = raw.strip()
    index = 0
    last_dict: dict[str, Any] | None = None
    decoded_any = False
    while index < len(text):
        try:
            value, end = decoder.raw_decode(text, index)
        except json.JSONDecodeError:
            break
        decoded_any = True
        if isinstance(value, dict):
            last_dict = value
        while end < len(text) and text[end].isspace():
            end += 1
        index = end
    if index < len(text) or not decoded_any:
        # Trailing garbage or nothing decodable — keep the raw string honest.
        if last_dict is None or index < len(text):
            return {"args": raw}
    return last_dict if last_dict is not None else {}
