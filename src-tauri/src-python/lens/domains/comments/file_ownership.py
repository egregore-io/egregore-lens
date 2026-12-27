"""Synthetic file ownership storage and the read-only list of a file's unsent comments.

Ownership rules (per Operator's ruling):
- File ownership is synthetic metadata indicating which agent should answer
  comments on a file. It lives strictly in Lens SQLite (``file_owners``), keyed
  by absolute file path, and NEVER writes to, renames, or chmods any file on disk.
- When no ``file_owners`` row exists for a path, a bounded read-only legacy
  fallback checks an adjacent ``.mockup-owner`` sidecar. Explicitly clearing an
  owner stores an ``owner_kind = 'none'`` tombstone so a cleared file does not
  resurrect its legacy ``.mockup-owner`` value.

``comments.file_unsent_list`` enumerates every open ``local_user`` note or ask on a
file that no recipient has accepted yet (no ``accepted_by_bus`` receipt on any of its
recipient rows, ever): a saved comment not yet sent, or one whose every send Nexus
refused. Sending is the renderer's plain per-recipient Nexus send;
the durable batch verbs are gone.
"""
from __future__ import annotations

import json
import posixpath
import re
import sqlite3
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from lens import appspace
from lens.bridge_events import emit_change
from lens.domains.comments.file_threads import project_for_path
from lens.domains.comments.subjects import absolute_path
from lens.domains.projects.action_board_rules import single_line_text
from lens.session_meta import SessionMetaStore
from lens.schemas import (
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
_UNSENT_LIMIT_MAX = 200
_LAST_WRITER_EVENT_LIMIT = 500
# (Manager m_dceeffbc): gate automatic file-owner auto-pick OFF until the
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
_PAGE_HEADER_MAX_BYTES = 16 * 1024
_PAGE_SUFFIXES = frozenset({".md", ".markdown"})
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


def page_header_author(text: str) -> str | None:
    """The ``author:`` of a page's leading ``---`` header, as a handle, else None.

    Only a top-level key counts (an indented ``author:`` under another key is
    not the page's author).
    """
    lines = str(text or "").splitlines()
    if not lines or lines[0].strip() != "---":
        return None
    for line in lines[1:]:
        if line.strip() == "---":
            return None
        if not line or line[0] in (" ", "\t") or ":" not in line:
            continue
        key, value = line.split(":", 1)
        if key.strip().lower() == "author":
            return _normalize_handle(value)
    return None


def _read_page_author(path: str) -> str | None:
    """Bounded read-only fallback to a Markdown page's header ``author:``."""
    page = Path(path)
    if page.suffix.lower() not in _PAGE_SUFFIXES:
        return None
    try:
        if page.is_symlink() or not page.is_file():
            return None
        with page.open("rb") as handle:
            raw = handle.read(_PAGE_HEADER_MAX_BYTES)
    except OSError:
        return None
    return page_header_author(raw.decode("utf-8", errors="replace"))


def _owner_from_handle(handle: str) -> CommentFileOwner:
    if handle.lower() == "operator":
        return CommentFileOwner(kind="human", id="operator", label="Operator", recipient=None)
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
    return _stored_owner_row(row)


def _stored_owner_row(row: Any) -> tuple[str, CommentFileOwner | None]:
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


def _payload_paths(payload: dict[str, Any]) -> set[str] | None:
    """None means no path key. A malformed end path still overrides the start."""
    paths = [_normalize_candidate_path(container[key]) for container in _payload_containers(payload)
             for key in _TOOL_PATH_KEYS if key in container]
    return {path for path in paths if path} if paths else None


def _event_call_id(payload: dict[str, Any]) -> str | None:
    return _nonempty_str(payload.get("tool_call_id") or payload.get("call_id"))


def _event_is_remote(payload: dict[str, Any] | None) -> bool:
    if not payload:
        return False
    return payload.get("remote") is True or _nonempty_str(payload.get("node")) is not None


def _completed_write_paths(
    end_payload: dict[str, Any],
    start_payload: dict[str, Any] | None,
) -> set[str]:
    """Match ONLY a positively completed write/edit (`tool_end` with `ok is True`)."""
    if end_payload.get("ok") is not True:
        return set()
    if _event_is_remote(end_payload) or _event_is_remote(start_payload):
        return set()
    tool_name = (
        end_payload.get("name")
        or end_payload.get("tool_name")
        or end_payload.get("tool")
        or (start_payload.get("name") if start_payload else None)
        or (start_payload.get("tool_name") if start_payload else None)
        or (start_payload.get("tool") if start_payload else None)
    )
    if not _is_write_tool(tool_name):
        return set()
    paths = _payload_paths(end_payload)
    if paths is None and start_payload is not None:
        paths = _payload_paths(start_payload)
    return paths or set()


_WriterEvent = tuple[str, dict[str, Any], dict[str, Any] | None]


def _find_matching_writer_events(event_conn: Any, targets: set[str]) -> dict[str, _WriterEvent]:
    """Scan the bounded event window once, newest first, for every requested path."""
    matches: dict[str, _WriterEvent] = {}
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
        return matches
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
        for path in _completed_write_paths(payload, start_payload) & targets:
            matches.setdefault(path, (sid, payload, start_payload))
        if len(matches) == len(targets):
            break
    return matches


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
    """The same exact-path lookup serves the single-file and project-list readers."""
    target = _normalize_candidate_path(normalized_path)
    return _last_file_writers(conn, {target}).get(target) if target else None


def _last_file_writers(conn: Any, targets: set[str]) -> dict[str, dict[str, str | None]]:
    if not targets:
        return {}
    matches: dict[str, _WriterEvent] = {}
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
            matches = _find_matching_writer_events(conn, targets)

        if len(matches) < len(targets):
            from lens.plugin.data import DataLayerError, open_relational_handle

            events_db = appspace.CACHE_ROOT / "session-events.sqlite3"
            try:
                if events_db.is_file():
                    events_handle = open_relational_handle(
                        owner_plugin="core",
                        slug="session-event-store",
                        tables=("session_events",),
                        durability="product",
                        storage_class="durable",
                        retention="keep",
                        path_override=events_db,
                    )
                    separate_events_conn = events_handle.open(mode="ro", timeout=1.0, isolation_level="")
                    matches.update(_find_matching_writer_events(separate_events_conn, targets - matches.keys()))
            except (sqlite3.Error, DataLayerError, OSError):
                pass

        result: dict[str, dict[str, str | None]] = {}
        sessions = {}
        for path, event in matches.items():
            sid, payload, start = event
            if sid not in sessions:
                sessions[sid] = _writer_session(conn, separate_events_conn, sid)
            if sessions[sid] is None:
                continue
            session, ui_project, meta = sessions[sid]
            def value(key: str) -> str | None:
                return (session.get(key) or _nonempty_str(payload.get(key))
                        or _nonempty_str((start or {}).get(key))
                        or (ui_project if key == "project_id" else None)
                        or _nonempty_str(meta.get(key)))

            result[path] = {"session_id": sid, "agent_id": value("agent_id"),
                            "agent_name": value("agent_name"), "project_id": value("project_id")}
        return result
    finally:
        if separate_events_conn is not None:
            try:
                separate_events_conn.close()
            except sqlite3.Error:
                pass


def _writer_session(conn: Any, events: Any, session_id: str):
    """Hydrate session metadata once per distinct writing session within this request."""
    meta = SessionMetaStore(appspace.LENS_DATA_HOME / "sessions").read_optional(session_id) or {}
    if _event_is_remote(meta):
        return None
    session = {}
    for db_conn in (conn, events):
        if db_conn is not None:
            values = _read_sessions_table_row(db_conn, session_id)
            for key, value in zip(("agent_id", "agent_name", "project_id"), values):
                if value:
                    session[key] = value
    ui_project = None
    if "project_id" not in session:
        try:
            ui_row = conn.execute(
                "SELECT project_id FROM session_ui WHERE session_id = ? LIMIT 1", (session_id,),
            ).fetchone()
            if ui_row is not None:
                ui_project = _nonempty_str(ui_row[0])
        except sqlite3.Error:
            pass
    return session, ui_project, meta


def page_last_writers(project_id: str, paths: list[str]) -> dict[str, str]:
    """Read-only display provenance. Never sets ownership or chooses a recipient."""
    from lens.domains.comments.threads import _comment_read

    targets = {key: path for path in paths if (key := _normalize_candidate_path(path))}
    try:
        with _comment_read() as conn:
            writers = _last_file_writers(conn, set(targets))
    except (sqlite3.Error, OSError, RuntimeError, ValueError):
        return {}
    return {
        targets[path]: name for path, writer in writers.items()
        if writer["project_id"] in (None, project_id)
        and (name := writer["agent_name"] or writer["agent_id"])
    }


def _comment_file_owner_get_sync(body: CommentFileOwnerGetArgs) -> CommentFileOwnerResult:
    from lens.domains.comments.threads import _comment_read

    path = absolute_path(body.path)
    last_writer: dict[str, str | None] | None = None
    with _comment_read() as conn:
        project_id = project_for_path(conn, path)
        state, stored = _read_stored_owner(conn, path)
        if state == "missing":
            author = _read_page_author(path)
            migrated = author or _read_mockup_owner(path)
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
            source="page_author" if author else "mockup_owner",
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


async def comment_file_owner_get_impl(
    body: CommentFileOwnerGetArgs, app_handle: "AppHandle",
) -> CommentFileOwnerResult:
    """wire: comments.file_owner_get"""
    from lens.stores.blocking import run_blocking

    return await run_blocking(_comment_file_owner_get_sync, body)


def page_owners(
    pages: list[tuple[str, str | None]], *, cleared: set[str] | None = None,
) -> dict[str, tuple[str | None, str]]:
    """The owner each page shows, by the same rule as ``comments.file_owner_get``.

    ``pages`` is ``(absolute path, header author)`` with the header already
    read by the caller. Returns ``path -> (owner label or None, source)``:
    the stored owner (``record``); nobody once cleared (``none``); else the
    header author (``page_author``); else the ``.mockup-owner`` sidecar.
    Without a comment store the stored rows read as missing.
    """
    stored: dict[str, tuple[str, CommentFileOwner | None]] = {}
    if pages:
        try:
            from lens.domains.comments.threads import _comment_read

            with _comment_read() as conn:
                for start in range(0, len(pages), 500):
                    paths = [path for path, _ in pages[start:start + 500]]
                    marks = ",".join("?" for _ in paths)
                    for row in conn.execute(
                        f"""SELECT path, owner_kind, owner_id, owner_label, project_id,
                                   recipient_kind, recipient_source, recipient_target_id
                            FROM file_owners WHERE path IN ({marks})""",
                        paths,
                    ):
                        stored[row[0]] = _stored_owner_row(row[1:])
        except Exception:
            stored = {}
    result: dict[str, tuple[str | None, str]] = {}
    sidecars: dict[Path, str | None] = {}
    for path, author in pages:
        state, owner = stored.get(path, ("missing", None))
        if state == "stored" and owner is not None:
            result[path] = (owner.label or owner.id, "record")
            continue
        if state == "cleared":
            if cleared is not None:
                cleared.add(path)
            result[path] = (None, "none")
            continue
        handle = _normalize_handle(author)
        if handle is not None:
            result[path] = (_owner_from_handle(handle).label, "page_author")
            continue
        folder = Path(path).parent
        if folder not in sidecars:
            sidecars[folder] = _read_mockup_owner(path)
        migrated = sidecars[folder]
        result[path] = ((_owner_from_handle(migrated).label, "mockup_owner") if migrated else (None, "none"))
    return result


async def comment_file_owner_set_impl(
    body: CommentFileOwnerSetArgs, app_handle: "AppHandle",
) -> CommentFileOwnerResult:
    """wire: comments.file_owner_set"""
    from lens.domains.comments.threads import _CHANGE_CHANNEL, _comment_write

    path = absolute_path(body.path)
    owner = _validate_owner_input(body.owner) if body.owner is not None else None
    now = time.time()

    with _comment_write(after_move="refused") as conn:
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

def _comment_file_unsent_list_sync(body: CommentFileUnsentListArgs) -> CommentFileUnsentListResult:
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

        # Sent: any recipient row of the comment was ever accepted by Nexus (a later
        # failed send to someone else, or to the same agent, does not unsend it).
        sent = {
            str(row[0])
            for row in conn.execute(
                f"""
                SELECT DISTINCT s.entry_id FROM comment_entry_recipients s
                JOIN comment_entries e ON e.id = s.entry_id
                WHERE e.thread_id IN ({marks})
                  AND EXISTS (SELECT 1 FROM comment_entry_receipts r
                              WHERE r.entry_recipient_id = s.id AND r.state = 'accepted_by_bus')
                """,
                thread_ids,
            ).fetchall()
        }
        rows_by_thread: dict[str, list[Any]] = {}
        for erow in entry_rows:
            rows_by_thread.setdefault(str(erow[1]), []).append(erow)

        items: list[CommentFileUnsentItem] = []
        for thread_id, erows in rows_by_thread.items():
            thread = threads_by_id[thread_id]
            for entry in _entries_from_rows(conn, erows, thread):
                if entry.id not in sent:
                    items.append(CommentFileUnsentItem(thread=thread, entry=entry))

        items.sort(key=lambda item: (item.entry.created_at, item.thread.ref, item.entry.number))
        return CommentFileUnsentListResult(path=path, items=items[:limit])


async def comment_file_unsent_list_impl(
    body: CommentFileUnsentListArgs, app_handle: "AppHandle",
) -> CommentFileUnsentListResult:
    """wire: comments.file_unsent_list"""
    from lens.stores.blocking import run_blocking

    return await run_blocking(_comment_file_unsent_list_sync, body)
