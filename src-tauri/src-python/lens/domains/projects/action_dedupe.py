"""Semantic + lexical ticket duplicate detection, derived vector cache, and non-destructive archive (T-1335).

Product data lives in ``ui-cache.sqlite3`` (``action_items`` archive columns,
``action_item_links``, ``board_links``, ``action_item_updates``). The vector/FTS
index lives strictly in a separate derived cache file
(``ticket-dedupe-index.sqlite3``) next to the store and can be rebuilt at any
time without touching product tables.
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
import select
import shutil
import sqlite3
import struct
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, TYPE_CHECKING

from lens.domains.projects import board_lane
from lens.domains.projects.action_board_rules import has_control_character, single_line_text
from lens.domains.projects.action_column_rules import ColumnsCache, item_scope
from lens.stores.board_schema import coerce_epoch_seconds
from lens.schemas import (
    ActionItem,
    ActionItemArchiveArgs,
    ActionItemCheckDuplicatesArgs,
    ActionItemCheckDuplicatesResult,
    ActionItemDuplicateMatch,
    ActionItemRestoreArgs,
    ActionItemsArchivedListArgs,
    ActionItemsListResult,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

STRONG_DUPLICATE_THRESHOLD = 0.78
STRONG_ANCHOR_THRESHOLD = 0.70
MEDIUM_DUPLICATE_THRESHOLD = 0.60
DONE_REGRESSION_THRESHOLD = 0.74
ANCHOR_TICKET_OR_ERROR_BONUS = 0.08
ANCHOR_PATH_OR_SYMBOL_BONUS = 0.05
ANCHOR_BONUS_CAP = 0.15
MIN_DISTINCT_REASON_CHARS = 8
MAX_ARCHIVE_REASON_CHARS = 500
MAX_CANONICAL_HOPS = 8

_STOP_WORDS = frozenset({
    "a", "an", "and", "are", "as", "at", "be", "been", "being", "but", "by",
    "can", "do", "does", "done", "for", "from", "get", "has", "have", "if",
    "in", "into", "is", "it", "its", "more", "no", "not", "of", "on", "only",
    "or", "our", "out", "over", "per", "so", "some", "still", "than", "that",
    "the", "their", "them", "then", "there", "these", "they", "this", "to",
    "up", "use", "using", "via", "was", "we", "were", "what", "when", "where",
    "which", "while", "who", "will", "with", "without", "work", "should",
    "must", "need", "needs", "make", "add", "fix", "update", "support",
})

_TICKET_REF_RE = re.compile(r"\b(?:T|D|TH)-[1-9][0-9]*\b", re.IGNORECASE)
_BRACKET_ERR_RE = re.compile(r"\[[a-z][a-z0-9_.-]*:[a-z0-9_.-]+\]", re.IGNORECASE)
_ERR_CODE_RE = re.compile(r"\b(?:ERR_[A-Z0-9_]{2,}|E[0-9]{4})\b")
_PATH_RE = re.compile(
    r"(?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}"
    r"|\b[A-Za-z0-9_.-]+\.(?:py|rs|ts|tsx|js|jsx|mjs|cjs|css|sql|toml|yaml|yml|json|md)\b"
)
_SNAKE_IDENT_RE = re.compile(r"\b[a-z][a-z0-9]*_[a-z0-9_]{5,}\b")
_TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9_-]*")

# Optional test hook: (texts: list[str]) -> tuple[str, list[list[float]]] | None
_TEST_EMBEDDER: Callable[[list[str]], tuple[str, list[list[float]]] | None] | None = None
_EMBED_WORKER_LOCK = threading.Lock()
_EMBED_WORKER_PROC: subprocess.Popen[str] | None = None
_EMBED_WORKER_BIN: str | None = None
_EMBED_WORKER_UNAVAILABLE_UNTIL: float = 0.0


def set_embedder_for_testing(
    fn: Callable[[list[str]], tuple[str, list[list[float]]] | None] | None,
) -> None:
    """Install or clear a deterministic embedder callback for offline unit tests."""
    global _TEST_EMBEDDER
    _TEST_EMBEDDER = fn


class ActionItemDuplicateBlockedError(RuntimeError):
    """Structured refusal raised when create-time dedupe blocks on a strong match (D-111a)."""

    code = "duplicate_ticket_blocked"

    def __init__(self, check: ActionItemCheckDuplicatesResult) -> None:
        self.check = check
        top = check.matches[:3]
        payload = {
            "code": self.code,
            "mode": check.mode,
            "verdict": check.verdict,
            "matches": [m.model_dump() for m in top],
            "resolutions": ["add_update", "link_and_create", "create_distinct"],
        }
        refs = ", ".join(m.ref or m.item_id for m in top)
        super().__init__(
            f"[lens:{self.code}] Possible duplicate of {refs}; choose add_update, "
            f"link_and_create, or create_distinct with a reason. "
            f"PAYLOAD:{json.dumps(payload, ensure_ascii=False, separators=(',', ':'))}"
        )


@dataclass(frozen=True)
class TicketRecord:
    item_id: str
    ref: str | None
    ref_number: int | None
    title: str
    description: str
    labels: tuple[str, ...]
    project_id: str
    status: str
    status_kind: str
    assignee_id: str
    idea: bool
    kind: str
    created_at_ms: int
    updated_at_ms: int
    archived_at_ms: int | None
    canonical_item_id: str | None
    updates_text: str
    update_count: int
    comments_text: str
    comment_count: int
    link_count: int
    combined_text: str
    content_hash: str
    title_tokens: frozenset[str]
    all_tokens: frozenset[str]
    strong_anchors: frozenset[str]
    path_anchors: frozenset[str]


def normalize_tokens(text: str, *, drop_stops: bool = True) -> frozenset[str]:
    tokens: set[str] = set()
    for m in _TOKEN_RE.finditer((text or "").lower()):
        tok = m.group(0).strip("-_")
        if not tok:
            continue
        if len(tok) < 2 and not tok.isdigit():
            continue
        if drop_stops and tok in _STOP_WORDS:
            continue
        tokens.add(tok)
        if "-" in tok or "_" in tok:
            for part in re.split(r"[-_]+", tok):
                if (len(part) >= 2 or part.isdigit()) and (not drop_stops or part not in _STOP_WORDS):
                    tokens.add(part)
    return frozenset(tokens)


def extract_exact_anchors(text: str) -> tuple[frozenset[str], frozenset[str]]:
    """Extract (ticket_or_error_anchors, path_or_symbol_anchors) from free text."""
    raw = text or ""
    strong: set[str] = set()
    paths: set[str] = set()
    for m in _TICKET_REF_RE.finditer(raw):
        strong.add(m.group(0).upper())
    for m in _BRACKET_ERR_RE.finditer(raw):
        strong.add(m.group(0).lower())
    for m in _ERR_CODE_RE.finditer(raw):
        strong.add(m.group(0).upper())
    for m in _PATH_RE.finditer(raw):
        p = m.group(0).strip("./").lower()
        if len(p) >= 4:
            paths.add(p)
            base = p.rsplit("/", 1)[-1]
            if len(base) >= 4:
                paths.add(base)
    for m in _SNAKE_IDENT_RE.finditer(raw):
        ident = m.group(0).lower()
        if len(ident) >= 8:
            paths.add(ident)
    return frozenset(strong), frozenset(paths)


def _token_dice(a: frozenset[str], b: frozenset[str]) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    if inter == 0:
        return 0.0
    return (2.0 * inter) / (len(a) + len(b))


def _token_overlap_coeff(a: frozenset[str], b: frozenset[str]) -> float:
    if not a or not b:
        return 0.0
    inter = len(a & b)
    if inter == 0:
        return 0.0
    return inter / min(len(a), len(b))


def _lexical_similarity(
    q_title: str,
    q_title_tokens: frozenset[str],
    q_all_tokens: frozenset[str],
    cand: TicketRecord,
    fts_boost: float = 0.0,
) -> float:
    qt = " ".join((q_title or "").lower().split())
    ct = " ".join((cand.title or "").lower().split())
    if qt and qt == ct:
        return 1.0
    title_dice = _token_dice(q_title_tokens, cand.title_tokens)
    all_dice = _token_dice(q_all_tokens, cand.all_tokens)
    # Contained-title boost when one title is a clean subset of the other (>= 3 tokens).
    title_contain = 0.0
    if len(q_title_tokens) >= 3 and len(cand.title_tokens) >= 3:
        title_contain = _token_overlap_coeff(q_title_tokens, cand.title_tokens) * 0.85
    raw = max(
        0.65 * title_dice + 0.35 * all_dice,
        0.50 * all_dice + 0.50 * title_dice,
        0.75 * title_contain + 0.25 * all_dice,
    )
    if fts_boost > 0.0 and raw > 0.0:
        raw = min(1.0, raw + min(0.08, fts_boost * 0.08))
    return max(0.0, min(1.0, raw))


def _anchor_overlap(
    q_strong: frozenset[str],
    q_paths: frozenset[str],
    c_strong: frozenset[str],
    c_paths: frozenset[str],
) -> tuple[float, list[str]]:
    shared_strong = sorted(q_strong & c_strong)
    shared_paths = sorted(q_paths & c_paths)
    bonus = (
        len(shared_strong) * ANCHOR_TICKET_OR_ERROR_BONUS
        + len(shared_paths) * ANCHOR_PATH_OR_SYMBOL_BONUS
    )
    bonus = min(ANCHOR_BONUS_CAP, bonus)
    shared = shared_strong + [p for p in shared_paths if p not in shared_strong]
    return bonus, shared[:6]


def _cosine_similarity(a: tuple[float, ...] | list[float], b: tuple[float, ...] | list[float]) -> float:
    if not a or len(a) != len(b):
        return 0.0
    dot = 0.0
    na = 0.0
    nb = 0.0
    for x, y in zip(a, b):
        dot += x * y
        na += x * x
        nb += y * y
    if na <= 0.0 or nb <= 0.0:
        return 0.0
    sim = dot / math.sqrt(na * nb)
    return max(0.0, min(1.0, sim))


def _combine_scores(
    dense_sim: float | None,
    lexical_sim: float,
    anchor_bonus: float,
) -> float:
    if dense_sim is None:
        return min(1.0, lexical_sim + anchor_bonus)
    blended = 0.62 * dense_sim + 0.38 * lexical_sim
    # Preserve strong semantic paraphrases even when wording differs, and preserve verbatim lexical matches.
    base = blended
    if dense_sim >= 0.72:
        base = max(base, 0.94 * dense_sim)
    if lexical_sim >= 0.85:
        base = max(base, 0.94 * lexical_sim)
    return max(0.0, min(1.0, base + anchor_bonus))


def _find_embed_binary() -> str | None:
    env_bin = os.environ.get("PACT_MEMORY_MCP_BIN", "").strip()
    if env_bin and os.path.isfile(env_bin) and os.access(env_bin, os.X_OK):
        return env_bin
    home_bin = Path.home() / ".local" / "bin" / "pact-memory-mcp"
    if home_bin.is_file() and os.access(home_bin, os.X_OK):
        return str(home_bin)
    found = shutil.which("pact-memory-mcp")
    return found


def _close_worker_locked() -> None:
    global _EMBED_WORKER_PROC, _EMBED_WORKER_BIN
    proc = _EMBED_WORKER_PROC
    _EMBED_WORKER_PROC = None
    _EMBED_WORKER_BIN = None
    if proc is not None:
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.terminate()
            proc.wait(timeout=1.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


def _embed_timeout_secs() -> float:
    raw = os.environ.get("LENS_DEDUPE_EMBED_TIMEOUT_S", "").strip()
    if raw:
        try:
            return max(0.05, float(raw))
        except ValueError:
            pass
    return 15.0


def _readline_with_timeout(stream: Any, timeout_s: float) -> str | None:
    """Read a line from a subprocess pipe with a bounded POSIX select timeout."""
    try:
        ready, _, _ = select.select([stream], [], [], timeout_s)
    except (OSError, ValueError):
        return None
    if not ready:
        return None
    return stream.readline()


def _embed_texts(texts: list[str]) -> tuple[str, list[list[float]]] | None:
    """Embed texts locally via pact-memory-mcp (bge-small-en-v1.5) or test hook.

    Returns ``(model_id, vectors)`` or ``None`` on unavailable/timeout so callers
    degrade transparently to ``lexical_fallback``.
    """
    if not texts:
        return ("", [])
    if _TEST_EMBEDDER is not None:
        return _TEST_EMBEDDER(texts)
    if os.environ.get("LENS_DEDUPE_DISABLE_VECTOR", "").strip() in ("1", "true", "yes"):
        return None
    global _EMBED_WORKER_PROC, _EMBED_WORKER_BIN, _EMBED_WORKER_UNAVAILABLE_UNTIL
    now = time.monotonic()
    if now < _EMBED_WORKER_UNAVAILABLE_UNTIL:
        return None
    bin_path = _find_embed_binary()
    if not bin_path:
        _EMBED_WORKER_UNAVAILABLE_UNTIL = now + 30.0
        return None
    with _EMBED_WORKER_LOCK:
        for attempt in range(2):
            try:
                if (
                    _EMBED_WORKER_PROC is None
                    or _EMBED_WORKER_PROC.poll() is not None
                    or _EMBED_WORKER_BIN != bin_path
                ):
                    _close_worker_locked()
                    env = dict(os.environ)
                    env.setdefault("ORT_NUM_THREADS", "2")
                    env.setdefault("OMP_NUM_THREADS", "2")
                    _EMBED_WORKER_PROC = subprocess.Popen(
                        [
                            bin_path,
                            "--provider",
                            "fastembed-onnx",
                            "--model",
                            "BAAI/bge-small-en-v1.5",
                            "--dimensions",
                            "384",
                            "embed-texts",
                            "--stream",
                        ],
                        stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL,
                        text=True,
                        bufsize=1,
                        env=env,
                    )
                    _EMBED_WORKER_BIN = bin_path
                proc = _EMBED_WORKER_PROC
                assert proc is not None and proc.stdin is not None and proc.stdout is not None
                req = json.dumps({"texts": texts, "kind": "document"}, ensure_ascii=False)
                proc.stdin.write(req + "\n")
                proc.stdin.flush()
                line = _readline_with_timeout(proc.stdout, _embed_timeout_secs())
                if line is None:
                    logger.debug("ticket dedupe vector worker timed out after %.2fs", _embed_timeout_secs())
                    _close_worker_locked()
                    _EMBED_WORKER_UNAVAILABLE_UNTIL = time.monotonic() + 30.0
                    return None
                if not line:
                    _close_worker_locked()
                    if attempt == 0:
                        continue
                    _EMBED_WORKER_UNAVAILABLE_UNTIL = time.monotonic() + 30.0
                    return None
                resp = json.loads(line)
                provider_id = str(resp.get("provider") or "")
                vectors = resp.get("vectors")
                model_id = str(resp.get("model") or "BAAI/bge-small-en-v1.5")
                if (
                    provider_id == "hash-dev"
                    or not isinstance(vectors, list)
                    or len(vectors) != len(texts)
                ):
                    _close_worker_locked()
                    _EMBED_WORKER_UNAVAILABLE_UNTIL = time.monotonic() + 30.0
                    return None
                return model_id, [[float(x) for x in vec] for vec in vectors]
            except Exception as exc:
                logger.debug("ticket dedupe vector worker fallback: %s", exc)
                _close_worker_locked()
                if attempt == 0:
                    continue
                _EMBED_WORKER_UNAVAILABLE_UNTIL = time.monotonic() + 30.0
                return None
    return None


def _derived_cache_path(conn: sqlite3.Connection) -> Path | None:
    """Place the derived dedupe index beside the main SQLite DB (isolated per profile/test)."""
    try:
        for _seq, name, filename in conn.execute("PRAGMA database_list").fetchall():
            if name == "main" and filename:
                return Path(filename).resolve().parent / "ticket-dedupe-index.sqlite3"
    except Exception:
        pass
    return None


def _open_derived_cache(conn: sqlite3.Connection) -> sqlite3.Connection:
    cache_path = _derived_cache_path(conn)
    target = str(cache_path) if cache_path is not None else ":memory:"
    if cache_path is not None:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_conn = sqlite3.connect(target, timeout=5.0)
    cache_conn.execute("PRAGMA journal_mode = WAL")
    cache_conn.execute("PRAGMA synchronous = NORMAL")
    cache_conn.execute(
        """
        CREATE TABLE IF NOT EXISTS ticket_vectors (
            item_id TEXT PRIMARY KEY,
            content_hash TEXT NOT NULL,
            model_id TEXT NOT NULL,
            dim INTEGER NOT NULL,
            vector_blob BLOB NOT NULL,
            updated_at REAL NOT NULL
        )
        """
    )
    cache_conn.execute(
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS ticket_fts USING fts5(
            item_id UNINDEXED,
            title,
            description,
            labels,
            updates,
            anchors,
            tokenize='porter unicode61'
        )
        """
    )
    cache_conn.commit()
    return cache_conn


def _pack_vector(vec: list[float]) -> bytes:
    return struct.pack(f"<{len(vec)}f", *vec)


def _unpack_vector(blob: bytes, dim: int) -> tuple[float, ...]:
    if dim <= 0 or len(blob) != dim * 4:
        return ()
    return struct.unpack(f"<{dim}f", blob)


def _build_ticket_text(
    title: str,
    description: str,
    labels: list[str] | tuple[str, ...],
    project_id: str,
    updates_text: str = "",
    comments_text: str = "",
) -> str:
    # Do not inject project_id into similarity text: tickets are already scoped by
    # project_id, and injecting a shared project UUID inflates same-project overlap.
    _ = project_id
    parts = [title.strip()]
    if description.strip():
        parts.append(description.strip()[:4000])
    if labels:
        parts.append(" ".join(str(l).strip() for l in labels if str(l).strip()))
    if updates_text.strip():
        parts.append(updates_text.strip()[:1600])
    if comments_text.strip():
        parts.append(comments_text.strip()[:1200])
    return "\n".join(p for p in parts if p)


def _content_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:24]


def _coerce_epoch_ms(value: Any, default: int = 0) -> int:
    """Coerce epoch ms, epoch seconds, numeric strings, or ISO-8601 strings to int ms."""
    if value is None or isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        v = float(value)
        if not math.isfinite(v):
            return default
        return int(round(v)) if abs(v) >= 1e11 else int(round(v * 1000))
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return default
        try:
            v = float(s)
            if math.isfinite(v):
                return int(round(v)) if abs(v) >= 1e11 else int(round(v * 1000))
        except ValueError:
            pass
    sec = coerce_epoch_seconds(value, default=None)
    return int(round(sec * 1000)) if sec is not None else default


def load_ticket_records(
    conn: sqlite3.Connection,
    *,
    project_id: str | None = None,
    include_archived: bool = True,
) -> list[TicketRecord]:
    """Load tickets with bounded update/comment context from an active read snapshot."""
    cols = {row[1] for row in conn.execute("PRAGMA table_info(action_items)").fetchall()}
    has_archived = "archived_at" in cols and "canonical_item_id" in cols
    select_cols = (
        "id, item_json, ref_number, archived_at, canonical_item_id"
        if has_archived
        else "id, item_json, ref_number, NULL, NULL"
    )
    where = ["1=1"]
    params: list[Any] = []
    if project_id is not None:
        where.append("COALESCE(project_id, '') = ?")
        params.append(project_id)
    if not include_archived and has_archived:
        where.append("archived_at IS NULL")
    rows = conn.execute(
        f"SELECT {select_cols} FROM action_items WHERE {' AND '.join(where)} ORDER BY updated_at DESC",
        params,
    ).fetchall()

    # Batch recent updates (up to 8 per ticket) without N+1 queries.
    updates_by_item: dict[str, list[str]] = {}
    update_counts: dict[str, int] = {}
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_item_updates'").fetchone():
        for item_id, body in conn.execute(
            "SELECT item_id, body FROM action_item_updates ORDER BY created_at DESC"
        ).fetchall():
            iid = str(item_id)
            update_counts[iid] = update_counts.get(iid, 0) + 1
            bucket = updates_by_item.setdefault(iid, [])
            if len(bucket) < 8:
                bucket.append(str(body or "")[:240])

    # Batch recent comment entries (up to 6 per ticket) if comment store exists.
    comments_by_item: dict[str, list[str]] = {}
    comment_counts: dict[str, int] = {}
    has_threads = (
        conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='comment_threads'").fetchone()
        is not None
        and conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='comment_entries'").fetchone()
        is not None
    )
    if has_threads:
        try:
            for item_id, body in conn.execute(
                """
                SELECT t.subject_key, e.body
                FROM comment_threads t
                JOIN comment_entries e ON e.thread_id = t.id
                WHERE t.subject_kind = 'task'
                ORDER BY e.created_at DESC
                """
            ).fetchall():
                iid = str(item_id)
                comment_counts[iid] = comment_counts.get(iid, 0) + 1
                bucket = comments_by_item.setdefault(iid, [])
                if len(bucket) < 6:
                    bucket.append(str(body or "")[:240])
        except Exception:
            pass

    link_counts: dict[str, int] = {}
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_item_links'").fetchone():
        for src, tgt in conn.execute("SELECT source_item_id, target_item_id FROM action_item_links").fetchall():
            link_counts[str(src)] = link_counts.get(str(src), 0) + 1
            link_counts[str(tgt)] = link_counts.get(str(tgt), 0) + 1

    columns = ColumnsCache(conn)
    records: list[TicketRecord] = []
    for item_id, raw_json, ref_num, archived_col, canon_col in rows:
        iid = str(item_id)
        try:
            payload = json.loads(str(raw_json or "{}"))
            if not isinstance(payload, dict):
                payload = {}
        except Exception:
            payload = {}
        proj = str(payload.get("egregoreProjectId") or payload.get("project_id") or "")
        scope = columns.get(proj)
        served_status = scope.serve(payload.get("status"))
        status_kind = scope.kind_of(served_status)
        title = str(payload.get("title") or "").strip()
        desc = str(payload.get("description") or "").strip()
        labels = tuple(str(v).strip() for v in (payload.get("labels") or []) if str(v).strip())
        assignee_raw = payload.get("assignee")
        assignee_id = str(assignee_raw.get("id") or "") if isinstance(assignee_raw, dict) else ""
        archived_ms: int | None = None
        if archived_col is not None:
            archived_ms = _coerce_epoch_ms(archived_col, default=0) or None
        elif payload.get("archivedAt") is not None:
            coerced_arch = _coerce_epoch_ms(payload.get("archivedAt"), default=0)
            archived_ms = coerced_arch if coerced_arch > 0 else None
        canonical_id = str(canon_col) if canon_col else (
            str(payload["canonicalItemId"]) if payload.get("canonicalItemId") else None
        )
        upd_text = " ".join(updates_by_item.get(iid, ()))
        cmt_text = " ".join(comments_by_item.get(iid, ()))
        combined = _build_ticket_text(title, desc, labels, proj, upd_text, cmt_text)
        strong_a, path_a = extract_exact_anchors(combined)
        ref = f"T-{int(ref_num)}" if ref_num is not None else None
        records.append(
            TicketRecord(
                item_id=iid,
                ref=ref,
                ref_number=int(ref_num) if ref_num is not None else None,
                title=title,
                description=desc,
                labels=labels,
                project_id=proj,
                status=served_status,
                status_kind=status_kind,
                assignee_id=assignee_id,
                idea=bool(payload.get("idea") is True),
                kind=str(payload.get("kind") or "ticket"),
                created_at_ms=_coerce_epoch_ms(payload.get("createdAt"), default=0),
                updated_at_ms=_coerce_epoch_ms(payload.get("updatedAt"), default=0),
                archived_at_ms=archived_ms,
                canonical_item_id=canonical_id,
                updates_text=upd_text,
                update_count=update_counts.get(iid, 0),
                comments_text=cmt_text,
                comment_count=comment_counts.get(iid, 0),
                link_count=link_counts.get(iid, 0),
                combined_text=combined,
                content_hash=_content_hash(combined),
                title_tokens=normalize_tokens(title),
                all_tokens=normalize_tokens(combined),
                strong_anchors=strong_a,
                path_anchors=path_a,
            )
        )
    return records


def sync_derived_index(
    conn: sqlite3.Connection,
    records: list[TicketRecord],
    extra_query_text: str | None = None,
) -> tuple[str, str, dict[str, tuple[float, ...]], tuple[float, ...] | None, dict[str, float]]:
    """Incrementally sync FTS5 + dense vector cache for ``records``.

    Returns ``(mode, model_id, vectors_by_id, query_vector, fts_scores_by_id)``.
    Any SQLite error on the derived cache degrades cleanly to pure in-memory
    lexical scoring so a corrupt or locked cache never blocks ticket creation.
    """
    cache: sqlite3.Connection | None = None
    try:
        cache = _open_derived_cache(conn)
        # 1. Sync FTS5 rows incrementally via content_hash check.
        existing_hashes: dict[str, tuple[str, str, int, bytes]] = {}
        for iid, chash, model_id, dim, blob in cache.execute(
            "SELECT item_id, content_hash, model_id, dim, vector_blob FROM ticket_vectors"
        ).fetchall():
            existing_hashes[str(iid)] = (str(chash), str(model_id), int(dim), bytes(blob))

        existing_fts_ids = {
            str(r[0]) for r in cache.execute("SELECT item_id FROM ticket_fts").fetchall()
        }

        to_embed_records: list[TicketRecord] = []
        vectors_by_id: dict[str, tuple[float, ...]] = {}
        cached_model_id = ""

        for rec in records:
            cached = existing_hashes.get(rec.item_id)
            fts_stale = rec.item_id not in existing_fts_ids or (cached is None or cached[0] != rec.content_hash)
            if fts_stale:
                cache.execute("DELETE FROM ticket_fts WHERE item_id = ?", (rec.item_id,))
                anchors_str = " ".join(sorted(rec.strong_anchors | rec.path_anchors))
                cache.execute(
                    "INSERT INTO ticket_fts (item_id, title, description, labels, updates, anchors) VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        rec.item_id,
                        rec.title,
                        rec.description[:4000],
                        " ".join(rec.labels),
                        rec.updates_text[:1600],
                        anchors_str,
                    ),
                )
            if cached is not None and cached[0] == rec.content_hash and cached[2] > 0:
                vec = _unpack_vector(cached[3], cached[2])
                if vec:
                    vectors_by_id[rec.item_id] = vec
                    if not cached_model_id:
                        cached_model_id = cached[1]
                    continue
            to_embed_records.append(rec)

        # 2. FTS5 recall scores if querying.
        fts_scores: dict[str, float] = {}
        if extra_query_text:
            q_terms = sorted(normalize_tokens(extra_query_text))[:12]
            if q_terms:
                fts_query = " OR ".join(f'"{t}"' for t in q_terms if t)
                try:
                    raw_hits = cache.execute(
                        "SELECT item_id, bm25(ticket_fts, 4.0, 1.5, 1.0, 1.0, 2.0) AS rank "
                        "FROM ticket_fts WHERE ticket_fts MATCH ? ORDER BY rank LIMIT 60",
                        (fts_query,),
                    ).fetchall()
                    if raw_hits:
                        best = min(float(r[1]) for r in raw_hits)
                        worst = max(float(r[1]) for r in raw_hits)
                        span = max(1e-6, worst - best)
                        for iid, rank in raw_hits:
                            # bm25() in SQLite is more negative for better matches.
                            norm = 1.0 - ((float(rank) - best) / span) if span > 1e-6 else 1.0
                            fts_scores[str(iid)] = max(0.0, min(1.0, norm))
                except Exception:
                    pass

        # 3. Dense embeddings (only for stale/missing tickets + optional query text).
        texts_to_embed = [r.combined_text for r in to_embed_records]
        if extra_query_text is not None:
            texts_to_embed.append(extra_query_text)

        mode = "lexical_fallback"
        model_id = cached_model_id
        query_vec: tuple[float, ...] | None = None

        if texts_to_embed:
            embedded = _embed_texts(texts_to_embed)
            if embedded is not None:
                model_id, vecs = embedded
                now = time.time()
                for rec, vec in zip(to_embed_records, vecs[: len(to_embed_records)]):
                    if vec:
                        tvec = tuple(vec)
                        vectors_by_id[rec.item_id] = tvec
                        cache.execute(
                            """
                            INSERT INTO ticket_vectors (item_id, content_hash, model_id, dim, vector_blob, updated_at)
                            VALUES (?, ?, ?, ?, ?, ?)
                            ON CONFLICT(item_id) DO UPDATE SET
                                content_hash = excluded.content_hash,
                                model_id = excluded.model_id,
                                dim = excluded.dim,
                                vector_blob = excluded.vector_blob,
                                updated_at = excluded.updated_at
                            """,
                            (rec.item_id, rec.content_hash, model_id, len(vec), _pack_vector(vec), now),
                        )
                if extra_query_text is not None and vecs:
                    q_raw = vecs[-1]
                    if q_raw:
                        query_vec = tuple(q_raw)
                # Ensure all cached vectors match the active model dimension.
                if query_vec is not None or vectors_by_id:
                    expected_dim = len(query_vec) if query_vec is not None else len(next(iter(vectors_by_id.values())))
                    vectors_by_id = {k: v for k, v in vectors_by_id.items() if len(v) == expected_dim}
                    mode = "hybrid"
        elif vectors_by_id and extra_query_text is None:
            mode = "hybrid"

        cache.commit()
        return mode, model_id, vectors_by_id, query_vec, fts_scores
    except (sqlite3.Error, OSError) as exc:
        logger.debug("ticket dedupe derived cache fallback to pure lexical: %s", exc)
        return "lexical_fallback", "", {}, None, {}
    finally:
        if cache is not None:
            try:
                cache.close()
            except Exception:
                pass


def resolve_live_canonical(
    item_id: str,
    by_id: dict[str, TicketRecord],
) -> tuple[TicketRecord | None, TicketRecord | None]:
    """Follow ``canonical_item_id`` chain for an archived ticket (cycle-safe).

    Returns ``(resolved_record, archived_source_record)``.
    """
    start = by_id.get(item_id)
    if start is None:
        return None, None
    if start.archived_at_ms is None or not start.canonical_item_id:
        return start, None
    seen = {start.item_id}
    cur = start
    for _ in range(MAX_CANONICAL_HOPS):
        nxt_id = cur.canonical_item_id
        if not nxt_id or nxt_id in seen:
            break
        nxt = by_id.get(nxt_id)
        if nxt is None:
            break
        seen.add(nxt.item_id)
        cur = nxt
        if cur.archived_at_ms is None or not cur.canonical_item_id:
            return cur, start
    return cur, start


def _snippet_for(rec: TicketRecord) -> str:
    text = rec.description or rec.updates_text or rec.title
    cleaned = " ".join(text.split())
    return cleaned[:180]


def check_duplicates_in_conn(
    conn: sqlite3.Connection,
    *,
    title: str,
    description: str = "",
    labels: list[str] | tuple[str, ...] = (),
    project_id: str = "",
    exclude_item_id: str | None = None,
    include_cross_project: bool = False,
    limit: int = 5,
) -> ActionItemCheckDuplicatesResult:
    """Run hybrid semantic + FTS5 + exact-anchor duplicate check over tickets in ``conn``."""
    clean_title = (title or "").strip()
    clean_desc = (description or "").strip()
    if not clean_title:
        return ActionItemCheckDuplicatesResult()

    scope_project = None if include_cross_project else project_id
    all_records = load_ticket_records(conn, project_id=scope_project, include_archived=True)
    # Exclude ideas and stories/epics from ticket dedupe noise unless matching tickets.
    candidates = [
        r for r in all_records
        if not r.idea and r.kind == "ticket" and r.item_id != exclude_item_id
    ]
    if not candidates:
        return ActionItemCheckDuplicatesResult()

    by_id = {r.item_id: r for r in all_records}
    query_text = _build_ticket_text(clean_title, clean_desc, labels, project_id)
    q_title_tokens = normalize_tokens(clean_title)
    q_all_tokens = normalize_tokens(query_text)
    q_strong, q_paths = extract_exact_anchors(query_text)

    mode, model_id, vectors_by_id, query_vec, fts_scores = sync_derived_index(
        conn, candidates, extra_query_text=query_text
    )

    best_by_target: dict[str, ActionItemDuplicateMatch] = {}
    for cand in candidates:
        lex = _lexical_similarity(
            clean_title,
            q_title_tokens,
            q_all_tokens,
            cand,
            fts_boost=fts_scores.get(cand.item_id, 0.0),
        )
        dense: float | None = None
        if mode == "hybrid" and query_vec is not None and cand.item_id in vectors_by_id:
            dense = _cosine_similarity(query_vec, vectors_by_id[cand.item_id])
        anchor_bonus, shared_anchors = _anchor_overlap(
            q_strong, q_paths, cand.strong_anchors, cand.path_anchors
        )
        score = _combine_scores(dense, lex, anchor_bonus)

        # Resolve archived candidates through their live canonical pointer.
        target = cand
        via_archived: TicketRecord | None = None
        if cand.archived_at_ms is not None and cand.canonical_item_id:
            resolved, archived_src = resolve_live_canonical(cand.item_id, by_id)
            if resolved is not None and resolved.item_id != exclude_item_id:
                target = resolved
                if archived_src is not None and archived_src.item_id != resolved.item_id:
                    via_archived = archived_src

        classification: str | None = None
        if target.status_kind == "done":
            if score >= DONE_REGRESSION_THRESHOLD:
                classification = "possible_regression"
        elif target.status_kind == "dropped":
            if score >= STRONG_DUPLICATE_THRESHOLD:
                classification = "possible_duplicate"
        else:
            if score >= STRONG_DUPLICATE_THRESHOLD or (
                score >= STRONG_ANCHOR_THRESHOLD and bool(shared_anchors)
            ):
                classification = "strong_duplicate"
            elif score >= MEDIUM_DUPLICATE_THRESHOLD:
                classification = "possible_duplicate"

        if classification is None:
            continue

        match = ActionItemDuplicateMatch(
            item_id=target.item_id,
            ref=target.ref,
            title=target.title,
            status=target.status,
            status_kind=target.status_kind,
            project_id=target.project_id,
            score=round(score, 4),
            dense_score=round(dense, 4) if dense is not None else 0.0,
            lexical_score=round(lex, 4),
            anchor_bonus=round(anchor_bonus, 4),
            classification=classification,  # type: ignore[arg-type]
            shared_anchors=shared_anchors,
            snippet=_snippet_for(target),
            archived=target.archived_at_ms is not None,
            via_archived_id=via_archived.item_id if via_archived is not None else None,
            via_archived_ref=via_archived.ref if via_archived is not None else None,
        )
        prev = best_by_target.get(target.item_id)
        if prev is None or match.score > prev.score:
            best_by_target[target.item_id] = match

    ranked = sorted(
        best_by_target.values(),
        key=lambda m: (
            0 if m.classification == "strong_duplicate" else (1 if m.classification == "possible_regression" else 2),
            -m.score,
            m.ref or m.item_id,
        ),
    )[: max(1, min(limit, 20))]

    has_strong = any(m.classification == "strong_duplicate" for m in ranked)
    verdict = "block" if has_strong else ("warn" if ranked else "clear")
    return ActionItemCheckDuplicatesResult(
        mode=mode,  # type: ignore[arg-type]
        model_id=model_id,
        verdict=verdict,  # type: ignore[arg-type]
        blocked=has_strong,
        strong_threshold=STRONG_DUPLICATE_THRESHOLD,
        medium_threshold=MEDIUM_DUPLICATE_THRESHOLD,
        matches=ranked,
    )


async def action_item_check_duplicates_impl(
    body: ActionItemCheckDuplicatesArgs,
    app_handle: "AppHandle",
) -> ActionItemCheckDuplicatesResult:
    from lens.domains.projects.action_items import _read_connection, _snapshot
    from lens.stores.blocking import run_blocking

    def _run() -> ActionItemCheckDuplicatesResult:
        with _read_connection() as conn, _snapshot(conn):
            return check_duplicates_in_conn(
                conn,
                title=body.title,
                description=body.description,
                labels=body.labels,
                project_id=body.project_id,
                exclude_item_id=body.exclude_item_id,
                include_cross_project=body.include_cross_project,
                limit=body.limit,
            )

    return await run_blocking(_run)


# ---------------------------------------------------------------------------
# Non-destructive archive & restore (D-112a)
# ---------------------------------------------------------------------------

def _append_audit_update_in_tx(
    conn: sqlite3.Connection,
    item_id: str,
    body: str,
    author: str,
    *,
    source: str = "auto",
) -> None:
    clean = " ".join((body or "").split())[:500]
    if not clean:
        return
    now = time.time()
    conn.execute(
        """
        INSERT INTO action_item_updates
            (id, item_id, kind, body, findings_json, author, source, auto, created_at, bus_message_id)
        VALUES (?, ?, 'note', ?, NULL, ?, ?, 1, ?, NULL)
        """,
        (uuid.uuid4().hex, item_id, clean, author or "system", source, now),
    )


def _resolve_canonical_id_in_tx(conn: sqlite3.Connection, canonical_id: str) -> tuple[str, str | None]:
    """Follow canonical pointers if the target itself is archived; return (live_id, live_ref)."""
    seen: set[str] = set()
    cur = canonical_id
    for _ in range(MAX_CANONICAL_HOPS):
        if cur in seen:
            break
        seen.add(cur)
        row = conn.execute(
            "SELECT id, ref_number, archived_at, canonical_item_id FROM action_items WHERE id = ?",
            (cur,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"canonical action item not found: {cur}")
        if row[2] is None or not row[3]:
            return str(row[0]), (f"T-{int(row[1])}" if row[1] is not None else None)
        cur = str(row[3])
    row = conn.execute("SELECT id, ref_number FROM action_items WHERE id = ?", (cur,)).fetchone()
    if row is None:
        raise RuntimeError(f"canonical action item not found: {canonical_id}")
    return str(row[0]), (f"T-{int(row[1])}" if row[1] is not None else None)


def archive_item_in_tx(
    conn: sqlite3.Connection,
    *,
    item_id: str,
    reason: str,
    actor: str = "",
    canonical_item_id: str | None = None,
    link_kind: str = "duplicates",
    expected_project_id: str | None = None,
) -> ActionItem:
    """Archive an action item non-destructively inside the caller's open write transaction."""
    from lens.domains.projects.action_item_associations import add_item_link_in_tx
    from lens.domains.projects.action_items import (
        ActionItemProjectMismatchError,
        _action_item_model,
        _normalize_action_item_dict,
        _patch_stored_item,
        _stored_payload,
        served_item,
        task_ref,
    )

    clean_id = str(item_id or "").strip()
    if not clean_id:
        raise RuntimeError("action item id cannot be empty")
    clean_reason = single_line_text(reason, "archive reason", max_len=MAX_ARCHIVE_REASON_CHARS, required=True)
    clean_actor = str(actor or "").strip()[:120]
    if has_control_character(clean_actor):
        raise RuntimeError("invalid actor")
    if link_kind not in ("duplicates", "supersedes"):
        raise RuntimeError(f"invalid archive link_kind: {link_kind!r}")

    row = conn.execute(
        "SELECT item_json, ref_number, COALESCE(project_id, ''), archived_at FROM action_items WHERE id = ?",
        (clean_id,),
    ).fetchone()
    if row is None:
        raise RuntimeError(f"action item not found: {clean_id}")
    if expected_project_id is not None and str(row[2] or "") != expected_project_id:
        raise ActionItemProjectMismatchError(clean_id)

    payload = _stored_payload(row)
    item_ref = task_ref(row[1]) or clean_id
    resolved_canonical_id: str | None = None
    resolved_canonical_ref: str | None = None
    if canonical_item_id is not None and str(canonical_item_id).strip():
        raw_canon = str(canonical_item_id).strip()
        if raw_canon == clean_id:
            raise RuntimeError("a ticket cannot be archived into itself")
        resolved_canonical_id, resolved_canonical_ref = _resolve_canonical_id_in_tx(conn, raw_canon)
        if resolved_canonical_id == clean_id:
            raise RuntimeError("canonical chain would point back to this ticket")

    now_ms = int(time.time() * 1000)
    prev_norm = _normalize_action_item_dict(payload)
    written_at = max(now_ms, prev_norm["updatedAt"] + 1)

    archive_fields: dict[str, Any] = {
        "archivedAt": now_ms,
        "archivedBy": clean_actor,
        "archiveReason": clean_reason,
        "canonicalItemId": resolved_canonical_id,
        "updatedAt": written_at,
    }
    _patch_stored_item(conn, clean_id, payload, archive_fields)

    if resolved_canonical_id is not None:
        # For `duplicates`: archived duplicates canonical.
        # For `supersedes`: canonical supersedes archived (so stored canonical direction is canon -> archived).
        if link_kind == "supersedes":
            add_item_link_in_tx(
                conn,
                resolved_canonical_id,
                clean_id,
                "supersedes",
                clean_actor,
                allow_existing=True,
            )
            _append_audit_update_in_tx(
                conn,
                clean_id,
                f"Archived as superseded by {resolved_canonical_ref or resolved_canonical_id}: {clean_reason}",
                clean_actor or "system",
            )
            _append_audit_update_in_tx(
                conn,
                resolved_canonical_id,
                f"Supersedes archived ticket {item_ref}: {clean_reason}",
                clean_actor or "system",
            )
        else:
            add_item_link_in_tx(
                conn,
                clean_id,
                resolved_canonical_id,
                "duplicates",
                clean_actor,
                allow_existing=True,
            )
            _append_audit_update_in_tx(
                conn,
                clean_id,
                f"Archived as duplicate of {resolved_canonical_ref or resolved_canonical_id}: {clean_reason}",
                clean_actor or "system",
            )
            _append_audit_update_in_tx(
                conn,
                resolved_canonical_id,
                f"Archived duplicate {item_ref} linked here: {clean_reason}",
                clean_actor or "system",
            )
    else:
        _append_audit_update_in_tx(
            conn,
            clean_id,
            f"Archived: {clean_reason}",
            clean_actor or "system",
        )

    columns = ColumnsCache(conn)
    updated_norm = _normalize_action_item_dict({**payload, **archive_fields})
    model = _action_item_model(updated_norm, row[1]).model_copy(
        update={"canonicalItemRef": resolved_canonical_ref}
    )
    served = served_item(columns, model)
    board_lane.stage(
        conn,
        "item",
        clean_id,
        {
            "id": clean_id,
            "archived": True,
            "canonicalItemId": resolved_canonical_id,
        },
    )
    return served


def restore_item_in_tx(
    conn: sqlite3.Connection,
    *,
    item_id: str,
    actor: str = "",
    note: str = "",
    expected_project_id: str | None = None,
) -> ActionItem:
    """Restore an archived action item back to the active board inside the caller's tx."""
    from lens.domains.projects.action_items import (
        ActionItemProjectMismatchError,
        _action_item_model,
        _normalize_action_item_dict,
        _patch_stored_item,
        _stored_payload,
        served_item,
    )

    clean_id = str(item_id or "").strip()
    if not clean_id:
        raise RuntimeError("action item id cannot be empty")
    clean_actor = str(actor or "").strip()[:120]
    if has_control_character(clean_actor):
        raise RuntimeError("invalid actor")
    clean_note = " ".join(str(note or "").split())[:400]

    row = conn.execute(
        "SELECT item_json, ref_number, COALESCE(project_id, ''), archived_at FROM action_items WHERE id = ?",
        (clean_id,),
    ).fetchone()
    if row is None:
        raise RuntimeError(f"action item not found: {clean_id}")
    if expected_project_id is not None and str(row[2] or "") != expected_project_id:
        raise ActionItemProjectMismatchError(clean_id)

    payload = _stored_payload(row)
    now_ms = int(time.time() * 1000)
    prev_norm = _normalize_action_item_dict(payload)
    written_at = max(now_ms, prev_norm["updatedAt"] + 1)

    restore_fields: dict[str, Any] = {
        "archivedAt": None,
        "archivedBy": "",
        "archiveReason": "",
        "canonicalItemId": None,
        "updatedAt": written_at,
    }
    _patch_stored_item(conn, clean_id, payload, restore_fields)
    audit = f"Restored from archive: {clean_note}" if clean_note else "Restored from archive"
    _append_audit_update_in_tx(conn, clean_id, audit, clean_actor or "system")

    columns = ColumnsCache(conn)
    updated_norm = _normalize_action_item_dict({**payload, **restore_fields})
    served = served_item(columns, _action_item_model(updated_norm, row[1]))
    board_lane.stage(conn, "item", clean_id, {"id": clean_id, "restored": True})
    return served


async def action_item_archive_impl(
    body: ActionItemArchiveArgs,
    app_handle: "AppHandle",
) -> ActionItem:
    from lens.domains.projects.action_items import _write_transaction

    with _write_transaction() as conn:
        return archive_item_in_tx(
            conn,
            item_id=body.id,
            reason=body.reason,
            actor=body.actor,
            canonical_item_id=body.canonical_item_id,
            link_kind=body.link_kind,
            expected_project_id=body.expected_project_id,
        )


async def action_item_restore_impl(
    body: ActionItemRestoreArgs,
    app_handle: "AppHandle",
) -> ActionItem:
    from lens.domains.projects.action_items import _write_transaction

    with _write_transaction() as conn:
        return restore_item_in_tx(
            conn,
            item_id=body.id,
            actor=body.actor,
            note=body.note,
            expected_project_id=body.expected_project_id,
        )


async def action_items_archived_list_impl(
    body: ActionItemsArchivedListArgs,
    app_handle: "AppHandle",
) -> ActionItemsListResult:
    from lens.domains.projects.action_item_associations import attach_item_association_summaries
    from lens.domains.projects.action_item_updates import batch_update_summaries
    from lens.domains.projects.action_items import (
        _action_item_from_row,
        _read_connection,
        _snapshot,
        served_item,
        task_ref,
    )
    from lens.stores.blocking import run_blocking

    def _run() -> ActionItemsListResult:
        with _read_connection() as conn, _snapshot(conn):
            cols = {r[1] for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
            if "archived_at" not in cols:
                return ActionItemsListResult(items=[], headSeq=0)
            where = ["archived_at IS NOT NULL"]
            params: list[Any] = []
            if body.project_id is not None:
                where.append("COALESCE(project_id, '') = ?")
                params.append(body.project_id)
            rows = conn.execute(
                f"SELECT item_json, ref_number, archived_at, archived_by, archive_reason, canonical_item_id "
                f"FROM action_items WHERE {' AND '.join(where)} ORDER BY archived_at DESC, updated_at DESC",
                params,
            ).fetchall()
            ref_by_id = {
                str(r[0]): task_ref(r[1])
                for r in conn.execute("SELECT id, ref_number FROM action_items").fetchall()
            }
            columns = ColumnsCache(conn)
            summaries = batch_update_summaries(conn)
            q_lower = (body.query or "").strip().lower()
            items: list[ActionItem] = []
            for item_json, ref_num, arch_at, arch_by, arch_reason, canon_id in rows:
                served = served_item(columns, _action_item_from_row((item_json, ref_num)))
                arch_ms = (
                    _coerce_epoch_ms(arch_at, default=0) or served.archivedAt
                    if arch_at is not None
                    else served.archivedAt
                )
                canon_str = str(canon_id) if canon_id else served.canonicalItemId
                canon_ref = ref_by_id.get(canon_str) if canon_str else None
                latest, count = summaries.get(served.id, (None, 0))
                enriched = served.model_copy(
                    update={
                        "archivedAt": arch_ms,
                        "archivedBy": str(arch_by or served.archivedBy or ""),
                        "archiveReason": str(arch_reason or served.archiveReason or ""),
                        "canonicalItemId": canon_str,
                        "canonicalItemRef": canon_ref,
                        "latestUpdate": latest,
                        "updateCount": count,
                    }
                )
                if q_lower:
                    haystack = " ".join([
                        enriched.ref or "",
                        enriched.title,
                        enriched.description,
                        enriched.archiveReason,
                        enriched.canonicalItemRef or "",
                        " ".join(enriched.labels),
                    ]).lower()
                    if q_lower not in haystack:
                        continue
                items.append(enriched)
            items = attach_item_association_summaries(conn, columns, items)
            try:
                head_row = conn.execute(
                    "SELECT head_seq FROM lens_bus_lane_heads WHERE lane = ?",
                    (board_lane.LANE,),
                ).fetchone()
                head_seq = int(head_row[0]) if head_row else 0
            except Exception:
                head_seq = 0
        return ActionItemsListResult(items=items, headSeq=head_seq)

    return await run_blocking(_run)
