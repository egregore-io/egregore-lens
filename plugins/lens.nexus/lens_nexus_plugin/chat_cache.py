"""Derived local chat cache for the Lens Nexus plugin.

Keeps a bounded local copy of the last K messages (default K=50) of each
recently opened conversation (session, thread, or DM) in Lens's own data home
(`chat-cache.sqlite3`), scoped by (Gateway URL, operator, project, kind,
conversation key).

Invariants:
- Strictly derived, rebuildable, and safe to clear; never a second source of truth.
- Readable without contacting the Gateway, so chats paint immediately on open
  and remain visible during Gateway restarts or transport outages.
- Bounded per conversation (last K messages and max byte cap) and overall
  (max conversations and max total byte budget with LRU eviction).
- Corrupt database files are safely removed and recreated empty.
"""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import logging
import os
from pathlib import Path
import sqlite3
import stat
import time
from typing import Any, Iterable

from lens_nexus.config import normalize_gateway_url

logger = logging.getLogger(__name__)

DEFAULT_CHAT_CACHE_LIMIT = 50
MAX_CHAT_CACHE_LIMIT = 200
MAX_CONVERSATIONS_PER_VIEWER = 128
MAX_VIEWERS = 32
MAX_CONVERSATION_BYTES = 512 * 1024
MAX_TOTAL_BYTES = 16 * 1024 * 1024
MAX_CACHED_BODY_CHARS = 32 * 1024
MAX_TOOL_SUMMARY_CHARS = 200
_FAST_ARG_PREFIX_SCAN_LIMIT = 4096
_SALIENT_TOOL_ARG_KEYS = (
    "command",
    "cmd",
    "path",
    "file_path",
    "query",
    "operation",
    "action",
    "pattern",
    "url",
    "description",
)

VALID_KINDS = frozenset({"session", "thread", "dm"})

_INITIALIZED_DBS: set[tuple[str, int, int]] = set()


def _collapse_one_line(raw: str, max_chars: int = MAX_TOOL_SUMMARY_CHARS) -> str:
    collapsed = " ".join(raw.split())
    if not collapsed:
        return ""
    if len(collapsed) <= max_chars:
        return collapsed
    return f"{collapsed[: max(1, max_chars - 1)]}…"


def _extract_one_line_tool_summary(tool: dict[str, Any]) -> tuple[str | None, str]:
    existing_summary = tool.get("summary")
    if isinstance(existing_summary, str) and existing_summary.strip():
        return "command", _collapse_one_line(existing_summary)
    raw_args = tool.get("args")
    if isinstance(raw_args, str):
        stripped = raw_args.strip()
        if stripped:
            if len(stripped) <= _FAST_ARG_PREFIX_SCAN_LIMIT:
                parsed: Any = stripped
                for _ in range(2):
                    if not isinstance(parsed, str):
                        break
                    try:
                        parsed = json.loads(parsed)
                    except (ValueError, TypeError):
                        break
                if isinstance(parsed, dict):
                    for key in _SALIENT_TOOL_ARG_KEYS:
                        val = parsed.get(key)
                        if isinstance(val, str) and val.strip():
                            norm = "path" if key == "file_path" else ("command" if key == "cmd" else key)
                            return norm, _collapse_one_line(val)
                elif isinstance(parsed, str) and parsed.strip():
                    return None, _collapse_one_line(parsed)
            else:
                # Oversized args: scan only a bounded prefix rather than parsing huge JSON.
                import re

                prefix = stripped[:_FAST_ARG_PREFIX_SCAN_LIMIT]
                for key in _SALIENT_TOOL_ARG_KEYS:
                    match = re.search(
                        rf'\\?"{key}\\?"\s*:\s*\\?"((?:\\.|[^"\\]){{1,400}})\\?"',
                        prefix,
                    )
                    if match:
                        cleaned = (
                            match.group(1)
                            .replace("\\n", " ")
                            .replace('\\"', '"')
                            .replace("\\\\", "\\")
                        )
                        one_line = _collapse_one_line(cleaned)
                        if one_line:
                            norm = "path" if key == "file_path" else ("command" if key == "cmd" else key)
                            return norm, one_line
    name = tool.get("name")
    return None, _collapse_one_line(str(name or ""))


def _project_tool_for_cache(tool: dict[str, Any]) -> dict[str, Any]:
    """Keep only paint-only tool metadata (never full tool args or results)."""
    key, summary = _extract_one_line_tool_summary(tool)
    compact_args = json.dumps({key: summary}, ensure_ascii=False, separators=(",", ":")) if (key and summary) else ""
    projected: dict[str, Any] = {
        "id": str(tool.get("id") or ""),
        "name": str(tool.get("name") or ""),
        "status": str(tool.get("status") or ""),
        "args": compact_args,
        "result": "",
        "detailsOmitted": True,
    }
    if summary:
        projected["summary"] = summary
    if tool.get("accepted") is True:
        projected["accepted"] = True
    return projected


def sanitize_message_for_cache(message: dict[str, Any]) -> dict[str, Any]:
    """Project one cached chat row down to paint-only fields.

    Strips full tool arguments/results and raw evidence blobs so cached rows
    never bloat SQLite or freeze the renderer on read/write.
    """
    clean = dict(message)
    clean.pop("evidence", None)
    body = clean.get("body")
    if isinstance(body, str) and len(body) > MAX_CACHED_BODY_CHARS:
        clean["body"] = f"{body[: MAX_CACHED_BODY_CHARS - 1]}…"
    tool = clean.get("tool")
    if isinstance(tool, dict):
        clean["tool"] = _project_tool_for_cache(tool)
    return clean


def chat_cache_viewer(gateway: str, operator: str, project: str) -> str:
    """Opaque viewer key scoping cached conversations to one Gateway + operator + project."""
    encoded = json.dumps(
        [
            "nexus-local-chat-cache-viewer",
            normalize_gateway_url(gateway),
            operator.strip(),
            project.strip(),
        ],
        ensure_ascii=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def stable_message_id(message: dict[str, Any]) -> str:
    """Stable reconciliation identifier for a cached chat message."""
    for field in ("messageId", "occurrenceId", "id", "key"):
        raw = message.get(field)
        if isinstance(raw, str) and raw.strip():
            return f"{field}:{raw.strip()}"
    sender = str(message.get("from") or message.get("role") or "")
    when = int(message.get("when") or 0)
    body = str(message.get("body") if "body" in message else message.get("text") or "")
    digest = hashlib.sha256(body.encode("utf-8", errors="replace")).hexdigest()[:16]
    return f"ts:{when}:{sender}:{digest}"


def _dedupe_preserve_order(messages: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    index_by_id: dict[str, int] = {}
    out: list[dict[str, Any]] = []
    for raw in messages:
        if not isinstance(raw, dict):
            continue
        msg_id = stable_message_id(raw)
        existing_idx = index_by_id.get(msg_id)
        if existing_idx is None:
            index_by_id[msg_id] = len(out)
            out.append(raw)
        else:
            # Latest version of the same message id wins in place (no duplicate, no reorder).
            out[existing_idx] = raw
    return out


def reconcile_messages(
    existing: Iterable[dict[str, Any]],
    incoming: Iterable[dict[str, Any]],
    *,
    mode: str = "replace",
    limit: int = DEFAULT_CHAT_CACHE_LIMIT,
) -> list[dict[str, Any]]:
    """Reconcile cached messages with authoritative Gateway messages by message id.

    - ``replace``: authoritative newest window; preserves Gateway order, applies
      edits, drops messages absent from the authoritative window, zero duplicates.
    - ``append``: merges newer messages onto existing messages by id; updates
      matching ids in place without reordering and appends new ids in order.
    """
    capped = max(1, min(int(limit), MAX_CHAT_CACHE_LIMIT))
    incoming_list = _dedupe_preserve_order(incoming)
    if mode != "append":
        return incoming_list[-capped:]
    merged = list(_dedupe_preserve_order(existing))
    index_by_id = {stable_message_id(msg): idx for idx, msg in enumerate(merged)}
    for msg in incoming_list:
        msg_id = stable_message_id(msg)
        idx = index_by_id.get(msg_id)
        if idx is None:
            index_by_id[msg_id] = len(merged)
            merged.append(msg)
        else:
            merged[idx] = msg
    return merged[-capped:]


def _trim_to_budget(
    messages: list[dict[str, Any]],
    *,
    limit: int,
    max_bytes: int,
) -> tuple[list[dict[str, Any]], bytes]:
    """Keep at most ``limit`` newest paint-only messages fitting within ``max_bytes``.

    Encodes each kept message at most ONCE newest-to-oldest (no binary-search
    repeated ``json.dumps`` passes).
    """
    capped = max(1, min(int(limit), MAX_CHAT_CACHE_LIMIT))
    tail = [sanitize_message_for_cache(item) for item in messages[-capped:] if isinstance(item, dict)]
    if not tail:
        return [], b"[]"

    kept_rev: list[dict[str, Any]] = []
    chunks_rev: list[bytes] = []
    total_bytes = 2  # b"[]"
    for item in reversed(tail):
        encoded = json.dumps(item, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        added = len(encoded) + (1 if chunks_rev else 0)
        if total_bytes + added > max_bytes:
            break
        total_bytes += added
        kept_rev.append(item)
        chunks_rev.append(encoded)
    if not kept_rev:
        return [], b"[]"
    kept_rev.reverse()
    chunks_rev.reverse()
    return kept_rev, b"[" + b",".join(chunks_rev) + b"]"


def _unlink_sqlite_files(path: Path) -> None:
    for suffix in ("", "-wal", "-shm"):
        candidate = Path(f"{path}{suffix}")
        try:
            candidate.unlink(missing_ok=True)
        except OSError:
            pass


class LocalChatCacheStore:
    """Bounded, disposable SQLite cache of last K messages per conversation."""

    def __init__(
        self,
        directory: Path,
        *,
        max_messages: int = DEFAULT_CHAT_CACHE_LIMIT,
        max_conversations_per_viewer: int = MAX_CONVERSATIONS_PER_VIEWER,
        max_viewers: int = MAX_VIEWERS,
        max_conversation_bytes: int = MAX_CONVERSATION_BYTES,
        max_total_bytes: int = MAX_TOTAL_BYTES,
        host_data: Any = None,
    ):
        from lens.plugin.data import open_relational_handle

        self.path = directory / "chat-cache.sqlite3"
        self._host_data = host_data
        self.max_messages = max(1, min(int(max_messages), MAX_CHAT_CACHE_LIMIT))
        self.max_conversations_per_viewer = max(1, int(max_conversations_per_viewer))
        self.max_viewers = max(1, int(max_viewers))
        self.max_conversation_bytes = max(1024, int(max_conversation_bytes))
        self.max_total_bytes = max(self.max_conversation_bytes, int(max_total_bytes))
        self._handle = open_relational_handle(
            owner_plugin="lens.nexus",
            slug="chat-cache",
            tables=("local_chat_cache",),
            durability="rebuildable",
            storage_class="cache",
            retention="14d",
            host_data=host_data,
            path_override=self.path,
        )

    def _refuse_symlink(self) -> None:
        if self._host_data is not None:
            return
        try:
            st = os.lstat(self.path)
        except FileNotFoundError:
            return
        if stat.S_ISLNK(st.st_mode):
            raise OSError(f"refusing symlinked chat cache path: {self.path}")

    def _open_connection(self) -> sqlite3.Connection:
        self._refuse_symlink()
        conn = self._handle.open(
            mode="rw",
            timeout=2.0,
            isolation_level=None,
            synchronous="NORMAL",
            journal_mode=None,
        )
        db_key = self._handle.stat_key()
        try:
            if db_key is None or db_key not in _INITIALIZED_DBS:
                conn.execute("PRAGMA journal_mode=WAL")
                conn.execute(
                    """CREATE TABLE IF NOT EXISTS local_chat_cache (
                        viewer_key TEXT NOT NULL,
                        gateway_url TEXT NOT NULL,
                        operator_name TEXT NOT NULL,
                        operator_project TEXT NOT NULL,
                        kind TEXT NOT NULL,
                        conversation_key TEXT NOT NULL,
                        target TEXT NOT NULL,
                        agent_id TEXT,
                        session_id TEXT,
                        messages_json BLOB NOT NULL,
                        byte_size INTEGER NOT NULL,
                        message_count INTEGER NOT NULL,
                        updated_at INTEGER NOT NULL,
                        PRIMARY KEY(viewer_key, kind, conversation_key)
                    )"""
                )
                conn.execute(
                    """CREATE INDEX IF NOT EXISTS local_chat_cache_lru
                        ON local_chat_cache(updated_at ASC)"""
                )
                conn.execute(
                    """CREATE INDEX IF NOT EXISTS local_chat_cache_gateway
                        ON local_chat_cache(gateway_url, kind, conversation_key)"""
                )
                _INITIALIZED_DBS.add(db_key)
        except Exception:
            conn.close()
            raise
        return conn

    @contextmanager
    def _db(self):
        try:
            conn = self._open_connection()
        except sqlite3.DatabaseError:
            logger.warning("chat cache corrupted at %s; recreating empty derived cache", self.path)
            _unlink_sqlite_files(self.path)
            _INITIALIZED_DBS.clear()
            conn = self._open_connection()
        try:
            yield conn
        finally:
            conn.close()

    def _decode_row(
        self,
        row: tuple[Any, ...],
        *,
        limit: int,
    ) -> dict[str, Any] | None:
        (
            gateway_url,
            operator_name,
            operator_project,
            kind,
            conversation_key,
            target,
            agent_id,
            session_id,
            messages_blob,
            updated_at,
        ) = row
        try:
            raw_text = (
                messages_blob.decode("utf-8")
                if isinstance(messages_blob, (bytes, bytearray))
                else str(messages_blob)
            )
            parsed = json.loads(raw_text)
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None
        if not isinstance(parsed, list):
            return None
        capped = max(1, min(int(limit), self.max_messages))
        messages = [
            sanitize_message_for_cache(item)
            for item in parsed
            if isinstance(item, dict)
        ][-capped:]
        return {
            "cached": True,
            "kind": kind,
            "conversationKey": conversation_key,
            "target": target,
            "agentId": agent_id,
            "sessionId": session_id,
            "updatedAt": int(updated_at),
            "viewer": {
                "gatewayUrl": gateway_url,
                "localOperatorName": operator_name,
                "localOperatorProject": operator_project,
            },
            "messages": messages,
        }

    def read(
        self,
        *,
        gateway_url: str,
        operator_name: str,
        operator_project: str,
        kind: str,
        conversation_key: str,
        limit: int | None = None,
    ) -> dict[str, Any] | None:
        """Read cached messages for one exact proved viewer and conversation."""
        if kind not in VALID_KINDS or not self.path.exists():
            return None
        viewer_key = chat_cache_viewer(gateway_url, operator_name, operator_project)
        effective_limit = self.max_messages if limit is None else max(1, min(int(limit), self.max_messages))
        try:
            with self._db() as conn:
                row = conn.execute(
                    """SELECT gateway_url, operator_name, operator_project, kind, conversation_key,
                              target, agent_id, session_id, messages_json, updated_at
                       FROM local_chat_cache
                       WHERE viewer_key = ? AND kind = ? AND conversation_key = ?""",
                    (viewer_key, kind, conversation_key),
                ).fetchone()
        except sqlite3.DatabaseError:
            logger.warning("chat cache read failed due to database error; clearing corrupt cache")
            _unlink_sqlite_files(self.path)
            _INITIALIZED_DBS.clear()
            return None
        if not row:
            return None
        return self._decode_row(row, limit=effective_limit)

    def read_unambiguous_gateway(
        self,
        *,
        gateway_url: str,
        kind: str,
        conversation_key: str,
        limit: int | None = None,
    ) -> dict[str, Any] | None:
        """Cold-open fallback: read only if this normalized Gateway URL has at most one viewer stored."""
        if kind not in VALID_KINDS or not self.path.exists():
            return None
        normalized_gw = normalize_gateway_url(gateway_url)
        effective_limit = self.max_messages if limit is None else max(1, min(int(limit), self.max_messages))
        try:
            with self._db() as conn:
                viewers = conn.execute(
                    """SELECT DISTINCT viewer_key FROM local_chat_cache
                       WHERE gateway_url = ? LIMIT 2""",
                    (normalized_gw,),
                ).fetchall()
                if len(viewers) != 1:
                    return None
                viewer_key = viewers[0][0]
                row = conn.execute(
                    """SELECT gateway_url, operator_name, operator_project, kind, conversation_key,
                              target, agent_id, session_id, messages_json, updated_at
                       FROM local_chat_cache
                       WHERE viewer_key = ? AND kind = ? AND conversation_key = ?""",
                    (viewer_key, kind, conversation_key),
                ).fetchone()
        except sqlite3.DatabaseError:
            logger.warning("chat cache cold read failed due to database error; clearing corrupt cache")
            _unlink_sqlite_files(self.path)
            _INITIALIZED_DBS.clear()
            return None
        if not row:
            return None
        return self._decode_row(row, limit=effective_limit)

    def _prune(self, conn: sqlite3.Connection, viewer_key: str) -> None:
        # 1. Bound conversations per viewer (LRU by updated_at).
        conn.execute(
            """DELETE FROM local_chat_cache
               WHERE viewer_key = ?
                 AND (kind, conversation_key) NOT IN (
                   SELECT kind, conversation_key FROM local_chat_cache
                   WHERE viewer_key = ?
                   ORDER BY updated_at DESC, conversation_key DESC
                   LIMIT ?
                 )""",
            (viewer_key, viewer_key, self.max_conversations_per_viewer),
        )
        # 2. Bound total distinct viewers (LRU by newest updated_at).
        stale_viewers = [
            row[0]
            for row in conn.execute(
                """SELECT viewer_key FROM local_chat_cache
                   GROUP BY viewer_key
                   ORDER BY MAX(updated_at) DESC, viewer_key DESC
                   LIMIT -1 OFFSET ?""",
                (self.max_viewers,),
            ).fetchall()
        ]
        for old_viewer in stale_viewers:
            conn.execute("DELETE FROM local_chat_cache WHERE viewer_key = ?", (old_viewer,))
        # 3. Bound total serialized bytes across the entire cache (global LRU eviction).
        rows = conn.execute(
            """SELECT viewer_key, kind, conversation_key, byte_size
               FROM local_chat_cache
               ORDER BY updated_at DESC, conversation_key DESC"""
        ).fetchall()
        total = 0
        to_drop: list[tuple[str, str, str]] = []
        for idx, (vk, kind, conv_key, byte_size) in enumerate(rows):
            size = max(0, int(byte_size))
            if idx > 0 and total + size > self.max_total_bytes:
                to_drop.append((vk, kind, conv_key))
            else:
                total += size
        for vk, kind, conv_key in to_drop:
            conn.execute(
                "DELETE FROM local_chat_cache WHERE viewer_key = ? AND kind = ? AND conversation_key = ?",
                (vk, kind, conv_key),
            )

    def write(
        self,
        *,
        gateway_url: str,
        operator_name: str,
        operator_project: str,
        kind: str,
        conversation_key: str,
        target: str,
        messages: Iterable[dict[str, Any]],
        mode: str = "replace",
        agent_id: str | None = None,
        session_id: str | None = None,
        limit: int | None = None,
    ) -> dict[str, Any]:
        """Reconcile and persist the last K messages for one conversation."""
        if kind not in VALID_KINDS:
            raise ValueError(f"unsupported chat cache kind: {kind}")
        normalized_gw = normalize_gateway_url(gateway_url)
        clean_operator = operator_name.strip()
        clean_project = operator_project.strip()
        if not normalized_gw or not clean_operator or not clean_project or not conversation_key.strip():
            raise ValueError("chat cache write requires gateway, operator, project, and conversation key")
        viewer_key = chat_cache_viewer(normalized_gw, clean_operator, clean_project)
        effective_limit = self.max_messages if limit is None else max(1, min(int(limit), self.max_messages))
        now_ms = int(time.time() * 1000)

        with self._db() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                existing_messages: list[dict[str, Any]] = []
                if mode == "append":
                    row = conn.execute(
                        """SELECT messages_json FROM local_chat_cache
                           WHERE viewer_key = ? AND kind = ? AND conversation_key = ?""",
                        (viewer_key, kind, conversation_key),
                    ).fetchone()
                    if row:
                        try:
                            raw = row[0].decode("utf-8") if isinstance(row[0], (bytes, bytearray)) else str(row[0])
                            parsed = json.loads(raw)
                            if isinstance(parsed, list):
                                existing_messages = [item for item in parsed if isinstance(item, dict)]
                        except (UnicodeDecodeError, json.JSONDecodeError):
                            existing_messages = []
                reconciled = reconcile_messages(
                    existing_messages,
                    messages,
                    mode=mode,
                    limit=effective_limit,
                )
                trimmed, payload = _trim_to_budget(
                    reconciled,
                    limit=effective_limit,
                    max_bytes=self.max_conversation_bytes,
                )
                conn.execute(
                    """INSERT INTO local_chat_cache (
                           viewer_key, gateway_url, operator_name, operator_project,
                           kind, conversation_key, target, agent_id, session_id,
                           messages_json, byte_size, message_count, updated_at
                       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(viewer_key, kind, conversation_key) DO UPDATE SET
                           gateway_url = excluded.gateway_url,
                           operator_name = excluded.operator_name,
                           operator_project = excluded.operator_project,
                           target = excluded.target,
                           agent_id = excluded.agent_id,
                           session_id = excluded.session_id,
                           messages_json = excluded.messages_json,
                           byte_size = excluded.byte_size,
                           message_count = excluded.message_count,
                           updated_at = excluded.updated_at""",
                    (
                        viewer_key,
                        normalized_gw,
                        clean_operator,
                        clean_project,
                        kind,
                        conversation_key,
                        target,
                        agent_id,
                        session_id,
                        payload,
                        len(payload),
                        len(trimmed),
                        now_ms,
                    ),
                )
                self._prune(conn, viewer_key)
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise
        return {
            "ok": True,
            "storedCount": len(trimmed),
            "byteSize": len(payload),
            "updatedAt": now_ms,
        }

    def clear(
        self,
        *,
        gateway_url: str | None = None,
        operator_name: str | None = None,
        operator_project: str | None = None,
        kind: str | None = None,
        conversation_key: str | None = None,
    ) -> dict[str, Any]:
        """Clear one cached conversation, one viewer's cache, or the entire derived cache."""
        if not self.path.exists():
            return {"ok": True, "cleared": 0}
        try:
            with self._db() as conn:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    if gateway_url and operator_name and operator_project:
                        viewer_key = chat_cache_viewer(gateway_url, operator_name, operator_project)
                        if kind and conversation_key:
                            cur = conn.execute(
                                "DELETE FROM local_chat_cache WHERE viewer_key = ? AND kind = ? AND conversation_key = ?",
                                (viewer_key, kind, conversation_key),
                            )
                        else:
                            cur = conn.execute(
                                "DELETE FROM local_chat_cache WHERE viewer_key = ?",
                                (viewer_key,),
                            )
                    else:
                        cur = conn.execute("DELETE FROM local_chat_cache")
                    cleared = cur.rowcount if cur.rowcount is not None and cur.rowcount >= 0 else 0
                    conn.execute("COMMIT")
                except Exception:
                    conn.execute("ROLLBACK")
                    raise
        except sqlite3.DatabaseError:
            _unlink_sqlite_files(self.path)
            _INITIALIZED_DBS.clear()
            return {"ok": True, "cleared": 0}
        return {"ok": True, "cleared": cleared}
