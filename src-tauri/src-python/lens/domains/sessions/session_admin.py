"""Session admin helpers for the sessions domain.

Filesystem metadata reads/writes, PACT projection queries, and UI-state
management. No agent, no session_manager beyond reading current_session_id,
no runtime_registry.
"""

from __future__ import annotations

import asyncio
import logging
import re
import shutil
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from lens.appspace import SESSIONS_ROOT
from lens.context_artifact_reader import (
    lens_ui_projection_from_artifacts,
    pact_stream_from_artifacts,
)
from lens.protocol import CHAT_TOOL_EVENT_KINDS
from lens.schemas import (
    ArchiveSessionArgs,
    DeleteSessionArgs,
    GenerateSessionTitleArgs,
    InitArgs,
    InitResult,
    LensProjectionWindowArgs,
    NavigationArgs,
    PactStreamArgs,
    RenameSessionArgs,
    ReserveBranchSessionArgs,
    RewindSessionArgs,
    RewindSessionResult,
    SessionDetailsArgs,
    SessionDetailsResult,
    SessionListResult,
    SessionMeta,
    SessionScopedArgs,
)
from lens.session_meta import SessionMetaStore
from lens.stores.event_store import SessionEventStore
from lens.stores.scaffold_cache import (
    _connect_ui_cache_db,
    _validate_cache_session_id,
)
from lens.stores.ui_cache import SessionUiCache

logger = logging.getLogger(__name__)


SESSION_LIFECYCLE_SCHEMA = "lens.session_lifecycle.v1"


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _read_session_meta(session_dir: Path) -> dict[str, Any] | None:
    return SessionMetaStore(session_dir.parent).read_optional_dir(
        session_dir,
        log_context="session",
    )


def _read_session_ui(session_id: str) -> dict[str, Any] | None:
    session_id = _validate_cache_session_id(session_id)
    try:
        with _connect_ui_cache_db() as conn:
            row = conn.execute(
                """
                SELECT title, title_source, project_id, archived_at, created_at, updated_at
                FROM session_ui
                WHERE session_id = ?
                """,
                (session_id,),
            ).fetchone()
    except Exception:
        logger.exception("[session-ui] failed to read sqlite row for %s", session_id)
        return None
    if row is None:
        return None
    title, title_source, project_id, archived_at, created_at, updated_at = row
    return {
        "title": title,
        "title_source": title_source,
        "project_id": project_id,
        "archived_at": archived_at,
        "created_at": created_at,
        "updated_at": updated_at,
    }


def _read_session_ui_map() -> dict[str, dict[str, Any]]:
    try:
        with _connect_ui_cache_db() as conn:
            rows = conn.execute(
                """
                SELECT session_id, title, title_source, project_id, archived_at, created_at, updated_at
                FROM session_ui
                """
            ).fetchall()
    except Exception:
        logger.exception("[session-ui] failed to read sqlite title map")
        return {}
    out: dict[str, dict[str, Any]] = {}
    for session_id, title, title_source, project_id, archived_at, created_at, updated_at in rows:
        out[str(session_id)] = {
            "title": title,
            "title_source": title_source,
            "project_id": project_id,
            "archived_at": archived_at,
            "created_at": created_at,
            "updated_at": updated_at,
        }
    return out


def _write_session_ui_title(session_id: str, title: str, source: str) -> None:
    session_id = _validate_cache_session_id(session_id)
    now = time.time()
    cleaned = str(title).strip() or "New session"
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute(
                """
                INSERT INTO session_ui (
                    session_id,
                    title,
                    title_source,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    title = excluded.title,
                    title_source = excluded.title_source,
                    updated_at = excluded.updated_at
                """,
                (session_id, cleaned, source, now, now),
            )
    except Exception:
        logger.exception("[session-ui] failed to write title for %s", session_id)
        raise


def _delete_session_ui(session_id: str) -> bool:
    session_id = _validate_cache_session_id(session_id)
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute("DELETE FROM session_ui WHERE session_id = ?", (session_id,))
        return True
    except Exception:
        logger.exception("[session-ui] failed to delete row for %s", session_id)
        return False


def _session_display_title(
    session_id: str,
    meta: dict[str, Any],
    ui: dict[str, Any] | None,
) -> str:
    if ui:
        title = str(ui.get("title") or "").strip()
        if title:
            return title
    return str(meta.get("title") or session_id[:8])


def _fork_ref_target(fork_ref: dict[str, Any] | None) -> int | str | None:
    if not isinstance(fork_ref, dict):
        return None
    return fork_ref.get("target")


def _fork_ref_mode(fork_ref: dict[str, Any] | None) -> str | None:
    if not isinstance(fork_ref, dict):
        return None
    mode = fork_ref.get("mode")
    return str(mode) if mode is not None else None


def _session_lifecycle_record(
    *,
    parent_session_id: str | None,
    session_id: str,
    fork_session_id: str | None,
    verb: str,
    state: str,
    target: int | str | None = None,
    target_mode: str | None = None,
    fork_ref: dict[str, Any] | None = None,
    runtime_required: bool = False,
    runtime_record: dict[str, Any] | None = None,
    snapshot_ready: bool = False,
    failure: dict[str, str] | None = None,
) -> dict[str, Any]:
    return {
        "schema": SESSION_LIFECYCLE_SCHEMA,
        "parent_session_id": parent_session_id,
        "session_id": session_id,
        "fork_session_id": fork_session_id,
        "verb": verb,
        "state": state,
        "target": target,
        "target_mode": target_mode,
        "fork_ref": fork_ref,
        "runtime_required": runtime_required,
        "runtime_record": runtime_record,
        "snapshot_ready": snapshot_ready,
        "failure": failure,
    }


def _stamp_session_lifecycle(
    session_id: str,
    meta: dict[str, Any],
    record: dict[str, Any],
) -> dict[str, Any]:
    stamped = dict(meta)
    stamped["session_lifecycle"] = record
    stamped["updated_at"] = int(time.time() * 1000)
    return SessionMetaStore(SESSIONS_ROOT).write(session_id, stamped)


# ---------------------------------------------------------------------------
# Session-title generation (D2 — pure orchestration; the @semantic call lives in
# the egregore_adapter, the durable transcript is consumed from the event store)
# ---------------------------------------------------------------------------

SESSION_TITLE_TRANSCRIPT_CHAR_LIMIT = 24000
SESSION_TITLE_MESSAGE_CHAR_LIMIT = 1600
SESSION_TITLE_SEMANTIC_TIMEOUT_SECONDS = 18


def _is_placeholder_session_title(title: str) -> bool:
    cleaned = " ".join(str(title or "").split()).strip()
    return not cleaned or cleaned == "New session" or cleaned.startswith("session ")


def _clean_generated_title(title: str) -> str:
    cleaned = " ".join(str(title or "").split())
    cleaned = cleaned.strip(" \t\r\n\"'`.,:;!?")
    if not cleaned:
        return ""
    if len(cleaned) > 60:
        cleaned = cleaned[:60].rstrip(" -_/.,:;")
    return cleaned


def _title_messages_from_events(
    event_store: SessionEventStore,
    session_id: str,
) -> list[dict[str, str]]:
    """Build ``[{role, content}]`` from the durable event stream (role = kind).

    Consumes the same authored-message events ``continue_session`` reads — the
    session lane, not a projection.
    """
    messages: list[dict[str, str]] = []
    for event in event_store.list_after(str(session_id), after_seq=0, limit=20000):
        if event.kind == "user_message":
            role = "user"
        elif event.kind == "assistant_message":
            role = "assistant"
        else:
            continue
        message = event.payload.get("message") if isinstance(event.payload, dict) else None
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, str) and content.strip():
            messages.append({"role": role, "content": content})
    return messages


def _title_transcript(messages: list[dict[str, str]]) -> str:
    parts: list[str] = []
    used = 0
    for message in messages:
        role = str(message.get("role") or "").lower()
        if role not in ("user", "assistant"):
            continue
        text = " ".join(str(message.get("content") or "").strip().split())
        if not text:
            continue
        if len(text) > SESSION_TITLE_MESSAGE_CHAR_LIMIT:
            text = text[:SESSION_TITLE_MESSAGE_CHAR_LIMIT].rstrip()
        line = f"{role}: {text}"
        remaining = SESSION_TITLE_TRANSCRIPT_CHAR_LIMIT - used
        if remaining <= 0:
            break
        if len(line) > remaining:
            parts.append(line[:remaining].rstrip())
            break
        parts.append(line)
        used += len(line) + 1
    return "\n".join(parts)


def _fallback_title_from_messages(messages: list[dict[str, str]]) -> str:
    for message in messages:
        if str(message.get("role") or "").lower() != "user":
            continue
        text = str(message.get("content") or "").strip()
        if not text:
            continue
        return _clean_generated_title(" ".join(text.splitlines()[0].split()))
    return ""


async def generate_session_title(
    body: GenerateSessionTitleArgs,
    event_store: SessionEventStore,
) -> SessionMeta:
    """Generate and store a Lens UI title for a session.

    The transcript is consumed from the durable event store; the LLM call rides
    egregore's ``@semantic`` through the adapter (which resolves provider auth).
    On any failure or a placeholder result, an existing good title is kept and
    otherwise we fall back to the first user message. Returns the refreshed meta.
    """
    session_dir = SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")

    messages = _title_messages_from_events(event_store, body.session_id)
    transcript = _title_transcript(messages)
    provider = str(meta.get("provider") or "")
    current_title = _session_display_title(body.session_id, meta, _read_session_ui(body.session_id))

    if not transcript:
        title = _fallback_title_from_messages(messages)
    else:
        from lens.runtime.egregore_adapter.titles import generate_title_text

        try:
            title = await asyncio.wait_for(
                asyncio.to_thread(generate_title_text, provider, transcript),
                timeout=SESSION_TITLE_SEMANTIC_TIMEOUT_SECONDS,
            )
        except Exception:
            logger.exception("[session-title] semantic generation failed; using fallback")
            title = _fallback_title_from_messages(messages)

    title = _clean_generated_title(title)
    if _is_placeholder_session_title(title):
        # Never overwrite a real title with a placeholder; leave it alone.
        if not _is_placeholder_session_title(current_title):
            logger.info("[session-title] keeping existing title for %s", body.session_id)
        return _meta_to_model(body.session_id, meta)

    _write_session_ui_title(body.session_id, title, "semantic")
    logger.info("[session-title] generated %s -> %r", body.session_id, title)
    return _meta_to_model(body.session_id, meta)


def _set_session_project(
    session_id: str,
    project_id: str | None,
    fallback_title: str | None = None,
) -> None:
    session_id = _validate_cache_session_id(session_id)
    now = time.time()
    title = str(fallback_title or "New session").strip() or "New session"
    try:
        with _connect_ui_cache_db() as conn:
            if project_id is not None:
                exists = conn.execute(
                    "SELECT 1 FROM projects WHERE id = ?",
                    (project_id,),
                ).fetchone()
                if exists is None:
                    raise RuntimeError(f"project not found: {project_id}")
            conn.execute(
                """
                INSERT INTO session_ui (
                    session_id,
                    title,
                    title_source,
                    project_id,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, 'placeholder', ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    project_id = excluded.project_id,
                    updated_at = excluded.updated_at
                """,
                (session_id, title, project_id, now, now),
            )
            if project_id is not None:
                conn.execute(
                    "UPDATE projects SET updated_at = ? WHERE id = ?",
                    (now, project_id),
                )
    except Exception:
        logger.exception("[projects] failed to set project for %s", session_id)
        raise


def _set_session_archived(
    session_id: str,
    archived: bool,
    fallback_title: str | None = None,
) -> None:
    session_id = _validate_cache_session_id(session_id)
    now = time.time()
    title = str(fallback_title or "New session").strip() or "New session"
    archived_at = now if archived else None
    try:
        with _connect_ui_cache_db() as conn:
            conn.execute(
                """
                INSERT INTO session_ui (
                    session_id,
                    title,
                    title_source,
                    archived_at,
                    created_at,
                    updated_at
                )
                VALUES (?, ?, 'placeholder', ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    archived_at = excluded.archived_at,
                    updated_at = excluded.updated_at
                """,
                (session_id, title, archived_at, now, now),
            )
    except Exception:
        logger.exception("[session-ui] failed to set archived=%s for %s", archived, session_id)
        raise


def _set_auxiliary_children_archived(
    parent_session_id: str,
    archived: bool,
) -> list[str]:
    parent_session_id = _validate_cache_session_id(parent_session_id)
    changed: list[str] = []
    if not SESSIONS_ROOT.exists():
        return changed
    for child in SESSIONS_ROOT.iterdir():
        if not child.is_dir() or child.name == parent_session_id:
            continue
        try:
            meta = _read_session_meta(child)
        except Exception:
            logger.debug("[session-ui] skipping unreadable session meta for %s", child.name)
            continue
        if not meta or meta.get("branch_kind") != "auxiliary":
            continue
        parent_id = str(meta.get("parent_id") or "")
        target_id = str(meta.get("target_branch_id") or "")
        parent_branch_id = str(meta.get("parent_branch_id") or "")
        if parent_session_id not in {parent_id, target_id, parent_branch_id}:
            continue
        title = _session_display_title(child.name, meta, _read_session_ui(child.name))
        _set_session_archived(child.name, archived, fallback_title=title)
        changed.append(child.name)
    return changed


def _resolve_session_sidecar_path(session_dir: Path, raw_path: Any) -> Path | None:
    if not raw_path:
        return None
    try:
        path = Path(str(raw_path)).expanduser()
    except Exception:
        return None
    if not path.is_absolute():
        path = session_dir / path
    return path


def _count_jsonl_records(path: Path | None) -> int | None:
    if path is None or not path.exists():
        return None
    try:
        with path.open("r", encoding="utf-8") as handle:
            return sum(1 for line in handle if line.strip())
    except Exception:
        logger.exception("Failed to count JSONL records at %s", path)
        return None


def _timestamp_ms(value: Any) -> int:
    if value in (None, ""):
        return 0
    if isinstance(value, (int, float)):
        number = float(value)
        return int(number * 1000) if 0 < number < 10_000_000_000 else int(number)
    if isinstance(value, str):
        text = value.strip()
        try:
            number = float(text)
        except ValueError:
            pass
        else:
            return int(number * 1000) if 0 < number < 10_000_000_000 else int(number)
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return 0
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(parsed.timestamp() * 1000)
    return 0


def _normalise_auxiliary_kind(value: Any) -> str:
    # Overseers are do-not-port — no overseer-kind classification here; an
    # auxiliary branch's kind is its own raw label (pager lanes, etc.).
    raw = str(value or "").strip()
    return raw.lower() if raw else "auxiliary"


def _auxiliary_title(auxiliary_kind: str) -> str:
    return f"{auxiliary_kind.replace('_', ' ').title()} activity"


def _pact_cycle_from_head_info(info: Any) -> int | None:
    if not isinstance(info, dict):
        return None
    manifest = info.get("manifest") if isinstance(info.get("manifest"), dict) else {}
    head = info.get("head") if isinstance(info.get("head"), dict) else {}
    branch = info.get("branch") if isinstance(info.get("branch"), dict) else {}
    branch_head = (
        info.get("branch_head") if isinstance(info.get("branch_head"), dict) else {}
    )
    for value in (
        head.get("head_cycle"),
        manifest.get("head_count"),
        manifest.get("commit_count"),
        branch.get("head_revision"),
        branch_head.get("head_revision"),
        info.get("head_revision"),
        info.get("revision"),
    ):
        try:
            if value is not None:
                return max(0, int(value))
        except (TypeError, ValueError):
            continue
    return None


def _pact_current_cycle_for_path(pact_path: Path, session_id: str) -> int | None:
    if not pact_path.exists():
        return None
    try:
        from pactree import file as pact_file

        open_head_fast = getattr(pact_file, "open_head_fast", None)
        if callable(open_head_fast):
            info = open_head_fast(pact_path)
        else:
            info = pact_file.open(pact_path)
    except Exception as exc:
        try:
            from lens.context_artifact_reader import is_pact_integrity_error
        except Exception:
            is_integrity_error = False
        else:
            is_integrity_error = is_pact_integrity_error(exc)
        if is_integrity_error:
            logger.warning(
                "[sessions] Pact cycle unavailable for %s; using metadata fallback: %s",
                session_id, exc,
            )
        else:
            logger.debug(
                "[sessions] failed to read Pact cycle for %s", session_id, exc_info=True
            )
        return None
    return _pact_cycle_from_head_info(info)


def _pact_current_cycle_for_session(session_id: str) -> int | None:
    pact_path = SESSIONS_ROOT / session_id / "pact" / "session.pact"
    return _pact_current_cycle_for_path(pact_path, session_id)


def _pact_current_cycles_for_session_paths(
    session_paths: list[tuple[str, Path]],
) -> dict[str, int]:
    if not session_paths:
        return {}
    try:
        from pactree import file as pact_file
    except Exception:
        logger.debug("[sessions] pactree unavailable for batch fast-head", exc_info=True)
        return {}

    batch_open_head_fast = getattr(pact_file, "batch_open_head_fast", None)
    if not callable(batch_open_head_fast):
        return {
            session_id: cycle
            for session_id, path in session_paths
            if (cycle := _pact_current_cycle_for_path(path, session_id)) is not None
        }

    paths = [path for _, path in session_paths]
    try:
        results = batch_open_head_fast(paths)
    except Exception:
        logger.debug("[sessions] batch Pact cycle read failed", exc_info=True)
        return {
            session_id: cycle
            for session_id, path in session_paths
            if (cycle := _pact_current_cycle_for_path(path, session_id)) is not None
        }
    if not isinstance(results, list):
        logger.debug("[sessions] batch Pact cycle read returned non-list: %r", results)
        return {}

    cycles: dict[str, int] = {}
    for index, (session_id, path) in enumerate(session_paths):
        if index >= len(results):
            logger.debug("[sessions] batch Pact cycle missing entry for %s", session_id)
            continue
        entry = results[index]
        if not isinstance(entry, dict):
            logger.debug(
                "[sessions] batch Pact cycle entry for %s is not a dict: %r",
                session_id,
                entry,
            )
            continue
        if entry.get("ok") is not True:
            logger.debug(
                "[sessions] batch Pact cycle unavailable for %s (%s): %s",
                session_id,
                path,
                entry.get("error"),
            )
            continue
        cycle = _pact_cycle_from_head_info(entry.get("head"))
        if cycle is not None:
            cycles[session_id] = cycle
    return cycles


def _session_current_cycle(
    meta: dict[str, Any],
    session_id: str | None = None,
    pact_current_cycle: int | None = None,
) -> int | None:
    if pact_current_cycle is not None:
        return pact_current_cycle
    if session_id:
        pact_cycle = _pact_current_cycle_for_session(session_id)
        if pact_cycle is not None:
            return pact_cycle
    pact_cycle_meta = meta.get("pact_cycle")
    if isinstance(pact_cycle_meta, dict):
        for key in ("current", "head_count", "commit_count"):
            try:
                value = pact_cycle_meta.get(key)
                if value is not None:
                    return max(0, int(value))
            except (TypeError, ValueError):
                pass
    for key in ("current_cycle", "current_cycle_number", "cycle"):
        value = meta.get(key)
        if isinstance(value, dict):
            value = value.get("number") or value.get("cycle")
        try:
            if value is not None:
                return max(0, int(value))
        except (TypeError, ValueError):
            pass
    return None


def _session_chat_head_state(meta: dict[str, Any]) -> dict[str, Any]:
    chat_head = meta.get("chat_head")
    if not isinstance(chat_head, dict):
        return {"awaiting_assistant": False}
    kind = str(chat_head.get("kind") or "")
    role = str(chat_head.get("role") or "").lower()
    return {
        "awaiting_assistant": role in {"user", "tool"},
        "kind": kind or None,
        "role": role or None,
        "tool_status": str(chat_head.get("tool_status") or "") or None,
    }


def _session_terminal_chat_state(
    session_id: str,
    meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    explicit = (meta or {}).get("terminal_chat_state")
    if isinstance(explicit, dict) and explicit.get("kind") == "concierge":
        return dict(explicit)
    try:
        stream = pact_stream_from_artifacts(
            session_id,
            sessions_root=SESSIONS_ROOT,
            # activity_surface is the lens-UI-row lane (kind=message/tool_call);
            # current_surface returns raw engine node rows this reader can't use.
            mode="activity_surface",
            direction="before",
            limit=1,
        )
        rows = stream.get("rows") if isinstance(stream, dict) else []
    except Exception as exc:
        try:
            from lens.context_artifact_reader import is_pact_integrity_error
        except Exception:
            is_integrity_error = False
        else:
            is_integrity_error = is_pact_integrity_error(exc)
        if is_integrity_error or isinstance(exc, FileNotFoundError):
            logger.warning(
                "[session] terminal Pact chat row unavailable for %s; using chat_head fallback: %s",
                session_id, exc,
            )
        else:
            logger.exception(
                "[session] failed to read terminal Pact chat row for %s", session_id
            )
        return _session_chat_head_state(meta or {})
    if not rows:
        return {"awaiting_assistant": False}
    row = rows[-1]
    if not isinstance(row, dict):
        return {"awaiting_assistant": False}
    payload = row.get("payload") if isinstance(row.get("payload"), dict) else {}
    kind = str(row.get("kind") or "")
    if kind == "message":
        message = payload.get("message") if isinstance(payload.get("message"), dict) else {}
        role = str(message.get("role") or "").lower()
        return {
            "awaiting_assistant": role in {"user", "tool"},
            "kind": "message",
            "role": role or None,
            "tool_status": None,
        }
    return {"awaiting_assistant": False, "kind": kind or None, "role": None, "tool_status": None}


def _normalise_session_details_meta(
    meta: dict[str, Any],
    session_id: str | None,
) -> dict[str, Any]:
    details_meta = dict(meta)
    current_cycle = _session_current_cycle(details_meta, session_id)
    if current_cycle is None:
        return details_meta
    details_meta["current_cycle"] = current_cycle
    details_meta["current_cycle_number"] = current_cycle
    details_meta["cycle"] = current_cycle
    pact_cycle = details_meta.get("pact_cycle")
    if isinstance(pact_cycle, dict):
        details_meta["pact_cycle"] = {**pact_cycle, "current": current_cycle}
    else:
        details_meta["pact_cycle"] = {"current": current_cycle}
    return details_meta


def _meta_to_model(
    session_id: str,
    meta: dict[str, Any],
    session_ui_by_id: dict[str, dict[str, Any]] | None = None,
    *,
    current_session_id: str | None = None,
    lightweight: bool = False,
    pact_current_cycle: int | None = None,
) -> SessionMeta:
    terminal = (
        _session_chat_head_state(meta)
        if lightweight
        else _session_terminal_chat_state(session_id, meta)
    )
    ui = (
        session_ui_by_id.get(session_id)
        if session_ui_by_id is not None
        else _read_session_ui(session_id)
    )
    profile_snapshot = meta.get("profile_snapshot")
    profile_id = meta.get("profile_id")
    chat_head = meta.get("chat_head")
    branch_kind = str(meta.get("branch_kind")) if meta.get("branch_kind") else None
    auxiliary_kind = (
        _normalise_auxiliary_kind(meta.get("auxiliary_kind"))
        if meta.get("auxiliary_kind")
        else None
    )
    title = _session_display_title(session_id, meta, ui)
    if branch_kind == "auxiliary" and auxiliary_kind:
        title = _auxiliary_title(auxiliary_kind)
    return SessionMeta(
        id=session_id,
        title=title,
        provider=meta.get("provider", "?"),
        scaffolds=meta.get("scaffolds", []),
        created_at=_timestamp_ms(meta.get("created_at")),
        updated_at=_timestamp_ms(meta.get("updated_at")),
        current_cycle=_session_current_cycle(
            meta,
            None if lightweight else session_id,
            pact_current_cycle,
        ),
        parent_id=str(meta.get("parent_id")) if meta.get("parent_id") else None,
        branch_id=str(meta.get("branch_id")) if meta.get("branch_id") else None,
        parent_branch_id=(
            str(meta.get("parent_branch_id")) if meta.get("parent_branch_id") else None
        ),
        branch_kind=branch_kind,
        auxiliary_kind=auxiliary_kind,
        target_branch_id=(
            str(meta.get("target_branch_id")) if meta.get("target_branch_id") else None
        ),
        fork_ref=dict(meta.get("fork_ref")) if isinstance(meta.get("fork_ref"), dict) else None,
        auxiliary_events=[
            dict(item) for item in meta.get("auxiliary_events", [])
            if isinstance(item, dict)
        ] if isinstance(meta.get("auxiliary_events"), list) else [],
        project_id=str(ui.get("project_id")) if ui and ui.get("project_id") else None,
        is_current=(session_id == current_session_id),
        is_running=False,
        active_task_id=None,
        hydration_state=None,
        total_input_tokens=(
            int(meta.get("total_input_tokens"))
            if meta.get("total_input_tokens") is not None
            else None
        ),
        total_output_tokens=(
            int(meta.get("total_output_tokens"))
            if meta.get("total_output_tokens") is not None
            else None
        ),
        total_tokens=(
            int(meta.get("total_tokens"))
            if meta.get("total_tokens") is not None
            else None
        ),
        last_input_tokens=(
            int(meta.get("last_input_tokens"))
            if meta.get("last_input_tokens") is not None
            else None
        ),
        last_output_tokens=(
            int(meta.get("last_output_tokens"))
            if meta.get("last_output_tokens") is not None
            else None
        ),
        last_total_tokens=(
            int(meta.get("last_total_tokens"))
            if meta.get("last_total_tokens") is not None
            else None
        ),
        provider_request_count=int(meta.get("provider_request_count") or 0),
        provider_request_counts_by_turn={
            str(k): int(v or 0)
            for k, v in (meta.get("provider_request_counts_by_turn") or {}).items()
        }
        if isinstance(meta.get("provider_request_counts_by_turn"), dict)
        else {},
        outbound_ai_request_count=int(meta.get("outbound_ai_request_count") or 0),
        outbound_ai_request_counts_by_turn={
            str(k): int(v or 0)
            for k, v in (meta.get("outbound_ai_request_counts_by_turn") or {}).items()
        }
        if isinstance(meta.get("outbound_ai_request_counts_by_turn"), dict)
        else {},
        awaiting_assistant=bool(terminal.get("awaiting_assistant")),
        terminal_chat_kind=terminal.get("kind"),
        terminal_chat_role=terminal.get("role"),
        terminal_tool_status=terminal.get("tool_status"),
        profile_id=str(profile_id) if isinstance(profile_id, str) and profile_id else None,
        profile_name=(
            str(profile_snapshot.get("name"))
            if isinstance(profile_snapshot, dict) and profile_snapshot.get("name")
            else None
        ),
        agent_id=str(meta.get("agent_id")) if meta.get("agent_id") else None,
        agent_name=str(meta.get("agent_name")) if meta.get("agent_name") else None,
        runtime_source=None,
        chat_head=dict(chat_head) if isinstance(chat_head, dict) else None,
        archived_at=(
            int(float(ui.get("archived_at")) * 1000)
            if ui and ui.get("archived_at") is not None
            else None
        ),
    )


# ---------------------------------------------------------------------------
# Command implementations
# ---------------------------------------------------------------------------

def list_sessions(
    current_session_id: str | None,
) -> SessionListResult:
    """Browse saved sessions for the sidebar. Sorted by updated_at desc."""
    sessions: list[SessionMeta] = []
    auxiliary_by_key: dict[tuple[str, str, str], SessionMeta] = {}
    session_ui_by_id = _read_session_ui_map()
    records: list[tuple[str, dict[str, Any]]] = []
    if SESSIONS_ROOT.exists():
        for child in SESSIONS_ROOT.iterdir():
            if not child.is_dir():
                continue
            meta = _read_session_meta(child)
            if meta is None:
                continue
            if not meta.get("provider"):
                logger.debug("[session] skipping stub meta in %s", child.name)
                continue
            records.append((child.name, meta))

    pact_cycles = _pact_current_cycles_for_session_paths(
        [
            (session_id, SESSIONS_ROOT / session_id / "pact" / "session.pact")
            for session_id, _meta in records
        ]
    )
    for session_id, meta in records:
        session = _meta_to_model(
            session_id,
            meta,
            session_ui_by_id,
            current_session_id=current_session_id,
            lightweight=True,
            pact_current_cycle=pact_cycles.get(session_id),
        )
        if session.branch_kind == "auxiliary":
            parent = session.parent_id or ""
            target = session.target_branch_id or parent
            aux = session.auxiliary_kind or "auxiliary"
            key = (parent, target, aux)
            previous = auxiliary_by_key.get(key)
            if previous is None or session.updated_at >= previous.updated_at:
                auxiliary_by_key[key] = session
            continue
        sessions.append(session)
    sessions.extend(auxiliary_by_key.values())
    sessions.sort(key=lambda s: s.updated_at, reverse=True)
    return SessionListResult(
        sessions=sessions,
        current_session_id=current_session_id,
    )


def get_session_details(
    body: SessionDetailsArgs,
    event_store: SessionEventStore,
    current_session_id: str | None,
) -> SessionDetailsResult:
    target_session_id = body.session_id or current_session_id
    if not target_session_id:
        return SessionDetailsResult()
    session_dir = SESSIONS_ROOT / target_session_id
    meta = _read_session_meta(session_dir)
    raw_requests_path = None
    raw_request_count = None
    if meta:
        raw_requests_path = _resolve_session_sidecar_path(
            session_dir,
            meta.get("raw_requests_path") or meta.get("provider_requests_path"),
        )
        raw_request_count = _count_jsonl_records(raw_requests_path)
        meta = _normalise_session_details_meta(meta, target_session_id)
        terminal = _session_terminal_chat_state(target_session_id, meta)
        meta["terminal_chat_state"] = terminal
        meta["latest_event_seq"] = event_store.latest_seq(target_session_id)
        meta["tool_event_count"] = event_store.count_kinds(
            target_session_id,
            CHAT_TOOL_EVENT_KINDS,
        )
    return SessionDetailsResult(
        session_id=target_session_id,
        directory=str(session_dir),
        exists=session_dir.exists(),
        meta=meta,
        raw_request_count=raw_request_count,
        raw_requests_path=str(raw_requests_path) if raw_requests_path else None,
    )


def get_lens_ui_projection(
    body: SessionScopedArgs,
    current_session_id: str | None,
) -> dict[str, Any]:
    session_id = body.session_id or current_session_id
    if not session_id:
        raise ValueError("get_lens_ui_projection requires a session_id")
    return lens_ui_projection_from_artifacts(str(session_id), sessions_root=SESSIONS_ROOT)


def get_lens_ui_projection_window(
    body: LensProjectionWindowArgs,
    current_session_id: str | None,
) -> dict[str, Any]:
    session_id = body.session_id or current_session_id
    if not session_id:
        raise ValueError("get_lens_ui_projection_window requires a session_id")
    return pact_stream_from_artifacts(
        str(session_id),
        sessions_root=SESSIONS_ROOT,
        mode="activity_surface",
        anchor_row_id=body.anchor_row_id,
        anchor_seq=body.anchor_seq,
        direction=body.direction,
        limit=body.limit,
    )


def get_pact_stream(
    body: PactStreamArgs,
    current_session_id: str | None,
) -> dict[str, Any]:
    session_id = body.session_id or current_session_id
    if not session_id:
        raise ValueError("get_pact_stream requires a session_id")
    return pact_stream_from_artifacts(
        str(session_id),
        sessions_root=SESSIONS_ROOT,
        agent_id=body.agent_id,
        mode=body.mode,
        anchor_row_id=body.anchor_row_id,
        anchor_seq=body.anchor_seq,
        direction=body.direction,
        limit=body.limit,
    )


def new_session(
    body: InitArgs,
    cache: SessionUiCache,
    event_store: SessionEventStore,
    current_session_id: str | None,
) -> tuple[str, InitResult]:
    """Mint a blank session stub and return (new_id, InitResult).

    The caller (service) updates self.store["current_session_id"] and emits
    sessions_changed. No agent is created; the first send lazy-mounts one.
    """
    new_id = uuid.uuid4().hex
    session_dir = SESSIONS_ROOT / new_id
    session_dir.mkdir(parents=True, exist_ok=True)
    now = int(time.time() * 1000)
    # With a profile_id, mint the session BOUND to that profile (provider + scaffolds
    # + instructions + agent_settings) rather than the global new-chat default, so the
    # first send builds it from this profile without changing your default.
    provider = body.provider or ""
    scaffolds = list(body.scaffolds or [])
    instructions = ""
    agent_settings: dict[str, Any] = {}
    scaffold_configs: dict[str, Any] = {}
    profile_snapshot: dict[str, Any] | None = None
    if body.profile_id:
        from lens.domains.profiles.normalize import normalise_profile_bundle
        from lens.domains.profiles.store import ProfileStore

        store = ProfileStore()
        prof = store.read_profile(body.profile_id)
        if prof is not None:
            prof = normalise_profile_bundle(body.profile_id, prof, store.read_scaffold_profile)
            provider = prof.get("provider") or provider
            scaffolds = list(prof.get("scaffolds") or scaffolds)
            scaffold_configs = dict(prof.get("scaffold_configs") or {})
            instructions = prof.get("instructions") or ""
            agent_settings = prof.get("agent_settings") or {}
            profile_snapshot = {
                "id": body.profile_id,
                "name": prof.get("name") or body.profile_id,
                "provider": provider,
            }
    stub_meta: dict[str, Any] = {
        "title": "New session",
        "provider": provider,
        "scaffolds": scaffolds,
        "scaffold_configs": scaffold_configs,
        "instructions": instructions,
        "agent_settings": agent_settings,
        "history_path": "history.jsonl",
        "created_at": now,
        "updated_at": now,
        "total_input_tokens": 0,
        "total_output_tokens": 0,
        "total_tokens": 0,
        "last_input_tokens": 0,
        "last_output_tokens": 0,
        "last_total_tokens": 0,
        "token_usage_by_turn": {},
        "token_usage_log": [],
        "provider_request_count": 0,
        "provider_request_counts_by_turn": {},
        "outbound_ai_request_count": 0,
        "outbound_ai_request_counts_by_turn": {},
        "outbound_ai_request_log": [],
    }
    if body.profile_id:
        stub_meta["profile_id"] = body.profile_id
    if profile_snapshot is not None:
        stub_meta["profile_snapshot"] = profile_snapshot
    try:
        SessionMetaStore(SESSIONS_ROOT).write(new_id, stub_meta)
        cache.upsert_state(
            new_id,
            active_surface="chat",
            layout={},
            counters={"current_cycle": 0},
            selection={"provider": stub_meta["provider"]},
            payload={"title": "New session"},
        )
        _write_session_ui_title(new_id, "New session", "placeholder")
        if body.project_id:
            _set_session_project(new_id, body.project_id, "New session")
        event_store.append(
            session_id=new_id,
            kind="session_created",
            payload={
                "title": "New session",
                "provider": stub_meta["provider"],
                "scaffolds": stub_meta["scaffolds"],
            },
            event_id=uuid.uuid4().hex,
            timestamp_ms=now,
        )
    except Exception:
        logger.exception("Failed to write stub meta for new session %s", new_id)

    result = InitResult(
        agent_id="",
        provider="",
        scaffolds=[],
        snapshot={},
        session_id=new_id,
    )
    return new_id, result


def clear_current_session(
    body: NavigationArgs,
) -> InitResult:
    """Select the unsaved draft lane — no agent interaction."""
    return InitResult(
        agent_id="",
        provider="",
        scaffolds=[],
        snapshot={},
        session_id=None,
    )


def rename_session(
    body: RenameSessionArgs,
) -> SessionMeta:
    session_dir = SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    title = body.title.strip()
    if not title:
        raise RuntimeError("title cannot be empty")
    _write_session_ui_title(body.session_id, title, "manual")
    return _meta_to_model(body.session_id, meta)


def archive_session(
    body: ArchiveSessionArgs,
) -> SessionMeta:
    session_dir = SESSIONS_ROOT / body.session_id
    meta = _read_session_meta(session_dir)
    if meta is None:
        raise RuntimeError(f"session not found: {body.session_id}")
    title = _session_display_title(body.session_id, meta, _read_session_ui(body.session_id))
    _set_session_archived(body.session_id, body.archived, fallback_title=title)
    auxiliary_ids: list[str] = []
    if meta.get("branch_kind") != "auxiliary":
        auxiliary_ids = _set_auxiliary_children_archived(body.session_id, body.archived)
    return _meta_to_model(body.session_id, meta), auxiliary_ids


async def delete_session(
    body: DeleteSessionArgs,
) -> bool:
    session_dir = SESSIONS_ROOT / body.session_id
    if not session_dir.exists():
        return False
    ui = _read_session_ui(body.session_id)
    if not ui or ui.get("archived_at") is None:
        raise RuntimeError("archive the session before deleting it")
    meta = _read_session_meta(session_dir)
    if meta and meta.get("history_path"):
        hp = Path(meta["history_path"])
        if hp.exists() and hp.is_file():
            try:
                hp.unlink()
            except Exception:
                logger.exception("Failed to delete history file %s", hp)
    try:
        shutil.rmtree(session_dir)
    except Exception:
        logger.exception("Failed to delete session dir %s", session_dir)
        return False
    _delete_session_ui(body.session_id)
    return True


def _normalise_profile_bundle_simple(
    profile_id: str,
    bundle: dict[str, Any],
) -> dict[str, Any]:
    return {
        "id": profile_id,
        "name": bundle.get("name", ""),
        "provider": bundle.get("provider", ""),
        "scaffolds": bundle.get("scaffolds", []),
    }


def reserve_branch_session(
    body: ReserveBranchSessionArgs,
    cache: SessionUiCache,
    current_session_id: str | None,
) -> tuple[str, SessionMeta]:
    branch_session_id = body.branch_session_id.strip()
    if not branch_session_id:
        raise RuntimeError("branch_session_id cannot be empty")
    parent_session_id = str(body.parent_session_id or "").strip()
    if not parent_session_id:
        raise RuntimeError("parent_session_id is required to reserve a branch session")

    parent_meta: dict[str, Any] = {}
    parent_ui: dict[str, Any] | None = None
    parent_project_id: str | None = None
    parent_dir = SESSIONS_ROOT / parent_session_id
    parent_meta = _read_session_meta(parent_dir) or {}
    if not parent_meta:
        raise RuntimeError(f"parent session not found: {parent_session_id}")
    parent_ui = _read_session_ui(parent_session_id)
    parent_project_id = parent_ui.get("project_id") if parent_ui else None

    session_dir = SESSIONS_ROOT / branch_session_id
    session_dir.mkdir(parents=True, exist_ok=True)
    existing_meta = _read_session_meta(session_dir) or {}
    now = int(time.time() * 1000)
    parent_title = _session_display_title(parent_session_id, parent_meta, parent_ui)
    title = (body.title or "").strip() or f"Branch of {parent_title}"
    provider = body.provider or parent_meta.get("provider", "")
    scaffolds = list(body.scaffolds or parent_meta.get("scaffolds") or [])
    fork_ref = body.fork_ref or existing_meta.get("fork_ref")
    stub_meta: dict[str, Any] = {
        **existing_meta,
        "title": title,
        "provider": provider,
        "scaffolds": scaffolds,
        "instructions": existing_meta.get("instructions", ""),
        "history_path": existing_meta.get("history_path", "history.jsonl"),
        "created_at": existing_meta.get("created_at", now),
        "updated_at": now,
        "parent_id": parent_session_id,
        "branch_id": existing_meta.get("branch_id") or branch_session_id,
        "parent_branch_id": existing_meta.get("parent_branch_id") or parent_session_id,
        "branch_kind": body.branch_kind or existing_meta.get("branch_kind") or "worker",
        "auxiliary_kind": body.auxiliary_kind or existing_meta.get("auxiliary_kind"),
        "target_branch_id": body.target_branch_id or existing_meta.get("target_branch_id"),
        "fork_ref": fork_ref,
        "session_lifecycle": _session_lifecycle_record(
            parent_session_id=parent_session_id,
            session_id=branch_session_id,
            fork_session_id=branch_session_id,
            verb="reserve_branch",
            state="reserved",
            target=_fork_ref_target(fork_ref),
            target_mode=_fork_ref_mode(fork_ref),
            fork_ref=fork_ref,
            runtime_required=False,
            runtime_record=None,
            snapshot_ready=False,
            failure=None,
        ),
        "total_input_tokens": existing_meta.get("total_input_tokens", 0),
        "total_output_tokens": existing_meta.get("total_output_tokens", 0),
        "total_tokens": existing_meta.get("total_tokens", 0),
        "last_input_tokens": existing_meta.get("last_input_tokens", 0),
        "last_output_tokens": existing_meta.get("last_output_tokens", 0),
        "last_total_tokens": existing_meta.get("last_total_tokens", 0),
        "token_usage_by_turn": existing_meta.get("token_usage_by_turn", {}),
        "token_usage_log": existing_meta.get("token_usage_log", []),
        "provider_request_count": existing_meta.get("provider_request_count", 0),
        "provider_request_counts_by_turn": existing_meta.get("provider_request_counts_by_turn", {}),
        "outbound_ai_request_count": existing_meta.get("outbound_ai_request_count", 0),
        "outbound_ai_request_counts_by_turn": existing_meta.get("outbound_ai_request_counts_by_turn", {}),
        "outbound_ai_request_log": existing_meta.get("outbound_ai_request_log", []),
    }
    try:
        SessionMetaStore(SESSIONS_ROOT).write(branch_session_id, stub_meta)
        (session_dir / str(stub_meta["history_path"])).touch(exist_ok=True)
        _write_session_ui_title(branch_session_id, title, "placeholder")
        if parent_project_id:
            _set_session_project(branch_session_id, str(parent_project_id), title)
    except Exception:
        logger.exception("[branch] failed to reserve branch session %s", branch_session_id)
        raise

    session_meta = _meta_to_model(
        branch_session_id,
        stub_meta,
        current_session_id=current_session_id,
    )
    return branch_session_id, session_meta


# ---------------------------------------------------------------------------
# Rewind (consume egregore's RuntimeSession rewind surface)
# ---------------------------------------------------------------------------

def _normalise_rewind_target(target: int | str) -> int | str:
    """Pass an int revision through; keep a message handle («u7»/u7/a3) as a str."""
    if isinstance(target, int):
        return target
    text = str(target).strip()
    if text.lstrip("-").isdigit():
        return int(text)
    return text


def rewind_session(
    body: RewindSessionArgs,
    cache: SessionUiCache,
    current_session_id: str | None,
) -> RewindSessionResult:
    """Rewind a session to a target message-turn, forking into a new branch.

    Lens-side orchestration (the parts lens owns):
      1. resolve the parent session + a fork branch session id,
      2. reserve + stamp the fork branch meta (parent_id / fork_ref / project), and
      3. (TODO tail) drive egregore's ``RuntimeSession.rewind(target, mode=…)`` to
         actually fork the pact line — egregore owns the hard fork-at-revision.

    egregore's rewind lives on the live ``RuntimeSession`` (``sessions.py:rewind``):
    a hard, non-destructive fork-at that returns the rewound ``ContextTree`` and
    inserts a rewind-mark. Reaching it needs a *running* runtime; headless (no live
    agent for the session) it is unreachable, so we raise a clear error at that seam
    rather than silently no-op'ing a fork that never happened.
    """
    parent_session_id = body.session_id or current_session_id
    if not parent_session_id:
        raise RuntimeError("rewind_session requires a session_id")

    target = _normalise_rewind_target(body.target)
    context_only = (
        body.context_only
        if isinstance(body.context_only, bool)
        else str(body.context_only).strip().lower() not in {"false", "0", "no", ""}
    )
    mode = "context_only" if context_only else "full"

    fork_session_id = (body.fork_session_id or "").strip() or uuid.uuid4().hex

    parent_meta = _read_session_meta(SESSIONS_ROOT / parent_session_id) or {}
    if not parent_meta:
        raise RuntimeError(f"session not found: {parent_session_id}")
    parent_ui = _read_session_ui(parent_session_id)
    parent_title = _session_display_title(parent_session_id, parent_meta, parent_ui)
    title = f"Branch of {parent_title}"
    reason = str(body.reason or "")
    lowered_reason = reason.lower()
    if "edit rerun" in lowered_reason:
        ref_kind = "edit_rerun"
    elif "undo" in lowered_reason:
        ref_kind = "undo"
    else:
        ref_kind = "manual_fork"
    fork_ref = {
        "kind": ref_kind,
        "reason": body.reason,
        "target": body.target,
    }

    # Reserve + stamp the fork branch meta (parent_id / provider / scaffolds / project).
    reserve_branch_session(
        ReserveBranchSessionArgs(
            branch_session_id=fork_session_id,
            parent_session_id=parent_session_id,
            title=title,
            provider=str(parent_meta.get("provider") or ""),
            scaffolds=list(parent_meta.get("scaffolds") or []),
            branch_kind="worker",
            fork_ref=fork_ref,
        ),
        cache,
        current_session_id,
    )
    fork_dir = SESSIONS_ROOT / fork_session_id
    fork_meta = _read_session_meta(fork_dir) or {}
    fork_meta["parent_id"] = parent_session_id
    fork_meta["fork_ref"] = fork_ref
    fork_meta["updated_at"] = int(time.time() * 1000)
    try:
        fork_meta = _stamp_session_lifecycle(
            fork_session_id,
            fork_meta,
            _session_lifecycle_record(
                parent_session_id=parent_session_id,
                session_id=fork_session_id,
                fork_session_id=fork_session_id,
                verb="rewind_context",
                state="materializing",
                target=target,
                target_mode=None,
                fork_ref=fork_ref,
                runtime_required=True,
                runtime_record=None,
                snapshot_ready=False,
                failure=None,
            ),
        )
    except Exception:
        logger.exception("[rewind] failed to stamp fork meta for %s", fork_session_id)

    # Drive egregore's hard fork-at-revision on the live RuntimeSession.
    from lens.runtime.egregore_adapter import agent_factory, runtime_registry

    lens_agent = runtime_registry.agent_for(parent_session_id)
    if lens_agent is None:
        # With no live runtime the egregore RuntimeSession.rewind surface is
        # unreachable (it needs a running session to fork-at-revision). The fork
        # branch meta is reserved above; we refuse rather than silently no-op'ing a
        # fork the pact never performed.
        message = (
            "rewind_session needs a live runtime for the session to drive egregore's "
            f"RuntimeSession.rewind (none active for {parent_session_id}); the fork "
            f"branch {fork_session_id} was reserved but not forked"
        )
        _stamp_session_lifecycle(
            fork_session_id,
            fork_meta,
            _session_lifecycle_record(
                parent_session_id=parent_session_id,
                session_id=fork_session_id,
                fork_session_id=fork_session_id,
                verb="rewind_context",
                state="failed",
                target=target,
                target_mode=None,
                fork_ref=fork_ref,
                runtime_required=True,
                runtime_record=None,
                snapshot_ready=False,
                failure={
                    "reason": message,
                    "cleanup": "reserved_branch_retained",
                },
            ),
        )
        raise RuntimeError(message)

    # Consume egregore: fork-at-revision the live RuntimeSession into the reserved
    # fork session's own pact line. ``mode`` maps context_only -> "context_only".
    try:
        record = agent_factory.rewind_session(
            str(parent_session_id),
            target,
            mode=mode,
            fork_session_id=fork_session_id,
        )
    except Exception as exc:
        message = str(exc) or "runtime rewind failed"
        _stamp_session_lifecycle(
            fork_session_id,
            fork_meta,
            _session_lifecycle_record(
                parent_session_id=parent_session_id,
                session_id=fork_session_id,
                fork_session_id=fork_session_id,
                verb="rewind_context",
                state="failed",
                target=target,
                target_mode=None,
                fork_ref=fork_ref,
                runtime_required=True,
                runtime_record=None,
                snapshot_ready=False,
                failure={
                    "reason": message,
                    "cleanup": "reserved_branch_retained",
                },
            ),
        )
        raise
    runtime_record = dict(record) if isinstance(record, dict) else {"value": record}
    runtime_record["parent_session_id"] = parent_session_id
    runtime_record["reason"] = body.reason
    if runtime_record.get("fork_session_id") != fork_session_id:
        message = (
            "runtime rewind returned a fork mismatch "
            f"for {fork_session_id}: {runtime_record.get('fork_session_id')}"
        )
        _stamp_session_lifecycle(
            fork_session_id,
            fork_meta,
            _session_lifecycle_record(
                parent_session_id=parent_session_id,
                session_id=fork_session_id,
                fork_session_id=fork_session_id,
                verb="rewind_context",
                state="failed",
                target=target,
                target_mode=None,
                fork_ref=fork_ref,
                runtime_required=True,
                runtime_record=runtime_record,
                snapshot_ready=False,
                failure={
                    "reason": message,
                    "cleanup": "reserved_branch_retained",
                },
            ),
        )
        raise RuntimeError(message)

    # The rewound line is now a standalone pact bound to fork_session_id. The live
    # agent stays on the parent line; the fork's snapshot reads from its fresh pact
    # via the artifact reader (no live agent bound to the fork yet).
    try:
        snapshot = lens_ui_projection_from_artifacts(
            str(fork_session_id), sessions_root=SESSIONS_ROOT
        )
    except Exception:
        logger.exception("[rewind] failed to project fork snapshot for %s", fork_session_id)
        message = f"rewind_session failed to read fork snapshot for {fork_session_id}"
        _stamp_session_lifecycle(
            fork_session_id,
            fork_meta,
            _session_lifecycle_record(
                parent_session_id=parent_session_id,
                session_id=fork_session_id,
                fork_session_id=fork_session_id,
                verb="rewind_context",
                state="failed",
                target=target,
                target_mode=None,
                fork_ref=fork_ref,
                runtime_required=True,
                runtime_record=runtime_record,
                snapshot_ready=False,
                failure={
                    "reason": message,
                    "cleanup": "reserved_branch_retained",
                },
            ),
        )
        raise RuntimeError(message)

    _stamp_session_lifecycle(
        fork_session_id,
        fork_meta,
        _session_lifecycle_record(
            parent_session_id=parent_session_id,
            session_id=fork_session_id,
            fork_session_id=fork_session_id,
            verb="rewind_context",
            state="materialized",
            target=target,
            target_mode=None,
            fork_ref=fork_ref,
            runtime_required=True,
            runtime_record=runtime_record,
            snapshot_ready=True,
            failure=None,
        ),
    )

    return RewindSessionResult(
        record=runtime_record,
        snapshot=snapshot,
        session_id=fork_session_id,
        parent_session_id=parent_session_id,
        fork_session_id=fork_session_id,
    )
