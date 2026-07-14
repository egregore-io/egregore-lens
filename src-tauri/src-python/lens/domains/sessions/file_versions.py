"""Session-owned Pactree-FS file-version projection and restore capabilities."""

from __future__ import annotations

import os
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from lens.schemas import (
    AppliedFileRestoreResult,
    ApplyFileRestoreArgs,
    FileVersionItem,
    FileVersionReadResult,
    FileVersionRef,
    FileVersionsResult,
    ListFileVersionsArgs,
    PrepareFileRestoreArgs,
    PreparedFileRestoreResult,
    ReadFileVersionArgs,
)

_DEFAULT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024
_MAX_PREVIEW_MAX_BYTES = 10 * 1024 * 1024
_CANDIDATE_TTL_SECONDS = 5 * 60
_CANDIDATE_LIMIT = 64


@dataclass(slots=True)
class _PreparedRestore:
    session_id: str
    agent_id: str
    scope_id: str
    path: str
    pact: Any
    session: Any
    candidate: Any
    authorization: Any
    expected_target_head: Any
    expires_at: float


class FileRestoreCandidateStore:
    """Bounded, process-local holder for non-serializable host capabilities."""

    def __init__(self) -> None:
        self._items: OrderedDict[str, _PreparedRestore] = OrderedDict()
        self._lock = threading.Lock()

    def put(self, prepared: _PreparedRestore) -> None:
        with self._lock:
            self._prune_locked()
            self._items[prepared.candidate.candidate_id] = prepared
            self._items.move_to_end(prepared.candidate.candidate_id)
            while len(self._items) > _CANDIDATE_LIMIT:
                self._items.popitem(last=False)

    def take(self, candidate_id: str, *, session_id: str) -> _PreparedRestore:
        with self._lock:
            self._prune_locked()
            key = str(candidate_id)
            prepared = self._items.get(key)
            if prepared is None:
                raise ValueError("file restore candidate is missing or expired")
            if prepared.session_id != str(session_id):
                raise ValueError("file restore candidate belongs to another session")
            return self._items.pop(key)

    def _prune_locked(self) -> None:
        now = time.monotonic()
        expired = [key for key, item in self._items.items() if item.expires_at <= now]
        for key in expired:
            self._items.pop(key, None)


def list_file_versions(
    body: ListFileVersionsArgs,
    *,
    store: dict[str, Any],
) -> FileVersionsResult:
    path = _canonical_file_path(body.path)
    try:
        agent, session, pact, filesystem = _session_filesystem(body.session_id, store)
    except (ImportError, RuntimeError, ValueError):
        return FileVersionsResult(
            session_id=body.session_id,
            path=path,
            available=False,
        )

    limit = max(1, min(int(body.limit), 80))
    first_page = body.cursor is None
    page = filesystem.history(
        path=path,
        cursor=body.cursor,
        direction="before",
        limit=limit + 1 if first_page else limit,
    )
    page_items = list(page.items)
    current_checkpoint_id: str | None = None
    if first_page and page_items:
        current_checkpoint_id = page_items[-1].ref.record_id
        page_items.pop()

    items = [_version_item(item, path) for item in reversed(page_items)]
    return FileVersionsResult(
        session_id=body.session_id,
        agent_id=str(agent.agent_id),
        scope_id=str(pact.scope_id),
        path=path,
        available=True,
        items=items,
        has_before=bool(page.has_before),
        before_cursor=page.before_cursor,
        current_checkpoint_id=current_checkpoint_id,
    )


def read_file_version(
    body: ReadFileVersionArgs,
    *,
    store: dict[str, Any],
) -> FileVersionReadResult:
    path = _canonical_file_path(body.path)
    agent, _session, pact, filesystem = _session_filesystem(body.session_id, store)
    ref = _checkpoint_ref(filesystem, body.ref)
    filesystem.checkpoint(ref)
    limit = _preview_limit(body.max_bytes)
    try:
        payload = filesystem.read(path, at=ref, max_bytes=limit)
    except FileNotFoundError:
        return FileVersionReadResult(
            session_id=body.session_id,
            agent_id=str(agent.agent_id),
            scope_id=str(pact.scope_id),
            path=path,
            ref=body.ref,
            exists=False,
        )
    binary = b"\0" in payload[:4096]
    contents = payload.decode("utf-8", errors="replace")
    return FileVersionReadResult(
        session_id=body.session_id,
        agent_id=str(agent.agent_id),
        scope_id=str(pact.scope_id),
        path=path,
        ref=body.ref,
        exists=True,
        contents=contents,
        lines=contents.count("\n") + (1 if contents else 0),
        tokens=max(0, len(contents) // 4),
        size_bytes=len(payload),
        binary=binary,
    )


def prepare_file_restore(
    body: PrepareFileRestoreArgs,
    *,
    store: dict[str, Any],
    candidates: FileRestoreCandidateStore,
) -> PreparedFileRestoreResult:
    path = _canonical_file_path(body.path)
    agent, session, pact, filesystem = _session_filesystem(body.session_id, store)
    ref = _checkpoint_ref(filesystem, body.ref)
    filesystem.checkpoint(ref)
    expected_target_head = filesystem.head
    if expected_target_head is None:
        raise RuntimeError("filesystem has no current checkpoint")
    candidate = filesystem.restore_candidate(ref, paths=[path])
    if any(change.path != path for change in candidate.changes):
        raise RuntimeError("file restore candidate escaped its selected path")
    authorization = session.authorize(
        capability="pactree.fs.apply",
        expected_operation=candidate,
        expected_snapshot=pact.snapshot,
        expected_target_head=expected_target_head,
    )
    expires_at = time.monotonic() + _CANDIDATE_TTL_SECONDS
    candidates.put(
        _PreparedRestore(
            session_id=body.session_id,
            agent_id=str(agent.agent_id),
            scope_id=str(pact.scope_id),
            path=path,
            pact=pact,
            session=session,
            candidate=candidate,
            authorization=authorization,
            expected_target_head=expected_target_head,
            expires_at=expires_at,
        )
    )
    will_delete = any(
        change.path == path and change.entry_type_after is None
        for change in candidate.changes
    )
    return PreparedFileRestoreResult(
        session_id=body.session_id,
        path=path,
        candidate_id=candidate.candidate_id,
        expected_target_checkpoint_id=expected_target_head.record_id,
        will_delete=will_delete,
        expires_at_ms=int(time.time() * 1000) + _CANDIDATE_TTL_SECONDS * 1000,
    )


def apply_file_restore(
    body: ApplyFileRestoreArgs,
    *,
    candidates: FileRestoreCandidateStore,
) -> AppliedFileRestoreResult:
    if not body.confirmed:
        raise ValueError("file restore requires explicit confirmation")
    prepared = candidates.take(body.candidate_id, session_id=body.session_id)
    applied = prepared.pact.fs.apply(
        prepared.candidate,
        expected_target_head=prepared.expected_target_head,
        authorization=prepared.authorization,
        materialize_paths=[prepared.path],
    )
    deleted = any(
        change.path == prepared.path and change.entry_type_after is None
        for change in prepared.candidate.changes
    )
    return AppliedFileRestoreResult(
        session_id=body.session_id,
        path=prepared.path,
        checkpoint_id=applied.record_id,
        deleted=deleted,
    )


def _session_filesystem(session_id: str, store: dict[str, Any]):
    from lens.domains.sessions.agent_boot import ensure_session_agent

    agent = ensure_session_agent(str(session_id), store)
    session = agent._agent.session()
    pact = session.pact.refresh()
    return agent, session, pact, pact.fs


def _checkpoint_ref(filesystem: Any, value: FileVersionRef) -> Any:
    head = filesystem.head
    if head is None:
        raise RuntimeError("filesystem has no current checkpoint")
    ref_type = type(head)
    ref = ref_type.from_dict(value.model_dump(mode="python"))
    if ref is None:
        raise ValueError("invalid file version reference")
    return ref


def _version_item(checkpoint: Any, path: str) -> FileVersionItem:
    change = next(
        (
            item
            for item in reversed(checkpoint.changes)
            if item.path == path or item.rename_from == path
        ),
        None,
    )
    entry_type = getattr(change, "entry_type_after", None) if change is not None else None
    after = getattr(change, "after", None) if change is not None else None
    return FileVersionItem(
        ref=FileVersionRef(**checkpoint.ref.to_dict()),
        ended_at_ns=int(checkpoint.ended_at_ns),
        kind=str(getattr(change, "kind", "modified")),
        entry_type=entry_type,
        size_bytes=int(after.size) if after is not None else None,
        exists=entry_type is not None,
    )


def _canonical_file_path(raw_path: str) -> str:
    path = Path(raw_path).expanduser()
    if not path.is_absolute():
        raise ValueError("file version paths must be absolute")
    absolute = Path(os.path.normpath(os.path.abspath(os.fspath(path))))
    if absolute.parent == absolute:
        return str(absolute.resolve(strict=True))
    missing: list[str] = []
    cursor = absolute.parent
    while not cursor.exists():
        missing.append(cursor.name)
        parent = cursor.parent
        if parent == cursor:
            raise FileNotFoundError(path)
        cursor = parent
    resolved_parent = cursor.resolve(strict=True)
    for part in reversed(missing):
        resolved_parent /= part
    return str(resolved_parent / absolute.name)


def _preview_limit(value: int | None) -> int:
    limit = _DEFAULT_PREVIEW_MAX_BYTES if value is None else int(value)
    return max(1, min(limit, _MAX_PREVIEW_MAX_BYTES))
