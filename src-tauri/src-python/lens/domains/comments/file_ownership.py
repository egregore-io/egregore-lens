"""Synthetic file ownership storage, unsent enumeration, and durable batch delivery (T-660).

Ownership rules (per Owner's ruling):
- File ownership is synthetic metadata indicating which agent should answer
  comments on a file. It lives strictly in Lens SQLite (``file_owners``), keyed
  by absolute file path, and NEVER writes to, renames, or chmods any file on disk.
- When no ``file_owners`` row exists for a path, a bounded read-only legacy
  fallback checks an adjacent ``.mockup-owner`` sidecar. Explicitly clearing an
  owner stores an ``owner_kind = 'none'`` tombstone so a cleared file does not
  resurrect its legacy ``.mockup-owner`` value.

Durable batch delivery rules (C39/C40):
- ``comments.file_unsent_list`` enumerates all open ``local_user`` comments on a
  file that have not yet been ``accepted_by_bus``, not only the newest entry of
  each thread.
- ``comments.batch_prepare`` ratifies one immutable durable batch attempt
  (bounded C35/Nexus idempotency key <= 128 chars matching ``[A-Za-z0-9._:-]+``,
  message body <= 20,000 chars, frozen recipient and member snapshots). If any
  member already belongs to an active (``pending``/``unknown``) or already
  ``accepted_by_bus`` batch, that existing immutable batch is returned instead
  of creating a new attempt or singleton key.
- ``comments.batch_record_receipt`` atomically updates the batch record and
  appends immutable C39 ``comment_entry_receipts`` rows for EVERY member
  snapshot in one transaction, enforcing C39's provider message-ID uniqueness
  against every snapshot and batch outside this batch.
"""
from __future__ import annotations

import hashlib
import json
import os
import posixpath
import re
import sqlite3
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from lens import appspace
from lens.bridge_events import emit_change
from lens.domains.comments.file_threads import project_for_path
from lens.domains.comments.review_batch import (
    REVIEW_BATCH_KEY_PREFIX,
    ReviewBatchNote,
    build_review_batch_message,
    is_loopback_gateway,
    read_review_batch_note,
    review_batch_key,
    review_document_kind,
    verified_review_snapshot,
)
from lens.domains.comments.subjects import absolute_path
from lens.domains.projects.action_board_rules import entity_id, multiline_text, single_line_text
from lens.session_meta import SessionMetaStore
from lens.schemas import (
    CommentDeliveryBatch,
    CommentDeliveryBatchMember,
    CommentDeliveryBatchPrepareArgs,
    CommentDeliveryBatchPrepareResult,
    CommentDeliveryBatchReceiptArgs,
    CommentFileOwner,
    CommentFileOwnerEndpoint,
    CommentFileOwnerGetArgs,
    CommentFileOwnerResult,
    CommentFileOwnerSetArgs,
    CommentFileUnsentItem,
    CommentFileUnsentListArgs,
    CommentFileUnsentListResult,
    CommentRecipientIdentity,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

_MOCKUP_OWNER_MAX_BYTES = 4096
FILE_OWNER_RECIPIENT_PREFIX = "file-owner:"
_ENDPOINT_TOKEN = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
_BATCH_MESSAGE_MAX = 20_000
_BATCH_KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_UNSENT_LIMIT_MAX = 200
_LAST_WRITER_EVENT_LIMIT = 500
# T-947 (Triage m_dceeffbc): gate automatic file-owner auto-pick OFF until the
# exact-identity matching follow-up slice lands; manual owner picking stays on.
_AUTO_PICK_LAST_WRITER_ENABLED = False
_WRITE_TOOL_NAMES = frozenset({
    "write_file",
    "edit_file",
    "file_manager_write",
    "file_manager_edit",
    "replace_file_content",
    "multi_replace_file_content",
    "notebook_edit",
    "notebookedit",
    "write",
    "edit",
    "create_file",
    "patch_file",
    "file_write",
    "file_edit",
})
_TOOL_PATH_KEYS = ("path", "file_path", "file", "target_path", "Path", "TargetFile", "FilePath")


def _normalize_handle(raw: str | None) -> str | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip().strip("\"'").strip()
    if text.startswith("@"):
        text = text[1:].strip()
    if not text:
        return None
    if any(ch in text for ch in ("\n", "\r", "\x00")):
        return None
    return text[:128]


def _read_mockup_owner(path: str) -> str | None:
    """Bounded read-only legacy fallback to an adjacent ``.mockup-owner`` file."""
    sidecar = Path(path).parent / ".mockup-owner"
    try:
        if sidecar.is_symlink() or not sidecar.is_file():
            return None
        stat = sidecar.stat()
        if stat.st_size > _MOCKUP_OWNER_MAX_BYTES:
            return None
        raw = sidecar.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    for line in raw.splitlines():
        handle = _normalize_handle(line)
        if handle:
            return handle
    return None


def _owner_from_handle(handle: str) -> CommentFileOwner:
    if handle.lower() == "earl":
        return CommentFileOwner(kind="human", id="earl", label="Earl", recipient=None)
    return CommentFileOwner(kind="agent", id=handle, label=handle, recipient=None)


def normalize_file_owner_endpoint(endpoint: CommentFileOwnerEndpoint) -> CommentFileOwnerEndpoint:
    """Validate a roster binding without reading another service or dereferencing its URL."""
    provider = single_line_text(endpoint.provider_id, "owner provider", max_len=53, required=True)
    if not _ENDPOINT_TOKEN.fullmatch(provider):
        raise ValueError("Invalid file owner provider.")
    gateway = single_line_text(endpoint.gateway_url, "owner Gateway", max_len=512, required=True)
    try:
        url = urlsplit(gateway)
        port = url.port
    except ValueError as exc:
        raise ValueError("Invalid file owner Gateway.") from exc
    if (
        url.scheme not in ("http", "https") or not url.hostname or url.username is not None
        or url.password is not None or "?" in gateway or "#" in gateway or "\\" in gateway
        or any(char.isspace() for char in gateway) or port == 0
    ):
        raise ValueError("Invalid file owner Gateway.")
    agent = single_line_text(endpoint.agent_id, "owner agent id", max_len=256, required=True)
    node = endpoint.node
    if node is not None:
        node = single_line_text(node, "owner node", max_len=64, required=True).lower()
        if not _ENDPOINT_TOKEN.fullmatch(node):
            raise ValueError("Invalid file owner node.")
    result = CommentFileOwnerEndpoint(provider_id=provider, gateway_url=gateway, agent_id=agent, node=node)
    if len(_owner_target_key(result)) > 256:
        raise ValueError("File owner target exceeds 256 characters.")
    return result


def _owner_target_key(endpoint: CommentFileOwnerEndpoint) -> str:
    return json.dumps([endpoint.agent_id, endpoint.node], ensure_ascii=False, separators=(",", ":"))


def file_owner_identity(endpoint: CommentFileOwnerEndpoint) -> tuple[str, str, str, str]:
    """A dedicated snapshot namespace. The empty project id means no project."""
    return (
        "", FILE_OWNER_RECIPIENT_PREFIX + endpoint.provider_id, endpoint.gateway_url,
        _owner_target_key(endpoint),
    )


def require_file_owner_envelope(conn: Any, snapshot_id: str) -> str:
    """Read the original wire text, never reconstruct it for a frozen key."""
    row = conn.execute(
        "SELECT message_body FROM comment_file_owner_envelopes WHERE entry_recipient_id = ?",
        (snapshot_id,),
    ).fetchone()
    if row is None or not isinstance(row[0], str) or not row[0]:
        raise RuntimeError("The frozen file-owner delivery message is unavailable. This attempt was not sent.")
    return row[0]


def _check_file_owner_singleton_message(conn: Any, snapshot_id: str, message: str) -> None:
    if message != require_file_owner_envelope(conn, snapshot_id):
        raise RuntimeError("The standalone file-owner message differs from its frozen envelope.")


def _decode_file_owner_endpoint(provider: str, gateway: str, target: str) -> CommentFileOwnerEndpoint:
    try:
        raw = json.loads(target)
        if not isinstance(raw, list) or len(raw) != 2:
            raise ValueError("invalid file owner target")
        endpoint = normalize_file_owner_endpoint(CommentFileOwnerEndpoint(
            provider_id=provider, gateway_url=gateway, agent_id=raw[0], node=raw[1],
        ))
        if file_owner_identity(endpoint)[1:] != (FILE_OWNER_RECIPIENT_PREFIX + provider, gateway, target):
            raise ValueError("file owner endpoint is not canonical")
        return endpoint
    except (RuntimeError, ValueError) as exc:
        raise RuntimeError("Invalid stored file owner endpoint.") from exc


def _read_stored_owner(conn: Any, path: str) -> tuple[str, CommentFileOwner | None]:
    """Return ``(state, owner)`` where state is ``'missing'``, ``'cleared'``, or ``'stored'``."""
    row = conn.execute(
        """
        SELECT owner_kind, owner_id, owner_label, project_id, recipient_kind, recipient_source, recipient_target_id
        FROM file_owners WHERE path = ?
        """,
        (path,),
    ).fetchone()
    if row is None:
        return "missing", None
    kind, owner_id, owner_label, project_id, rec_kind, rec_source, rec_target = row
    if str(kind) == "none":
        return "cleared", None
    recipient = None
    direct = None
    if project_id and rec_kind and rec_source and rec_target:
        recipient = CommentRecipientIdentity(
            project_id=str(project_id),
            kind=str(rec_kind),
            source=str(rec_source),
            target_id=str(rec_target),
        )
    elif project_id is None and any(value is not None for value in (rec_kind, rec_source, rec_target)):
        if kind != "agent" or not all(isinstance(value, str) for value in (rec_kind, rec_source, rec_target)):
            raise RuntimeError("Invalid stored file owner endpoint.")
        direct = _decode_file_owner_endpoint(rec_kind, rec_source, rec_target)
    return (
        "stored",
        CommentFileOwner(
            kind=str(kind),
            id=str(owner_id),
            label=str(owner_label),
            recipient=recipient,
            direct=direct,
        ),
    )


def _validate_owner_input(owner: CommentFileOwner) -> CommentFileOwner:
    if owner.kind not in ("agent", "human"):
        raise ValueError("File owner kind must be 'agent' or 'human'.")
    owner_id = _normalize_handle(single_line_text(owner.id, "owner id", max_len=128, required=True))
    if not owner_id:
        raise ValueError("File owner id cannot be empty.")
    owner_label = single_line_text(owner.label, "owner label", max_len=120, required=True)
    recipient = owner.recipient if owner.kind == "agent" else None
    direct = owner.direct
    if direct is not None:
        if owner.kind != "agent" or owner.recipient is not None:
            raise ValueError("A direct file owner must be an agent with no project recipient.")
        direct = normalize_file_owner_endpoint(direct)
    if recipient is not None:
        recipient = CommentRecipientIdentity(
            project_id=single_line_text(recipient.project_id, "project_id", max_len=128, required=True),
            kind=single_line_text(recipient.kind, "recipient kind", max_len=64, required=True),
            source=single_line_text(recipient.source, "recipient source", max_len=512, required=True),
            target_id=single_line_text(recipient.target_id, "recipient target_id", max_len=256, required=True),
        )
    return CommentFileOwner(kind=owner.kind, id=owner_id, label=owner_label, recipient=recipient, direct=direct)


def _nonempty_str(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text if text else None


def _normalize_candidate_path(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    if text.startswith("~/"):
        text = str(Path.home() / text[2:])
    text = text.replace("\\", "/")
    if not text.startswith("/"):
        return None
    while "//" in text:
        text = text.replace("//", "/")
    return posixpath.normpath(text)


def _is_write_tool(name: Any) -> bool:
    if not isinstance(name, str):
        return False
    cleaned = name.strip().lower()
    if not cleaned:
        return False
    if cleaned in _WRITE_TOOL_NAMES:
        return True
    if "::" in cleaned:
        return cleaned.rsplit("::", 1)[-1] in _WRITE_TOOL_NAMES
    return False


def _payload_containers(payload: dict[str, Any]) -> list[dict[str, Any]]:
    containers: list[dict[str, Any]] = []
    for key in ("params", "arguments", "input", "args"):
        sub = payload.get(key)
        if isinstance(sub, dict):
            containers.append(sub)
        elif isinstance(sub, str) and sub.lstrip().startswith("{"):
            try:
                parsed = json.loads(sub)
                if isinstance(parsed, dict):
                    containers.append(parsed)
            except ValueError:
                pass
    containers.append(payload)
    return containers


def _payload_path_check(payload: dict[str, Any], target_path: str) -> tuple[bool, bool]:
    """Return ``(has_path_key, matches_target_path)`` for one event payload."""
    has_path_key = False
    for container in _payload_containers(payload):
        for key in _TOOL_PATH_KEYS:
            if key in container:
                has_path_key = True
                if _normalize_candidate_path(container.get(key)) == target_path:
                    return True, True
    return has_path_key, False


def _event_call_id(payload: dict[str, Any]) -> str | None:
    return _nonempty_str(payload.get("tool_call_id") or payload.get("call_id"))


def _event_is_remote(payload: dict[str, Any] | None) -> bool:
    if not payload:
        return False
    return payload.get("remote") is True or _nonempty_str(payload.get("node")) is not None


def _event_matches_write_path(
    end_payload: dict[str, Any],
    start_payload: dict[str, Any] | None,
    target_path: str,
) -> bool:
    """Match ONLY a positively completed write/edit (`tool_end` with `ok is True`)."""
    if end_payload.get("ok") is not True:
        return False
    if _event_is_remote(end_payload) or _event_is_remote(start_payload):
        return False
    tool_name = (
        end_payload.get("name")
        or end_payload.get("tool_name")
        or end_payload.get("tool")
        or (start_payload.get("name") if start_payload else None)
        or (start_payload.get("tool_name") if start_payload else None)
        or (start_payload.get("tool") if start_payload else None)
    )
    if not _is_write_tool(tool_name):
        return False
    has_end_path, end_matches = _payload_path_check(end_payload, target_path)
    if has_end_path:
        return end_matches
    if start_payload is not None:
        _, start_matches = _payload_path_check(start_payload, target_path)
        return start_matches
    return False


def _find_matching_writer_event(
    event_conn: Any, target_path: str,
) -> tuple[str, dict[str, Any], dict[str, Any] | None] | None:
    try:
        rows = event_conn.execute(
            """
            SELECT rowid, kind, session_id, payload_json
            FROM session_events
            WHERE kind IN ('tool_start', 'tool_end')
            ORDER BY rowid DESC
            LIMIT ?
            """,
            (_LAST_WRITER_EVENT_LIMIT,),
        ).fetchall()
    except sqlite3.Error:
        return None
    parsed_rows: list[tuple[int, str, str, dict[str, Any]]] = []
    starts_by_call: dict[tuple[str, str], list[tuple[int, dict[str, Any]]]] = {}
    for rowid, kind, session_id, payload_json in rows:
        sid = _nonempty_str(str(session_id)) if session_id is not None else None
        if sid is None or not isinstance(payload_json, str):
            continue
        try:
            payload = json.loads(payload_json)
        except ValueError:
            continue
        if not isinstance(payload, dict):
            continue
        rid = int(rowid)
        k = str(kind)
        parsed_rows.append((rid, k, sid, payload))
        if k == "tool_start":
            call_id = _event_call_id(payload)
            if call_id:
                starts_by_call.setdefault((sid, call_id), []).append((rid, payload))

    for rid, k, sid, payload in parsed_rows:
        if k != "tool_end":
            continue
        start_payload: dict[str, Any] | None = None
        call_id = _event_call_id(payload)
        if call_id:
            for start_rid, candidate_start in starts_by_call.get((sid, call_id), ()):
                if start_rid < rid:
                    start_payload = candidate_start
                    break
        if _event_matches_write_path(payload, start_payload, target_path):
            return sid, payload, start_payload
    return None


def _read_sessions_table_row(
    db_conn: Any, session_id: str,
) -> tuple[str | None, str | None, str | None]:
    try:
        cols = {
            str(row[1])
            for row in db_conn.execute("PRAGMA table_info(sessions)").fetchall()
        }
    except sqlite3.Error:
        return None, None, None
    key_col = "session_id" if "session_id" in cols else ("id" if "id" in cols else None)
    if key_col is None:
        return None, None, None
    wanted = [c for c in ("agent_id", "agent_name", "project_id") if c in cols]
    if not wanted:
        return None, None, None
    try:
        row = db_conn.execute(
            f"SELECT {', '.join(wanted)} FROM sessions WHERE {key_col} = ? LIMIT 1",
            (session_id,),
        ).fetchone()
    except sqlite3.Error:
        return None, None, None
    if row is None:
        return None, None, None
    by_col = dict(zip(wanted, row))
    return (
        _nonempty_str(by_col.get("agent_id")),
        _nonempty_str(by_col.get("agent_name")),
        _nonempty_str(by_col.get("project_id")),
    )


def _last_file_writer(conn: Any, normalized_path: str) -> dict[str, str | None] | None:
    """Fast, bounded read-only lookup of the latest session that wrote/edited ``normalized_path``."""
    target = _normalize_candidate_path(normalized_path)
    if target is None:
        return None

    match: tuple[str, dict[str, Any], dict[str, Any] | None] | None = None
    separate_events_conn: sqlite3.Connection | None = None
    try:
        try:
            has_local_events = (
                conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_events'"
                ).fetchone()
                is not None
            )
        except sqlite3.Error:
            has_local_events = False

        if has_local_events:
            match = _find_matching_writer_event(conn, target)

        if match is None:
            events_db = appspace.CACHE_ROOT / "session-events.sqlite3"
            try:
                if events_db.is_file():
                    uri = events_db.absolute().as_uri() + "?mode=ro"
                    separate_events_conn = sqlite3.connect(uri, uri=True, timeout=1.0)
                    match = _find_matching_writer_event(separate_events_conn, target)
            except (sqlite3.Error, OSError):
                match = None

        if match is None:
            return None

        session_id, payload, start_payload = match
        agent_id = _nonempty_str(payload.get("agent_id")) or (
            _nonempty_str(start_payload.get("agent_id")) if start_payload else None
        )
        agent_name = _nonempty_str(payload.get("agent_name")) or (
            _nonempty_str(start_payload.get("agent_name")) if start_payload else None
        )
        project_id = _nonempty_str(payload.get("project_id")) or (
            _nonempty_str(start_payload.get("project_id")) if start_payload else None
        )

        for db_conn in (conn, separate_events_conn):
            if db_conn is None:
                continue
            s_agent_id, s_agent_name, s_project_id = _read_sessions_table_row(db_conn, session_id)
            agent_id = s_agent_id or agent_id
            agent_name = s_agent_name or agent_name
            project_id = s_project_id or project_id

        if project_id is None:
            try:
                ui_row = conn.execute(
                    "SELECT project_id FROM session_ui WHERE session_id = ? LIMIT 1",
                    (session_id,),
                ).fetchone()
                if ui_row is not None:
                    project_id = _nonempty_str(ui_row[0])
            except sqlite3.Error:
                pass

        meta = SessionMetaStore(appspace.LENS_DATA_HOME / "sessions").read_optional(session_id)
        if meta is not None:
            if meta.get("remote") is True or _nonempty_str(meta.get("node")) is not None:
                return None
            agent_id = agent_id or _nonempty_str(meta.get("agent_id"))
            agent_name = agent_name or _nonempty_str(meta.get("agent_name"))
            project_id = project_id or _nonempty_str(meta.get("project_id"))

        return {
            "session_id": session_id,
            "agent_id": agent_id,
            "agent_name": agent_name,
            "project_id": project_id,
        }
    finally:
        if separate_events_conn is not None:
            try:
                separate_events_conn.close()
            except sqlite3.Error:
                pass


async def comment_file_owner_get_impl(
    body: CommentFileOwnerGetArgs, app_handle: "AppHandle",
) -> CommentFileOwnerResult:
    """wire: comments.file_owner_get"""
    from lens.domains.comments.threads import _comment_read

    path = absolute_path(body.path)
    last_writer: dict[str, str | None] | None = None
    with _comment_read() as conn:
        project_id = project_for_path(conn, path)
        state, stored = _read_stored_owner(conn, path)
        if state == "missing":
            migrated = _read_mockup_owner(path)
            if migrated is None and _AUTO_PICK_LAST_WRITER_ENABLED:
                last_writer = _last_file_writer(conn, path)
        else:
            migrated = None

    if state == "stored" and stored is not None:
        return CommentFileOwnerResult(
            path=path,
            storage_kind="record",
            owner=stored,
            source="record",
            project_id=project_id,
            explicitly_cleared=False,
            last_writer=None,
        )
    if state == "cleared":
        return CommentFileOwnerResult(
            path=path,
            storage_kind="record",
            owner=None,
            source="none",
            project_id=project_id,
            explicitly_cleared=True,
            last_writer=None,
        )
    if migrated is not None:
        return CommentFileOwnerResult(
            path=path,
            storage_kind="record",
            owner=_owner_from_handle(migrated),
            source="mockup_owner",
            project_id=project_id,
            explicitly_cleared=False,
            last_writer=None,
        )
    return CommentFileOwnerResult(
        path=path,
        storage_kind="record",
        owner=None,
        source="none",
        project_id=project_id,
        explicitly_cleared=False,
        last_writer=last_writer,
    )


async def comment_file_owner_set_impl(
    body: CommentFileOwnerSetArgs, app_handle: "AppHandle",
) -> CommentFileOwnerResult:
    """wire: comments.file_owner_set"""
    from lens.domains.comments.threads import _CHANGE_CHANNEL, _comment_write

    path = absolute_path(body.path)
    owner = _validate_owner_input(body.owner) if body.owner is not None else None
    now = time.time()

    with _comment_write() as conn:
        project_id = project_for_path(conn, path)
        if owner is not None and owner.direct is not None and project_id is not None:
            raise ValueError("A file in a project must use a project file owner.")
        if owner is None:
            # Store an explicit tombstone so clearing a legacy .mockup-owner file
            # stays unassigned on subsequent reads.
            conn.execute(
                """
                INSERT INTO file_owners (
                    path, owner_kind, owner_id, owner_label,
                    project_id, recipient_kind, recipient_source, recipient_target_id, updated_at
                )
                VALUES (?, 'none', '', '', NULL, NULL, NULL, NULL, ?)
                ON CONFLICT(path) DO UPDATE SET
                    owner_kind = 'none',
                    owner_id = '',
                    owner_label = '',
                    project_id = NULL,
                    recipient_kind = NULL,
                    recipient_source = NULL,
                    recipient_target_id = NULL,
                    updated_at = excluded.updated_at
                """,
                (path, now),
            )
        else:
            rec = owner.recipient
            direct = owner.direct
            conn.execute(
                """
                INSERT INTO file_owners (
                    path, owner_kind, owner_id, owner_label,
                    project_id, recipient_kind, recipient_source, recipient_target_id, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(path) DO UPDATE SET
                    owner_kind = excluded.owner_kind,
                    owner_id = excluded.owner_id,
                    owner_label = excluded.owner_label,
                    project_id = excluded.project_id,
                    recipient_kind = excluded.recipient_kind,
                    recipient_source = excluded.recipient_source,
                    recipient_target_id = excluded.recipient_target_id,
                    updated_at = excluded.updated_at
                """,
                (
                    path,
                    owner.kind,
                    owner.id,
                    owner.label,
                    rec.project_id if rec else None,
                    rec.kind if rec else (direct.provider_id if direct else None),
                    rec.source if rec else (direct.gateway_url if direct else None),
                    rec.target_id if rec else (_owner_target_key(direct) if direct else None),
                    now,
                ),
            )

    emit_change(app_handle, _CHANGE_CHANNEL, {
        "threadId": None,
        "subjectKind": "file",
        "subjectKey": path,
        "change": "file_owner_changed",
    })
    return CommentFileOwnerResult(
        path=path,
        storage_kind="record",
        owner=owner,
        source="none" if owner is None else "record",
        project_id=project_id,
        explicitly_cleared=owner is None,
        last_writer=None,
    )


# ---------------------------------------------------------------------------
# All-unsent enumeration for a file
# ---------------------------------------------------------------------------

async def comment_file_unsent_list_impl(
    body: CommentFileUnsentListArgs, app_handle: "AppHandle",
) -> CommentFileUnsentListResult:
    """wire: comments.file_unsent_list"""
    from lens.domains.comments.threads import (
        _ENTRY_READ_COLUMNS,
        _THREAD_COLUMNS,
        _comment_read,
        _entries_from_rows,
        _thread_from_row,
    )

    path = absolute_path(body.path)
    limit = max(1, min(int(body.limit), _UNSENT_LIMIT_MAX))

    with _comment_read() as conn:
        thread_rows = conn.execute(
            f"""
            SELECT {_THREAD_COLUMNS}
            FROM comment_threads t
            WHERE t.subject_kind = 'file' AND t.subject_key = ? AND t.state = 'open'
            ORDER BY t.ref_number ASC
            """,
            (path,),
        ).fetchall()
        if not thread_rows:
            return CommentFileUnsentListResult(path=path, items=[])

        threads_by_id = {}
        thread_ids: list[str] = []
        for row in thread_rows:
            thread = _thread_from_row(row)
            threads_by_id[thread.id] = thread
            thread_ids.append(thread.id)

        marks = ", ".join("?" for _ in thread_ids)
        entry_rows = conn.execute(
            f"""
            SELECT {_ENTRY_READ_COLUMNS}
            FROM comment_entries
            WHERE thread_id IN ({marks})
              AND source = 'local_user'
              AND kind IN ('note', 'ask')
            ORDER BY created_at ASC, number ASC
            """,
            thread_ids,
        ).fetchall()

        rows_by_thread: dict[str, list[Any]] = {}
        for erow in entry_rows:
            rows_by_thread.setdefault(str(erow[1]), []).append(erow)

        items: list[CommentFileUnsentItem] = []
        for thread_id, erows in rows_by_thread.items():
            thread = threads_by_id[thread_id]
            hydrated = _entries_from_rows(conn, erows, thread)
            for entry in hydrated:
                accepted = any(
                    rec.delivery is not None and rec.delivery.state == "accepted_by_bus"
                    for rec in entry.recipients
                )
                if accepted:
                    continue
                items.append(CommentFileUnsentItem(thread=thread, entry=entry))

        items.sort(key=lambda item: (item.entry.created_at, item.thread.ref, item.entry.number))
        return CommentFileUnsentListResult(path=path, items=items[:limit])


# ---------------------------------------------------------------------------
# Durable batch delivery attempts & atomic multi-snapshot receipts (C39/C40)
# ---------------------------------------------------------------------------

def compute_batch_idempotency_key(snapshot_ids: list[str]) -> str:
    """Deterministic C35/Nexus-compliant idempotency key (<= 128 chars, [A-Za-z0-9._:-]+)."""
    ordered = sorted(snapshot_ids)
    if len(ordered) == 1:
        candidate = f"lens-comment:{ordered[0]}"
        if _BATCH_KEY_RE.fullmatch(candidate):
            return candidate
    digest = hashlib.sha256("\n".join(ordered).encode("utf-8")).hexdigest()
    return f"lens-comment-batch:{digest}"


def _load_batch(conn: Any, batch_id: str) -> CommentDeliveryBatch | None:
    from lens.domains.comments.threads import _identity, _project_ms

    row = conn.execute(
        """
        SELECT id, path, idempotency_key, project_id, recipient_kind, recipient_source,
               recipient_target_id, recipient_label, message_body, state,
               provider_id, message_id, detail, created_at, updated_at
        FROM comment_delivery_batches
        WHERE id = ?
        """,
        (batch_id,),
    ).fetchone()
    if row is None:
        return None
    (
        bid, path, idem_key, project_id, rec_kind, rec_source, rec_target,
        rec_label, body, state, provider_id, message_id, detail, created_at, updated_at,
    ) = row
    member_rows = conn.execute(
        """
        SELECT ordinal, entry_recipient_id, thread_id, entry_id
        FROM comment_delivery_batch_members
        WHERE batch_id = ?
        ORDER BY ordinal ASC
        """,
        (batch_id,),
    ).fetchall()
    members = [
        CommentDeliveryBatchMember(
            ordinal=int(m[0]),
            entry_recipient_id=str(m[1]),
            thread_id=str(m[2]),
            entry_id=str(m[3]),
        )
        for m in member_rows
    ]
    return CommentDeliveryBatch(
        id=str(bid),
        path=str(path),
        idempotency_key=str(idem_key),
        recipient=_identity(project_id, rec_kind, rec_source, rec_target),
        recipient_label=str(rec_label),
        message_body=str(body),
        state=str(state),
        provider_id=None if provider_id is None else str(provider_id),
        message_id=None if message_id is None else str(message_id),
        detail=str(detail or ""),
        members=members,
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
    )


def _append_snapshot_receipt_in_tx(
    conn: Any,
    snapshot_id: str,
    state: str,
    provider_id: str | None,
    message_id: str | None,
    detail: str,
    now: float,
) -> bool:
    """Append an idempotent receipt row for one snapshot inside an open write transaction."""
    from lens.domains.comments.threads import _RECEIPT_COLUMNS

    latest = conn.execute(
        f"""
        SELECT {_RECEIPT_COLUMNS} FROM comment_entry_receipts
        WHERE entry_recipient_id = ?
        ORDER BY number DESC
        LIMIT 1
        """,
        (snapshot_id,),
    ).fetchone()
    if latest is not None and (latest[3], latest[4], latest[5], latest[6]) == (
        state, provider_id, message_id, detail,
    ):
        return False
    (last,) = conn.execute(
        "SELECT MAX(number) FROM comment_entry_receipts WHERE entry_recipient_id = ?",
        (snapshot_id,),
    ).fetchone()
    receipt_id = uuid.uuid4().hex
    conn.execute(
        f"INSERT INTO comment_entry_receipts ({_RECEIPT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (receipt_id, snapshot_id, int(last or 0) + 1, state, provider_id, message_id, detail, now),
    )
    return True


def _check_batch_replay(
    conn: Any, existing: CommentDeliveryBatch, body: CommentDeliveryBatchPrepareArgs,
    path: str, recipient: CommentRecipientIdentity, snapshots: set[str],
) -> None:
    review = existing.idempotency_key.startswith(REVIEW_BATCH_KEY_PREFIX)
    if review != (body.review_snapshot is not None):
        raise RuntimeError("These comments already belong to a different kind of delivery batch. Retry the original send.")
    if review:
        saved_ids = {member.entry_recipient_id for member in existing.members}
        if (
            path != existing.path or recipient != existing.recipient
            or not snapshots.issubset(saved_ids) or (not body.replay_only and snapshots != saved_ids)
            or review_batch_key(list(saved_ids)) != existing.idempotency_key
        ):
            raise RuntimeError("These comments already belong to a different document review batch. Retry the original send.")
    elif recipient.project_id == "" and len(existing.members) == 1 and existing.state != "accepted_by_bus":
        _check_file_owner_singleton_message(conn, existing.members[0].entry_recipient_id, existing.message_body)


async def comment_batch_prepare_impl(
    body: CommentDeliveryBatchPrepareArgs, app_handle: "AppHandle",
) -> CommentDeliveryBatchPrepareResult:
    """wire: comments.batch_prepare"""
    from lens.domains.comments.threads import _comment_write

    path = absolute_path(body.path)
    review = body.review_snapshot
    if review is not None and (review_document_kind(path) is None or os.path.realpath(path) != path):
        raise ValueError("A review batch requires the exact resolved path of a PDF or HTML document.")
    if not body.members:
        raise ValueError("Batch delivery requires at least one admitted comment recipient.")
    if len(body.members) > _UNSENT_LIMIT_MAX:
        raise ValueError(f"Batch delivery cannot exceed {_UNSENT_LIMIT_MAX} comments.")

    recipient_label = single_line_text(body.recipient_label, "recipient_label", max_len=120, required=True)
    direct = body.recipient.project_id == ""
    endpoint = None
    if direct:
        kind = body.recipient.kind
        if not kind.startswith(FILE_OWNER_RECIPIENT_PREFIX):
            raise ValueError("A batch without a project must use a standalone file owner.")
        endpoint = _decode_file_owner_endpoint(
            kind.removeprefix(FILE_OWNER_RECIPIENT_PREFIX), body.recipient.source, body.recipient.target_id,
        )
    rec = CommentRecipientIdentity(
        project_id="" if direct else single_line_text(body.recipient.project_id, "project_id", max_len=128, required=True),
        kind=single_line_text(body.recipient.kind, "recipient kind", max_len=64, required=True),
        source=single_line_text(body.recipient.source, "recipient source", max_len=512, required=True),
        target_id=single_line_text(body.recipient.target_id, "recipient target_id", max_len=256, required=True),
    )
    message_body = body.message_body if isinstance(body.message_body, str) else ""
    if review is not None:
        if message_body:
            raise ValueError("Review batch messages are built from the saved comments.")
    elif not body.replay_only:
        if not message_body.strip():
            raise ValueError("Batch delivery message cannot be empty.")
        if len(message_body) > _BATCH_MESSAGE_MAX:
            raise ValueError(
                f"Batch message exceeds the {_BATCH_MESSAGE_MAX:,}-character send limit. "
                "Send fewer comments at a time or send individually."
            )

    seen_snapshots: set[str] = set()
    members: list[tuple[str, str, str]] = []
    for item in body.members:
        snap_id = entity_id(item.entry_recipient_id, "comment recipient id")
        thread_id = entity_id(item.thread_id, "comment thread id")
        entry_id = entity_id(item.entry_id, "comment entry id")
        if snap_id in seen_snapshots:
            raise ValueError(f"Duplicate comment recipient in batch: {snap_id}")
        seen_snapshots.add(snap_id)
        members.append((snap_id, thread_id, entry_id))

    snapshot_ids = [m[0] for m in members]
    now = time.time()

    with _comment_write() as conn:
        if direct and project_for_path(conn, path) is not None:
            raise RuntimeError("File-owner delivery is only for a standalone file.")
        # Verify every member snapshot exists and matches its (thread, entry, recipient).
        notes: list[ReviewBatchNote] = []
        has_file_mark_member = False
        for snap_id, thread_id, entry_id in members:
            snap = conn.execute(
                """
                SELECT r.entry_id, e.thread_id, r.project_id, r.kind, r.source, r.target_id,
                       t.project_id, t.subject_kind, t.subject_key
                FROM comment_entry_recipients r
                JOIN comment_entries e ON e.id = r.entry_id
                LEFT JOIN comment_threads t ON t.id = e.thread_id
                WHERE r.id = ?
                """,
                (snap_id,),
            ).fetchone()
            if snap is None:
                raise RuntimeError(f"comment recipient not found: {snap_id}")
            if str(snap[0]) != entry_id or str(snap[1]) != thread_id:
                raise RuntimeError(f"comment recipient {snap_id} does not match thread/entry")
            if (str(snap[2]), str(snap[3]), str(snap[4]), str(snap[5])) != (
                rec.project_id, rec.kind, rec.source, rec.target_id,
            ):
                raise RuntimeError(f"comment recipient {snap_id} does not match batch recipient")
            if direct and (snap[6] is not None or snap[7] not in ("file", "file_mark") or snap[8] != path):
                raise RuntimeError(f"comment recipient {snap_id} does not belong to this standalone file")
            if snap[7] == "file_mark":
                has_file_mark_member = True
            if review is not None:
                if snap[7] != "file_mark" or snap[8] != path:
                    raise RuntimeError("A review batch can only contain admitted notes on this document.")
                notes.append(read_review_batch_note(conn, path, snap_id, thread_id, entry_id))

        # Check for ANY existing durable batch containing any of these snapshots.
        # Once a batch claims a snapshot, its key stays immutable so retries or
        # disconnected failures can never re-key previously attempted members.
        marks = ", ".join("?" for _ in snapshot_ids)
        overlapping = conn.execute(
            f"""
            SELECT DISTINCT b.id, b.state
            FROM comment_delivery_batches b
            JOIN comment_delivery_batch_members m ON m.batch_id = b.id
            WHERE m.entry_recipient_id IN ({marks})
            ORDER BY CASE b.state
                WHEN 'accepted_by_bus' THEN 0
                WHEN 'pending' THEN 1
                WHEN 'unknown' THEN 2
                ELSE 3
            END, b.created_at ASC
            """,
            snapshot_ids,
        ).fetchall()

        if overlapping:
            batch_ids = [str(row[0]) for row in overlapping]
            if len(batch_ids) > 1:
                raise RuntimeError(
                    "Selected comments belong to multiple existing delivery batches. "
                    "Retry or refresh before sending."
                )
            existing_id = batch_ids[0]
            existing = _load_batch(conn, existing_id)
            assert existing is not None
            _check_batch_replay(conn, existing, body, path, rec, seen_snapshots)
            # Self-heal: if the durable batch was already accepted, ensure every member has its receipt.
            if existing.state == "accepted_by_bus" and existing.provider_id and existing.message_id:
                for member in existing.members:
                    _append_snapshot_receipt_in_tx(
                        conn,
                        member.entry_recipient_id,
                        "accepted_by_bus",
                        existing.provider_id,
                        existing.message_id,
                        existing.detail,
                        now,
                    )
            return CommentDeliveryBatchPrepareResult(batch=existing, replayed=True)

        if body.replay_only:
            resumable = False
            if review is not None and all(note.open for note in notes):
                has_claim = conn.execute(
                    f"SELECT 1 FROM comment_dispatch_claims WHERE entry_recipient_id IN ({marks}) LIMIT 1",
                    snapshot_ids,
                ).fetchone()
                has_receipt = conn.execute(
                    f"SELECT 1 FROM comment_entry_receipts WHERE entry_recipient_id IN ({marks}) LIMIT 1",
                    snapshot_ids,
                ).fetchone()
                resumable = has_claim is None and has_receipt is None
            return CommentDeliveryBatchPrepareResult(batch=None, replayed=False, resumable=resumable)

        # Compute deterministic bounded C35/Nexus idempotency key.
        idem_key = review_batch_key(snapshot_ids) if review is not None else compute_batch_idempotency_key(snapshot_ids)
        if not _BATCH_KEY_RE.fullmatch(idem_key):
            raise RuntimeError("Computed batch delivery key is not valid.")

        # Inverse dispatch identity fence: a snapshot that already has a durable
        # standalone dispatch claim (even if its local receipt failed to save!)
        # or a legacy unknown receipt must never be re-keyed into a new batch.
        for snap_id, _thread_id, _entry_id in members:
            claim = conn.execute(
                "SELECT dispatch_key FROM comment_dispatch_claims WHERE entry_recipient_id = ?",
                (snap_id,),
            ).fetchone()
            if claim is not None and str(claim[0]) != idem_key:
                raise RuntimeError(
                    "One or more comments already have a claimed individual send attempt. "
                    "Retry from that thread instead of bundling into a new batch."
                )
            if review is not None:
                attempted = conn.execute(
                    "SELECT 1 FROM comment_entry_receipts WHERE entry_recipient_id = ? LIMIT 1", (snap_id,),
                ).fetchone()
                if attempted is not None:
                    raise RuntimeError("A review comment already has a delivery attempt. Retry the original send.")
                continue
            if idem_key == f"lens-comment:{snap_id}":
                continue
            standalone_unknown = conn.execute(
                """
                SELECT 1 FROM comment_entry_receipts
                WHERE entry_recipient_id = ? AND state = 'unknown'
                  AND NOT EXISTS (
                      SELECT 1 FROM comment_entry_receipts acc
                      WHERE acc.entry_recipient_id = ? AND acc.state = 'accepted_by_bus'
                  )
                LIMIT 1
                """,
                (snap_id, snap_id),
            ).fetchone()
            if standalone_unknown is not None:
                raise RuntimeError(
                    "One or more comments already have an unconfirmed individual send attempt. "
                    "Retry from that thread instead of bundling into a new batch."
                )

        # If a durable batch already exists with this exact key, replay it verbatim.
        prior_same_key = conn.execute(
            "SELECT id FROM comment_delivery_batches WHERE idempotency_key = ?",
            (idem_key,),
        ).fetchone()
        if prior_same_key is not None:
            existing = _load_batch(conn, str(prior_same_key[0]))
            assert existing is not None
            _check_batch_replay(conn, existing, body, path, rec, seen_snapshots)
            return CommentDeliveryBatchPrepareResult(batch=existing, replayed=True)

        if review is not None:
            if not all(note.open for note in notes):
                raise RuntimeError("Only open review marks can be sent.")
            if len({note.mark for note in notes}) != len(notes):
                raise RuntimeError("A review batch needs one comment per marked note.")
            if direct:
                # A visual singleton has its own key, but still only takes
                # current admissions whose immutable original bytes are known.
                for snapshot_id in snapshot_ids:
                    require_file_owner_envelope(conn, snapshot_id)
                local_agent = endpoint is not None and endpoint.provider_id == "lens.nexus" and endpoint.node is None
            else:
                if not all(note.current_link for note in notes):
                    raise RuntimeError("A review comment no longer has its original project link.")
                local_agent = rec.kind == "nexus-agent" and all(note.nexus_link for note in notes)
            allows_attachment = local_agent and is_loopback_gateway(rec.source)
            if review.sha256 is not None and not allows_attachment:
                raise ValueError("This file owner cannot receive a local review snapshot.")
            # T-1128: a screenshot is opt-in. No hash means a text-only send, never an error.
            attachment = verified_review_snapshot(review.sha256) if review.sha256 is not None else None
            message_body = build_review_batch_message(
                path, notes, attachment,
                image_withheld=review.requested and attachment is None and not allows_attachment,
            )
            if len(message_body) > _BATCH_MESSAGE_MAX:
                raise ValueError(f"Review batch exceeds the {_BATCH_MESSAGE_MAX:,}-character send limit.")
        elif direct:
            if has_file_mark_member:
                _, stored_owner = _read_stored_owner(conn, path)
                if stored_owner is None or stored_owner.direct != endpoint:
                    raise RuntimeError("Direct review delivery requires the marked-page batch path.")
            if len(snapshot_ids) == 1:
                # A singleton and an individual dispatch share the same key.
                _check_file_owner_singleton_message(conn, snapshot_ids[0], message_body)
            else:
                # A legacy admission with no frozen message cannot prove that
                # its original bytes are known. Do not wrap it in a new key.
                for snapshot_id in snapshot_ids:
                    require_file_owner_envelope(conn, snapshot_id)

        batch_id = uuid.uuid4().hex
        conn.execute(
            """
            INSERT INTO comment_delivery_batches (
                id, path, idempotency_key, project_id, recipient_kind, recipient_source,
                recipient_target_id, recipient_label, message_body, state,
                provider_id, message_id, detail, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, '', ?, ?)
            """,
            (
                batch_id,
                path,
                idem_key,
                rec.project_id,
                rec.kind,
                rec.source,
                rec.target_id,
                recipient_label,
                message_body,
                now,
                now,
            ),
        )
        for ordinal, (snap_id, thread_id, entry_id) in enumerate(members):
            conn.execute(
                """
                INSERT INTO comment_delivery_batch_members (
                    batch_id, ordinal, entry_recipient_id, thread_id, entry_id
                )
                VALUES (?, ?, ?, ?, ?)
                """,
                (batch_id, ordinal, snap_id, thread_id, entry_id),
            )
            conn.execute(
                """
                INSERT INTO comment_dispatch_claims (
                    entry_recipient_id, dispatch_key, batch_id, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(entry_recipient_id) DO UPDATE SET
                    batch_id = COALESCE(comment_dispatch_claims.batch_id, excluded.batch_id),
                    updated_at = excluded.updated_at
                """,
                (snap_id, idem_key, batch_id, now, now),
            )
        created = _load_batch(conn, batch_id)
        assert created is not None
        return CommentDeliveryBatchPrepareResult(batch=created, replayed=False)


async def comment_batch_record_receipt_impl(
    body: CommentDeliveryBatchReceiptArgs, app_handle: "AppHandle",
) -> CommentDeliveryBatch:
    """wire: comments.batch_record_receipt"""
    from lens.domains.comments.threads import (
        _CHANGE_CHANNEL,
        _DETAIL_MAX,
        _MESSAGE_ID_MAX,
        _RECEIPT_STATES,
        _TOKEN,
        _comment_write,
        _require_thread,
        _stage_change,
    )

    batch_id = entity_id(body.batch_id, "comment delivery batch id")
    if body.state not in _RECEIPT_STATES:
        raise RuntimeError("invalid receipt state: must be not_sent, accepted_by_bus, failed or unknown")
    provider_id = body.provider_id
    if provider_id is not None and not _TOKEN.fullmatch(provider_id):
        raise RuntimeError("invalid receipt provider_id")
    message_id = (
        None
        if body.message_id is None
        else single_line_text(body.message_id, "receipt message_id", max_len=_MESSAGE_ID_MAX, required=True)
    )
    if body.state == "accepted_by_bus" and (provider_id is None or message_id is None):
        raise RuntimeError("accepted_by_bus needs provider_id and message_id")
    if body.state == "not_sent" and message_id is not None:
        raise RuntimeError("not_sent cannot carry a message_id")
    detail = multiline_text(body.detail or "", "receipt detail", max_len=_DETAIL_MAX)
    now = time.time()
    notices: list[dict[str, Any] | None] = []

    with _comment_write() as conn:
        batch = _load_batch(conn, batch_id)
        if batch is None:
            raise RuntimeError(f"comment delivery batch not found: {batch_id}")
        if not batch.members:
            raise RuntimeError(f"comment delivery batch has no members: {batch_id}")
        if (
            batch.recipient.project_id == "" and provider_id is not None
            and batch.recipient.kind != FILE_OWNER_RECIPIENT_PREFIX + provider_id
        ):
            raise RuntimeError("Receipt provider does not match the file owner.")

        member_ids = [m.entry_recipient_id for m in batch.members]

        if batch.state == "accepted_by_bus":
            if (batch.state, batch.provider_id, batch.message_id, batch.detail) == (
                body.state, provider_id, message_id, detail,
            ):
                for member in batch.members:
                    _append_snapshot_receipt_in_tx(
                        conn, member.entry_recipient_id, body.state, provider_id, message_id, detail, now,
                    )
                return batch
            raise RuntimeError("Cannot overwrite an already accepted delivery batch.")

        # Enforce C39 provider message-id exclusivity against all snapshots and batches outside this batch.
        if message_id is not None:
            marks = ", ".join("?" for _ in member_ids)
            foreign_receipt = conn.execute(
                f"""
                SELECT 1 FROM comment_entry_receipts
                WHERE provider_id IS ? AND message_id = ? AND entry_recipient_id NOT IN ({marks})
                LIMIT 1
                """,
                [provider_id, message_id, *member_ids],
            ).fetchone()
            if foreign_receipt is not None:
                raise RuntimeError(f"message {message_id} already belongs to another comment recipient")
            foreign_batch = conn.execute(
                """
                SELECT 1 FROM comment_delivery_batches
                WHERE provider_id IS ? AND message_id = ? AND id <> ?
                LIMIT 1
                """,
                (provider_id, message_id, batch_id),
            ).fetchone()
            if foreign_batch is not None:
                raise RuntimeError(f"message {message_id} already belongs to another comment delivery batch")

        # A claimed batch (`pending` or `unknown`) can already have been
        # dispatched upstream (e.g. its first receipt failed to save). Never
        # downgrade `pending` or `unknown` to `failed` on a pre-dispatch refusal.
        preserve_uncertainty = batch.state in ("pending", "unknown") and body.state in ("failed", "not_sent")
        effective_receipt_state = "unknown" if preserve_uncertainty else body.state
        stored_state = "unknown" if preserve_uncertainty else ("pending" if body.state == "not_sent" else body.state)
        stored_detail = detail or batch.detail if preserve_uncertainty else detail
        conn.execute(
            """
            UPDATE comment_delivery_batches
            SET state = ?, provider_id = ?, message_id = ?, detail = ?, updated_at = ?
            WHERE id = ?
            """,
            (stored_state, provider_id, message_id, stored_detail, now, batch_id),
        )

        for member in batch.members:
            appended = _append_snapshot_receipt_in_tx(
                conn,
                member.entry_recipient_id,
                effective_receipt_state,
                provider_id,
                message_id,
                stored_detail,
                now,
            )
            if appended:
                thread = _require_thread(conn, member.thread_id)
                # A ticket or decision discussion's receipt rides the board
                # lane (T-1170 B3); a file's keeps its notice after commit.
                notices.append(_stage_change(
                    conn, thread, "receipt", entryId=member.entry_id, recipientId=member.entry_recipient_id,
                ))

        updated = _load_batch(conn, batch_id)
        assert updated is not None

    for notice in notices:
        if notice is not None:
            emit_change(app_handle, _CHANGE_CHANNEL, notice)
    return updated
