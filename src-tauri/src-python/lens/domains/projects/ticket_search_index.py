"""Core Lens local semantic search index for Action Board items.

Architecture & invariants:
- Owned strictly by Lens in its own derived SQLite file beside ``ui-cache.sqlite3``
  (``ticket-search-index.sqlite3``), separate from PACT / ``pact-memory-mcp`` and
  agent recordings.
- Local-only on-device embeddings using Lens's own ``LocalOnnxBgeSmallProvider``
  (``Qdrant/bge-small-en-v1.5-onnx-Q``, 384-dim quantized ONNX) with zero cloud
  calls and zero external MCP dependencies.
- Derived and fully rebuildable from scratch at any time via
  ``rebuild_ticket_search_index(...)`` without touching product tables.
- Updated incrementally through the Lens command layer (``board_lane`` commit
  hook + ``BoardScheduler`` background batching + bounded inline delta sync on
  read) so newly created/edited tickets are searchable immediately.
- Strictly bounded in memory: in-process vector cache caps at
  ``MAX_CACHED_VECTORS`` (8,192 x 384 float32 ≈ 12.6 MiB) per database and
  ``MAX_CACHED_DBS`` (4) databases via LRU eviction.
- Designed with an ``entity_kind`` column (currently ``'ticket'``) so decisions,
  docs, and other Lens entities can share the same index cleanly later.
"""
from __future__ import annotations

import array
import hashlib
import json
import logging
import math
import os
import re
import sqlite3
import stat
import struct
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from lens.domains.logs.embeddings import (
    BGE_SMALL_MODEL_NAME,
    LocalOnnxBgeSmallProvider,
)
from lens.domains.projects.action_column_rules import ColumnsCache
from lens.stores.board_schema import coerce_epoch_seconds

logger = logging.getLogger(__name__)

INDEX_FILENAME = "ticket-search-index.sqlite3"
INDEX_SCHEMA_VERSION = "1"
MAX_CACHED_VECTORS = 8192
MAX_CACHED_DBS = 4
MAX_INLINE_EMBED_ON_SEARCH = 24
DEFAULT_BG_EMBED_BATCH = 32
DEFAULT_SEARCH_LIMIT = 50
MAX_SEARCH_LIMIT = 200
DEFAULT_CACHE_IDLE_TTL_S = 180.0
_UNAVAILABLE_COOLDOWN_S = 30.0

_EXACT_REF_RE = re.compile(r"^T-([1-9][0-9]*)$", re.IGNORECASE)
_TICKET_REF_RE = re.compile(r"\b(?:T|D|TH)-[1-9][0-9]*\b", re.IGNORECASE)
_BRACKET_ERR_RE = re.compile(r"\[[a-z][a-z0-9_.-]*:[a-z0-9_.-]+\]", re.IGNORECASE)
_ERR_CODE_RE = re.compile(r"\b(?:ERR_[A-Z0-9_]{2,}|E[0-9]{4})\b")
_PATH_RE = re.compile(
    r"(?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}"
    r"|\b[A-Za-z0-9_.-]+\.(?:py|rs|ts|tsx|js|jsx|mjs|cjs|css|sql|toml|yaml|yml|json|md)\b"
)
_SNAKE_IDENT_RE = re.compile(r"\b[a-z][a-z0-9]*_[a-z0-9_]{5,}\b")
_TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9_-]*")
_HAS_SUMPROD = hasattr(math, "sumprod")
try:
    import numpy as _np  # type: ignore[import-not-found]
except Exception:
    _np = None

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

# Optional deterministic embedder hook for offline unit tests:
#   (texts: list[str]) -> tuple[str, list[list[float]]] | None
_TEST_EMBEDDER: Callable[[list[str]], tuple[str, list[list[float]]] | None] | None = None
_EMBED_LOCK = threading.Lock()
_EMBED_PROVIDER: LocalOnnxBgeSmallProvider | None = None
_EMBED_UNAVAILABLE_UNTIL: float = 0.0

_STATE_LOCK = threading.RLock()
# Per-DB dirty notifications staged by board_lane commits:
#   db_key -> (dirty_upsert_ids, dirty_delete_ids)
_DIRTY_BY_DB: dict[str, tuple[set[str], set[str]]] = {}


@dataclass
class _IndexedEntry:
    item_id: str
    entity_kind: str
    project_id: str
    ref: str | None
    ref_number: int | None
    title: str
    description: str
    updates_text: str
    labels_text: str
    status: str
    status_kind: str
    priority: str
    archived: bool
    idea: bool
    updated_at_ms: int
    content_hash: str
    model_id: str
    vector: array.array | None
    title_tokens: frozenset[str]
    all_tokens: frozenset[str]
    strong_anchors: frozenset[str]
    path_anchors: frozenset[str]


@dataclass
class _DbIndexCache:
    index_path: str
    source_fingerprint: tuple[int, float, int, float] | None
    index_mtime_ns: int
    index_size: int
    model_id: str
    dim: int
    entries: dict[str, _IndexedEntry]
    matrix_ids: tuple[str, ...] = ()
    matrix_np: Any = None
    last_accessed_monotonic: float = 0.0


# Bounded LRU cache across database paths (at most MAX_CACHED_DBS databases).
_CACHE_BY_DB: OrderedDict[str, _DbIndexCache] = OrderedDict()


def evict_idle_ticket_search_caches(
    *,
    max_idle_s: float | None = None,
    now_monotonic: float | None = None,
) -> int:
    """Evict idle in-memory ticket-search caches (~35-67 MB PSS) when no search has run recently."""
    if max_idle_s is None:
        raw = os.getenv("LENS_TICKET_SEARCH_CACHE_IDLE_TTL_S", "").strip()
        try:
            ttl = max(0.0, float(raw)) if raw else DEFAULT_CACHE_IDLE_TTL_S
        except ValueError:
            ttl = DEFAULT_CACHE_IDLE_TTL_S
    else:
        ttl = max(0.0, float(max_idle_s))
    now = time.monotonic() if now_monotonic is None else float(now_monotonic)
    evicted = 0
    with _STATE_LOCK:
        stale_keys = [
            key
            for key, cache in _CACHE_BY_DB.items()
            if (now - cache.last_accessed_monotonic) >= ttl
        ]
        for key in stale_keys:
            _CACHE_BY_DB.pop(key, None)
            evicted += 1
        remaining = len(_CACHE_BY_DB)
    if evicted > 0:
        try:
            from lens.trace_context import emit_lens_nexus_event

            emit_lens_nexus_event(
                event="lens.memory.ticket_search_cache_evicted",
                summary=f"Evicted {evicted} idle ticket-search cache(s) (ttl={ttl:.0f}s, remaining={remaining})",
                level="info",
                component="lens.memory",
                outcome="ok",
                data={
                    "evicted_count": evicted,
                    "remaining_caches": remaining,
                    "ttl_s": round(ttl, 2),
                },
            )
        except Exception:
            pass
    return evicted


@dataclass(frozen=True)
class TicketSearchHit:
    item_id: str
    ref: str | None
    title: str
    status: str
    priority: str
    project_id: str
    score: float
    dense_score: float
    lexical_score: float
    match_kind: str  # "exact_ref" | "hybrid" | "semantic" | "lexical"
    passage: str
    highlight: str | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "itemId": self.item_id,
            "ref": self.ref,
            "title": self.title,
            "status": self.status,
            "priority": self.priority,
            "projectId": self.project_id,
            "score": round(self.score, 4),
            "denseScore": round(self.dense_score, 4),
            "lexicalScore": round(self.lexical_score, 4),
            "matchKind": self.match_kind,
            "passage": self.passage,
        }
        if self.highlight:
            out["highlight"] = self.highlight
        return out


@dataclass(frozen=True)
class TicketSearchResponse:
    matches: list[TicketSearchHit]
    mode: str  # "exact_ref" | "hybrid" | "lexical_fallback"
    model_id: str
    total: int
    elapsed_ms: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "matches": [m.to_dict() for m in self.matches],
            "mode": self.mode,
            "modelId": self.model_id,
            "total": self.total,
            "elapsedMs": round(self.elapsed_ms, 2),
        }


def set_embedder_for_testing(
    fn: Callable[[list[str]], tuple[str, list[list[float]]] | None] | None,
) -> None:
    """Install or clear a deterministic embedder callback for offline tests."""
    global _TEST_EMBEDDER, _EMBED_UNAVAILABLE_UNTIL
    with _EMBED_LOCK:
        _TEST_EMBEDDER = fn
        _EMBED_UNAVAILABLE_UNTIL = 0.0


def reset_index_state() -> None:
    """Clear in-process caches, dirty sets, and provider cooldown (used by tests)."""
    global _EMBED_UNAVAILABLE_UNTIL
    with _EMBED_LOCK:
        _EMBED_UNAVAILABLE_UNTIL = 0.0
    with _STATE_LOCK:
        _DIRTY_BY_DB.clear()
        _CACHE_BY_DB.clear()


def _vector_disabled_by_env() -> bool:
    for var in ("LENS_TICKET_SEARCH_DISABLE_VECTOR", "LENS_DEDUPE_DISABLE_VECTOR"):
        if os.environ.get(var, "").strip().lower() in ("1", "true", "yes"):
            return True
    return False


def _normalize_vector(raw: list[float] | tuple[float, ...] | array.array) -> array.array | None:
    if not raw:
        return None
    norm_sq = 0.0
    for x in raw:
        fx = float(x)
        if not math.isfinite(fx):
            return None
        norm_sq += fx * fx
    if norm_sq <= 1e-18:
        return None
    inv = 1.0 / math.sqrt(norm_sq)
    return array.array("f", (float(x) * inv for x in raw))


def _pack_vector(vec: array.array | list[float] | tuple[float, ...]) -> bytes:
    if isinstance(vec, array.array) and vec.typecode == "f":
        return vec.tobytes()
    return struct.pack(f"<{len(vec)}f", *(float(x) for x in vec))


def _unpack_vector(blob: bytes | memoryview | None, dim: int) -> array.array | None:
    if not blob or dim <= 0:
        return None
    raw = bytes(blob)
    if len(raw) != dim * 4:
        return None
    arr = array.array("f")
    arr.frombytes(raw)
    return arr


def _dot_normalized(a: array.array, b: array.array) -> float:
    if len(a) != len(b) or not a:
        return 0.0
    if _HAS_SUMPROD:
        val = math.sumprod(a, b)
    else:
        val = sum(x * y for x, y in zip(a, b))
    if val < 0.0:
        return 0.0
    if val > 1.0:
        return 1.0
    return float(val)


def embed_texts(
    texts: list[str],
    *,
    is_query: bool = False,
) -> tuple[str, list[list[float]]] | None:
    """Embed texts locally via Lens's on-device ONNX BGE-small provider or test hook.

    Never calls ``pact-memory-mcp`` and never makes network requests.
    Returns ``(model_id, vectors)`` or ``None`` when unavailable so callers
    degrade transparently to lexical/FTS5 search.
    """
    if not texts:
        return ("", [])
    if _TEST_EMBEDDER is not None:
        return _TEST_EMBEDDER(texts)
    if _vector_disabled_by_env():
        return None

    global _EMBED_PROVIDER, _EMBED_UNAVAILABLE_UNTIL
    now = time.monotonic()
    with _EMBED_LOCK:
        if now < _EMBED_UNAVAILABLE_UNTIL:
            return None
        provider = _EMBED_PROVIDER
        if provider is None:
            provider = LocalOnnxBgeSmallProvider()
            _EMBED_PROVIDER = provider

    reason = provider.available_reason()
    if reason is not None:
        logger.debug("lens ticket semantic search unavailable: %s", reason)
        with _EMBED_LOCK:
            _EMBED_UNAVAILABLE_UNTIL = time.monotonic() + _UNAVAILABLE_COOLDOWN_S
        return None

    payload = list(texts)
    _ = is_query
    try:
        vectors = provider.embed(payload)
    except Exception as exc:  # noqa: BLE001
        logger.debug("lens ticket semantic search embedding fallback: %s", exc)
        with _EMBED_LOCK:
            _EMBED_UNAVAILABLE_UNTIL = time.monotonic() + _UNAVAILABLE_COOLDOWN_S
        return None

    if not isinstance(vectors, list) or len(vectors) != len(texts):
        with _EMBED_LOCK:
            _EMBED_UNAVAILABLE_UNTIL = time.monotonic() + _UNAVAILABLE_COOLDOWN_S
        return None
    return provider.model or BGE_SMALL_MODEL_NAME, [[float(x) for x in v] for v in vectors]


# ---------------------------------------------------------------------------
# Text normalization, anchors & passage extraction
# ---------------------------------------------------------------------------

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


def extract_anchors(text: str) -> tuple[frozenset[str], frozenset[str]]:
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


def build_item_search_text(
    title: str,
    description: str,
    labels: list[str] | tuple[str, ...] = (),
    updates_text: str = "",
) -> str:
    parts: list[str] = []
    clean_title = (title or "").strip()
    if clean_title:
        parts.append(clean_title)
    clean_desc = (description or "").strip()
    if clean_desc:
        parts.append(clean_desc[:4000])
    clean_labels = " ".join(str(v).strip() for v in labels if str(v).strip())
    if clean_labels:
        parts.append(clean_labels)
    clean_updates = (updates_text or "").strip()
    if clean_updates:
        parts.append(clean_updates[:1600])
    return "\n".join(parts)


def _content_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:24]


def _coerce_epoch_ms(value: Any, default: int = 0) -> int:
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


def _extract_passage(
    entry: _IndexedEntry,
    query: str,
    query_tokens: frozenset[str],
) -> tuple[str, str | None]:
    """Select a concise passage (~180 chars) and optional highlight phrase for UI/CLI."""
    q_clean = " ".join((query or "").strip().split())
    q_low = q_clean.lower()

    candidates: list[str] = []
    if entry.description:
        candidates.append(" ".join(entry.description.split()))
    if entry.updates_text:
        candidates.append(" ".join(entry.updates_text.split()))
    if entry.title:
        candidates.append(" ".join(entry.title.split()))
    if not candidates:
        return "", None

    # 1. Exact phrase match in description, updates, or title.
    if q_low:
        for source in candidates:
            idx = source.lower().find(q_low)
            if idx >= 0:
                start = max(0, idx - 50)
                end = min(len(source), idx + len(q_low) + 110)
                snippet = source[start:end].strip()
                if start > 0:
                    snippet = "…" + snippet
                if end < len(source):
                    snippet = snippet + "…"
                return snippet, source[idx : idx + len(q_low)]

    # 2. Best query-token window across description / updates / title.
    ordered_tokens = sorted(query_tokens, key=len, reverse=True)
    best_source = candidates[0]
    best_idx = -1
    best_tok: str | None = None
    best_hits = 0
    for source in candidates:
        low = source.lower()
        hits = sum(1 for t in ordered_tokens if t in low)
        if hits > best_hits:
            best_hits = hits
            best_source = source
            for t in ordered_tokens:
                pos = low.find(t)
                if pos >= 0:
                    best_idx = pos
                    best_tok = source[pos : pos + len(t)]
                    break

    if best_idx >= 0:
        start = max(0, best_idx - 50)
        end = min(len(best_source), best_idx + 130)
        snippet = best_source[start:end].strip()
        if start > 0:
            snippet = "…" + snippet
        if end < len(best_source):
            snippet = snippet + "…"
        return snippet, best_tok

    # 3. Pure semantic match with zero literal overlap: lead of description or title.
    lead = candidates[0]
    if len(lead) > 180:
        lead = lead[:177].rstrip() + "…"
    return lead, None


# ---------------------------------------------------------------------------
# Derived SQLite storage (0600, O_NOFOLLOW, WAL, self-healing)
# ---------------------------------------------------------------------------

def _source_db_path(conn: sqlite3.Connection) -> Path | None:
    try:
        for _seq, name, filename in conn.execute("PRAGMA database_list").fetchall():
            if name == "main" and filename:
                return Path(filename).resolve()
    except Exception:
        pass
    return None


def index_path_for_connection(conn: sqlite3.Connection) -> Path | None:
    src = _source_db_path(conn)
    if src is None:
        return None
    return src.parent / INDEX_FILENAME


def _db_key_for_connection(conn: sqlite3.Connection) -> str:
    src = _source_db_path(conn)
    return str(src) if src is not None else f"memory:{id(conn)}"


def _ensure_private_file_no_symlink(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    need_chmod = False
    try:
        st = os.lstat(path)
        if stat.S_ISLNK(st.st_mode):
            raise OSError(f"refusing symlink ticket search index: {path}")
        if not stat.S_ISREG(st.st_mode):
            raise OSError(f"refusing non-regular ticket search index: {path}")
        need_chmod = stat.S_IMODE(st.st_mode) != 0o600
    except FileNotFoundError:
        flags = os.O_CREAT | os.O_EXCL | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(str(path), flags, 0o600)
        except FileExistsError:
            st2 = os.lstat(path)
            if stat.S_ISLNK(st2.st_mode) or not stat.S_ISREG(st2.st_mode):
                raise OSError(f"refusing unsafe ticket search index: {path}")
            need_chmod = stat.S_IMODE(st2.st_mode) != 0o600
        else:
            os.close(fd)
            need_chmod = True
    if need_chmod:
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def _unlink_index_files(path: Path) -> None:
    for suffix in ("", "-wal", "-shm"):
        candidate = Path(f"{path}{suffix}")
        try:
            st = os.lstat(candidate)
            if stat.S_ISREG(st.st_mode):
                candidate.unlink()
        except FileNotFoundError:
            pass
        except OSError:
            pass


def _ensure_index_schema(idx_conn: sqlite3.Connection) -> None:
    # Fast read-only check first so warm reads NEVER mutate the SQLite file's mtime.
    try:
        row = idx_conn.execute(
            "SELECT value FROM search_meta WHERE key = 'schema_version'"
        ).fetchone()
        if row is not None and str(row[0]) == INDEX_SCHEMA_VERSION:
            return
    except sqlite3.OperationalError:
        pass
    idx_conn.execute("PRAGMA journal_mode = WAL")
    idx_conn.execute("PRAGMA synchronous = NORMAL")
    idx_conn.execute(
        """
        CREATE TABLE IF NOT EXISTS search_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
        """
    )
    idx_conn.execute(
        """
        CREATE TABLE IF NOT EXISTS search_items (
            item_id TEXT PRIMARY KEY,
            entity_kind TEXT NOT NULL DEFAULT 'ticket',
            project_id TEXT NOT NULL DEFAULT '',
            ref TEXT,
            ref_number INTEGER,
            title TEXT NOT NULL,
            description TEXT NOT NULL,
            updates_text TEXT NOT NULL DEFAULT '',
            labels_text TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT '',
            status_kind TEXT NOT NULL DEFAULT '',
            priority TEXT NOT NULL DEFAULT 'medium',
            archived INTEGER NOT NULL DEFAULT 0,
            idea INTEGER NOT NULL DEFAULT 0,
            updated_at_ms INTEGER NOT NULL DEFAULT 0,
            content_hash TEXT NOT NULL,
            model_id TEXT NOT NULL DEFAULT '',
            dim INTEGER NOT NULL DEFAULT 0,
            vector_blob BLOB,
            indexed_at REAL NOT NULL
        )
        """
    )
    idx_conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_search_items_project
        ON search_items(project_id, archived)
        """
    )
    idx_conn.execute(
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
            item_id UNINDEXED,
            ref,
            title,
            description,
            updates_text,
            labels_text,
            anchors,
            tokenize='porter unicode61'
        )
        """
    )
    idx_conn.execute(
        "INSERT OR REPLACE INTO search_meta (key, value) VALUES ('schema_version', ?)",
        (INDEX_SCHEMA_VERSION,),
    )
    idx_conn.commit()


def _open_index_conn(index_path: Path | None, *, recreate_if_corrupt: bool = True) -> sqlite3.Connection:
    from lens.plugin.data import open_memory_sqlite, open_relational_handle

    if index_path is None:
        conn = open_memory_sqlite(caller_plugin="lens.action-board", reason="ticket_search_index_memory")
        _ensure_index_schema(conn)
        return conn
    _ensure_private_file_no_symlink(index_path)
    handle = open_relational_handle(
        owner_plugin="lens.action-board",
        slug="ticket-search-index",
        tables=("search_meta", "ticket_vectors", "ticket_fts"),
        durability="rebuildable",
        storage_class="cache",
        retention="14d",
        path_override=Path(index_path),
    )
    try:
        conn = handle.open(mode="rw", timeout=5.0, isolation_level="", journal_mode=None)
        _ensure_index_schema(conn)
        return conn
    except sqlite3.DatabaseError:
        if not recreate_if_corrupt:
            raise
        logger.warning("corrupt ticket search index at %s; recreating cleanly", index_path)
        _unlink_index_files(index_path)
        _ensure_private_file_no_symlink(index_path)
        conn = handle.open(mode="rw", timeout=5.0, isolation_level="", journal_mode=None)
        _ensure_index_schema(conn)
        return conn


# ---------------------------------------------------------------------------
# Command-layer change notifications
# ---------------------------------------------------------------------------

def notify_items_changed(entries: list[tuple[Path, str, bool]]) -> None:
    """Record committed item mutations from the Lens command layer.

    Called by ``board_lane.committed()`` after COMMIT (never on rollback).
    Updates the per-DB dirty set and evicts deleted IDs from the in-memory
    cache immediately in O(1) without touching SQLite on the hot write path.
    """
    if not entries:
        return
    with _STATE_LOCK:
        for db_path, item_id, deleted in entries:
            if not item_id:
                continue
            key = str(db_path.resolve())
            upserts, deletes = _DIRTY_BY_DB.setdefault(key, (set(), set()))
            if deleted:
                upserts.discard(item_id)
                deletes.add(item_id)
                cached = _CACHE_BY_DB.get(key)
                if cached is not None:
                    cached.entries.pop(item_id, None)
            else:
                deletes.discard(item_id)
                upserts.add(item_id)


def _take_dirty(db_key: str) -> tuple[set[str], set[str]]:
    with _STATE_LOCK:
        pair = _DIRTY_BY_DB.pop(db_key, None)
        if pair is None:
            return set(), set()
        return set(pair[0]), set(pair[1])


def _requeue_dirty(db_key: str, upserts: set[str], deletes: set[str]) -> None:
    if not upserts and not deletes:
        return
    with _STATE_LOCK:
        cur_u, cur_d = _DIRTY_BY_DB.setdefault(db_key, (set(), set()))
        cur_u.update(upserts - cur_d)
        cur_d.update(deletes)


# ---------------------------------------------------------------------------
# Loading source board rows & incremental index maintenance
# ---------------------------------------------------------------------------

def _source_fingerprint(conn: sqlite3.Connection) -> tuple[int, float, int, float]:
    has_items = (
        conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_items'").fetchone()
        is not None
    )
    if not has_items:
        return (0, 0.0, 0, 0.0)
    icount, imax = conn.execute(
        "SELECT COUNT(*), COALESCE(MAX(updated_at), 0) FROM action_items"
    ).fetchone()
    ucount, umax = 0, 0.0
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_item_updates'").fetchone():
        ucount, umax = conn.execute(
            "SELECT COUNT(*), COALESCE(MAX(created_at), 0) FROM action_item_updates"
        ).fetchone()
    return (int(icount or 0), float(imax or 0.0), int(ucount or 0), float(umax or 0.0))


def _load_source_entries(
    conn: sqlite3.Connection,
    *,
    item_ids: set[str] | None = None,
) -> list[_IndexedEntry]:
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_items'").fetchone() is None:
        return []
    cols = {row[1] for row in conn.execute("PRAGMA table_info(action_items)").fetchall()}
    has_archived = "archived_at" in cols
    select_cols = (
        "id, item_json, ref_number, archived_at"
        if has_archived
        else "id, item_json, ref_number, NULL"
    )
    rows: list[tuple[Any, ...]] = []
    if item_ids is not None:
        id_list = sorted(item_ids)
        for start in range(0, len(id_list), 500):
            chunk = id_list[start : start + 500]
            placeholders = ",".join("?" for _ in chunk)
            rows.extend(
                conn.execute(
                    f"SELECT {select_cols} FROM action_items WHERE id IN ({placeholders})",
                    chunk,
                ).fetchall()
            )
    else:
        rows = conn.execute(
            f"SELECT {select_cols} FROM action_items ORDER BY updated_at DESC"
        ).fetchall()

    if not rows:
        return []

    target_ids = {str(r[0]) for r in rows}
    updates_by_item: dict[str, list[str]] = {}
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_item_updates'").fetchone():
        if item_ids is not None and len(target_ids) <= 200:
            id_list = sorted(target_ids)
            placeholders = ",".join("?" for _ in id_list)
            urows = conn.execute(
                f"SELECT item_id, body FROM action_item_updates WHERE item_id IN ({placeholders}) ORDER BY created_at DESC",
                id_list,
            ).fetchall()
        else:
            urows = conn.execute(
                "SELECT item_id, body FROM action_item_updates ORDER BY created_at DESC"
            ).fetchall()
        for iid_raw, body in urows:
            iid = str(iid_raw)
            if iid not in target_ids:
                continue
            bucket = updates_by_item.setdefault(iid, [])
            if len(bucket) < 8:
                text = str(body or "").strip()
                if text:
                    bucket.append(text[:240])

    columns = ColumnsCache(conn)
    entries: list[_IndexedEntry] = []
    for raw_id, raw_json, ref_num, arch_col in rows:
        iid = str(raw_id)
        try:
            payload = json.loads(str(raw_json or "{}"))
            if not isinstance(payload, dict):
                payload = {}
        except Exception:
            payload = {}
        metadata = payload.get("metadata")
        if isinstance(metadata, dict) and metadata.get("workShape") == "general":
            continue
        proj = str(payload.get("egregoreProjectId") or payload.get("project_id") or "")
        scope = columns.get(proj)
        served_status = scope.serve(payload.get("status"))
        status_kind = scope.kind_of(served_status)
        title = str(payload.get("title") or "").strip()
        desc = str(payload.get("description") or "").strip()
        labels = [str(v).strip() for v in (payload.get("labels") or []) if str(v).strip()]
        labels_text = " ".join(labels)
        updates_text = " ".join(updates_by_item.get(iid, ()))
        priority = str(payload.get("priority") or "medium").strip().lower() or "medium"
        idea = bool(payload.get("idea") is True) or ("idea" in [l.lower() for l in labels])
        archived = False
        if arch_col is not None:
            archived = True
        elif payload.get("archivedAt") is not None:
            archived = _coerce_epoch_ms(payload.get("archivedAt"), default=0) > 0
        ref = f"T-{int(ref_num)}" if ref_num is not None else None
        combined = build_item_search_text(title, desc, labels, updates_text)
        chash = _content_hash(combined)
        strong_a, path_a = extract_anchors(combined)
        entries.append(
            _IndexedEntry(
                item_id=iid,
                entity_kind="ticket",
                project_id=proj,
                ref=ref,
                ref_number=int(ref_num) if ref_num is not None else None,
                title=title,
                description=desc[:4000],
                updates_text=updates_text[:1600],
                labels_text=labels_text[:512],
                status=served_status,
                status_kind=status_kind,
                priority=priority,
                archived=archived,
                idea=idea,
                updated_at_ms=_coerce_epoch_ms(payload.get("updatedAt"), default=0),
                content_hash=chash,
                model_id="",
                vector=None,
                title_tokens=normalize_tokens(title),
                all_tokens=normalize_tokens(combined),
                strong_anchors=strong_a,
                path_anchors=path_a,
            )
        )
    return entries


def _upsert_index_row_and_fts(
    idx_conn: sqlite3.Connection,
    entry: _IndexedEntry,
    *,
    now: float,
) -> None:
    vec_blob = _pack_vector(entry.vector) if entry.vector is not None else None
    dim = len(entry.vector) if entry.vector is not None else 0
    idx_conn.execute(
        """
        INSERT INTO search_items (
            item_id, entity_kind, project_id, ref, ref_number, title, description,
            updates_text, labels_text, status, status_kind, priority, archived, idea,
            updated_at_ms, content_hash, model_id, dim, vector_blob, indexed_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(item_id) DO UPDATE SET
            entity_kind = excluded.entity_kind,
            project_id = excluded.project_id,
            ref = excluded.ref,
            ref_number = excluded.ref_number,
            title = excluded.title,
            description = excluded.description,
            updates_text = excluded.updates_text,
            labels_text = excluded.labels_text,
            status = excluded.status,
            status_kind = excluded.status_kind,
            priority = excluded.priority,
            archived = excluded.archived,
            idea = excluded.idea,
            updated_at_ms = excluded.updated_at_ms,
            content_hash = excluded.content_hash,
            model_id = excluded.model_id,
            dim = excluded.dim,
            vector_blob = excluded.vector_blob,
            indexed_at = excluded.indexed_at
        """,
        (
            entry.item_id,
            entry.entity_kind,
            entry.project_id,
            entry.ref,
            entry.ref_number,
            entry.title,
            entry.description,
            entry.updates_text,
            entry.labels_text,
            entry.status,
            entry.status_kind,
            entry.priority,
            1 if entry.archived else 0,
            1 if entry.idea else 0,
            entry.updated_at_ms,
            entry.content_hash,
            entry.model_id,
            dim,
            sqlite3.Binary(vec_blob) if vec_blob is not None else None,
            now,
        ),
    )
    idx_conn.execute("DELETE FROM search_fts WHERE item_id = ?", (entry.item_id,))
    anchors_str = " ".join(sorted(entry.strong_anchors | entry.path_anchors))
    idx_conn.execute(
        """
        INSERT INTO search_fts (item_id, ref, title, description, updates_text, labels_text, anchors)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (
            entry.item_id,
            entry.ref or "",
            entry.title,
            entry.description,
            entry.updates_text,
            entry.labels_text,
            anchors_str,
        ),
    )


def _delete_from_index(idx_conn: sqlite3.Connection, item_ids: set[str]) -> None:
    if not item_ids:
        return
    for iid in item_ids:
        idx_conn.execute("DELETE FROM search_items WHERE item_id = ?", (iid,))
        idx_conn.execute("DELETE FROM search_fts WHERE item_id = ?", (iid,))


def _load_entries_from_index_conn(idx_conn: sqlite3.Connection) -> tuple[dict[str, _IndexedEntry], str, int]:
    rows = idx_conn.execute(
        """
        SELECT item_id, entity_kind, project_id, ref, ref_number, title, description,
               updates_text, labels_text, status, status_kind, priority, archived, idea,
               updated_at_ms, content_hash, model_id, dim, vector_blob
        FROM search_items
        ORDER BY updated_at_ms DESC
        LIMIT ?
        """,
        (MAX_CACHED_VECTORS,),
    ).fetchall()
    entries: dict[str, _IndexedEntry] = {}
    model_id = ""
    dim = 0
    for row in rows:
        iid = str(row[0])
        title = str(row[5] or "")
        desc = str(row[6] or "")
        upd = str(row[7] or "")
        labels_text = str(row[8] or "")
        combined = build_item_search_text(title, desc, labels_text.split(), upd)
        strong_a, path_a = extract_anchors(combined)
        vec = _unpack_vector(row[18], int(row[17] or 0))
        if vec is not None and not model_id and row[16]:
            model_id = str(row[16])
            dim = len(vec)
        entries[iid] = _IndexedEntry(
            item_id=iid,
            entity_kind=str(row[1] or "ticket"),
            project_id=str(row[2] or ""),
            ref=str(row[3]) if row[3] else None,
            ref_number=int(row[4]) if row[4] is not None else None,
            title=title,
            description=desc,
            updates_text=upd,
            labels_text=labels_text,
            status=str(row[9] or ""),
            status_kind=str(row[10] or ""),
            priority=str(row[11] or "medium"),
            archived=bool(row[12]),
            idea=bool(row[13]),
            updated_at_ms=int(row[14] or 0),
            content_hash=str(row[15] or ""),
            model_id=str(row[16] or ""),
            vector=vec,
            title_tokens=normalize_tokens(title),
            all_tokens=normalize_tokens(combined),
            strong_anchors=strong_a,
            path_anchors=path_a,
        )
    return entries, model_id, dim


def _stat_path(path: Path | None) -> tuple[int, int]:
    if path is None:
        return (0, 0)
    try:
        st = path.stat()
        return (int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return (0, 0)


def _build_vector_matrix(
    entries: dict[str, _IndexedEntry],
    dim: int,
) -> tuple[tuple[str, ...], Any]:
    if _np is None or dim <= 0:
        return (), None
    ids: list[str] = []
    rows: list[Any] = []
    for iid, entry in entries.items():
        if entry.vector is not None and len(entry.vector) == dim:
            ids.append(iid)
            rows.append(entry.vector)
    if not ids:
        return (), None
    mat = _np.asarray(rows, dtype=_np.float32)
    return tuple(ids), mat


def _store_cache_bounded(db_key: str, cache: _DbIndexCache) -> None:
    # Enforce hard per-DB vector/entry memory cap.
    if len(cache.entries) > MAX_CACHED_VECTORS:
        ordered = sorted(
            cache.entries.values(),
            key=lambda e: e.updated_at_ms,
            reverse=True,
        )[:MAX_CACHED_VECTORS]
        cache.entries = {e.item_id: e for e in ordered}
    cache.matrix_ids, cache.matrix_np = _build_vector_matrix(cache.entries, cache.dim)
    if cache.last_accessed_monotonic <= 0.0:
        cache.last_accessed_monotonic = time.monotonic()
    with _STATE_LOCK:
        _CACHE_BY_DB[db_key] = cache
        _CACHE_BY_DB.move_to_end(db_key)
        while len(_CACHE_BY_DB) > MAX_CACHED_DBS:
            _CACHE_BY_DB.popitem(last=False)


def _get_or_sync_index(
    conn: sqlite3.Connection,
    *,
    max_inline_embed: int = MAX_INLINE_EMBED_ON_SEARCH,
    embed_all: bool = False,
    keep_in_memory: bool = True,
) -> tuple[dict[str, _IndexedEntry], sqlite3.Connection | None, str, int]:
    """Ensure the derived index reflects the latest board state, returning
    ``(entries_by_id, open_idx_conn_or_None, active_model_id, dim)``.

    Fast path (warm board, no mutations since last sync): 2 lightweight SQLite
    aggregate queries (< 0.5 ms) + in-memory cache hit with zero row loading.
    """
    db_key = _db_key_for_connection(conn)
    idx_path = index_path_for_connection(conn)
    fingerprint = _source_fingerprint(conn)
    dirty_upserts, dirty_deletes = _take_dirty(db_key)

    with _STATE_LOCK:
        cached = _CACHE_BY_DB.get(db_key)
        if cached is not None:
            if keep_in_memory:
                cached.last_accessed_monotonic = time.monotonic()
            _CACHE_BY_DB.move_to_end(db_key)

    mtime_ns, fsize = _stat_path(idx_path)
    cache_fresh = (
        not embed_all
        and cached is not None
        and idx_path is not None
        and not dirty_upserts
        and not dirty_deletes
        and cached.source_fingerprint == fingerprint
        and cached.index_mtime_ns == mtime_ns
        and cached.index_size == fsize
    )
    if cache_fresh and cached is not None:
        # Still check whether any cached entries lack vectors when embeddings are now available.
        has_unembedded = (
            max_inline_embed > 0
            and not _vector_disabled_by_env()
            and any(e.vector is None for e in cached.entries.values())
        )
        if not has_unembedded:
            try:
                idx_conn = _open_index_conn(idx_path)
            except (sqlite3.Error, OSError):
                idx_conn = None
            return cached.entries, idx_conn, cached.model_id, cached.dim

    # Open derived index (recreating automatically if corrupt).
    idx_conn: sqlite3.Connection | None = None
    try:
        idx_conn = _open_index_conn(idx_path)
    except (sqlite3.Error, OSError) as exc:
        logger.debug("ticket search index open failed; falling back to live read: %s", exc)
        live = {e.item_id: e for e in _load_source_entries(conn)}
        return live, None, "", 0

    try:
        # Load existing index rows if we don't have a valid in-memory mirror.
        if (
            cached is not None
            and idx_path is not None
            and cached.index_mtime_ns == mtime_ns
            and cached.index_size == fsize
        ):
            entries = dict(cached.entries)
            model_id = cached.model_id
            dim = cached.dim
        else:
            entries, model_id, dim = _load_entries_from_index_conn(idx_conn)

        # Determine which rows changed in ui-cache.sqlite3.
        deleted_any = False
        can_use_delta = (
            not embed_all
            and bool(entries)
            and bool(dirty_upserts or dirty_deletes)
            and cached is not None
            and cached.source_fingerprint is not None
            and idx_path is not None
            and cached.index_mtime_ns == mtime_ns
            and cached.index_size == fsize
            and len(entries) >= cached.source_fingerprint[0] - len(dirty_deletes)
        )
        if can_use_delta:
            if dirty_deletes:
                _delete_from_index(idx_conn, dirty_deletes)
                deleted_any = True
                for did in dirty_deletes:
                    entries.pop(did, None)
            refreshed = _load_source_entries(conn, item_ids=dirty_upserts) if dirty_upserts else []
            found_ids = {e.item_id for e in refreshed}
            missing_ids = dirty_upserts - found_ids
            if missing_ids:
                _delete_from_index(idx_conn, missing_ids)
                deleted_any = True
                for mid in missing_ids:
                    entries.pop(mid, None)
            source_map = {e.item_id: e for e in refreshed}
            changed_entries: list[_IndexedEntry] = []
            for iid, src in source_map.items():
                prev = entries.get(iid)
                if prev is not None and prev.content_hash == src.content_hash and prev.vector is not None:
                    src.vector = prev.vector
                    src.model_id = prev.model_id
                changed_entries.append(src)
                entries[iid] = src
        else:
            live_list = _load_source_entries(conn)
            live_ids = {e.item_id for e in live_list}
            removed_ids = set(entries.keys()) - live_ids
            if removed_ids:
                _delete_from_index(idx_conn, removed_ids)
                deleted_any = True
                for rid in removed_ids:
                    entries.pop(rid, None)
            changed_entries = []
            for src in live_list:
                prev = entries.get(src.item_id)
                if prev is not None and prev.content_hash == src.content_hash:
                    src.vector = prev.vector
                    src.model_id = prev.model_id
                    meta_changed = (
                        prev.status != src.status
                        or prev.status_kind != src.status_kind
                        or prev.priority != src.priority
                        or prev.archived != src.archived
                        or prev.idea != src.idea
                        or prev.project_id != src.project_id
                        or prev.ref != src.ref
                    )
                    if meta_changed:
                        changed_entries.append(src)
                else:
                    changed_entries.append(src)
                entries[src.item_id] = src

        # Select items needing embeddings (newest first so recent tickets always embed first).
        need_embed = [e for e in entries.values() if e.vector is None]
        if need_embed:
            need_embed.sort(key=lambda e: e.updated_at_ms, reverse=True)
            batch = need_embed if embed_all else need_embed[: max(0, max_inline_embed)]
            if batch:
                texts = [
                    build_item_search_text(e.title, e.description, e.labels_text.split(), e.updates_text)
                    for e in batch
                ]
                embedded = embed_texts(texts, is_query=False)
                if embedded is not None:
                    emb_model, vecs = embedded
                    model_id = emb_model
                    changed_set = {e.item_id for e in changed_entries}
                    for entry, raw_vec in zip(batch, vecs):
                        norm = _normalize_vector(raw_vec)
                        if norm is not None:
                            entry.vector = norm
                            entry.model_id = emb_model
                            dim = len(norm)
                            if entry.item_id not in changed_set:
                                changed_entries.append(entry)
                                changed_set.add(entry.item_id)

        if changed_entries or deleted_any:
            now = time.time()
            for entry in changed_entries:
                _upsert_index_row_and_fts(idx_conn, entry, now=now)
            idx_conn.execute(
                "INSERT OR REPLACE INTO search_meta (key, value) VALUES ('source_fingerprint', ?)",
                (json.dumps(list(fingerprint), separators=(",", ":")),),
            )
            idx_conn.commit()
        else:
            # Record source fingerprint once so idle background scheduler ticks can skip full hydration.
            try:
                fp_json = json.dumps(list(fingerprint), separators=(",", ":"))
                row = idx_conn.execute(
                    "SELECT value FROM search_meta WHERE key = 'source_fingerprint'"
                ).fetchone()
                if row is None or str(row[0] or "") != fp_json:
                    idx_conn.execute(
                        "INSERT OR REPLACE INTO search_meta (key, value) VALUES ('source_fingerprint', ?)",
                        (fp_json,),
                    )
                    idx_conn.commit()
            except sqlite3.Error:
                pass

        new_mtime, new_size = _stat_path(idx_path)
        if keep_in_memory or cached is not None:
            _store_cache_bounded(
                db_key,
                _DbIndexCache(
                    index_path=str(idx_path) if idx_path is not None else ":memory:",
                    source_fingerprint=fingerprint,
                    index_mtime_ns=new_mtime,
                    index_size=new_size,
                    model_id=model_id,
                    dim=dim,
                    entries=entries,
                    last_accessed_monotonic=(
                        time.monotonic()
                        if keep_in_memory
                        else (cached.last_accessed_monotonic if cached is not None else time.monotonic())
                    ),
                ),
            )
        return entries, idx_conn, model_id, dim
    except (sqlite3.Error, OSError) as exc:
        logger.debug("ticket search index sync fallback: %s", exc)
        try:
            idx_conn.close()
        except Exception:
            pass
        live = {e.item_id: e for e in _load_source_entries(conn)}
        return live, None, "", 0


# ---------------------------------------------------------------------------
# Public Search, Rebuild & Background Scheduler APIs
# ---------------------------------------------------------------------------

def _fts_scores(idx_conn: sqlite3.Connection | None, query: str) -> dict[str, float]:
    if idx_conn is None:
        return {}
    terms = sorted(normalize_tokens(query, drop_stops=True))[:12]
    if not terms:
        terms = sorted(normalize_tokens(query, drop_stops=False))[:8]
    if not terms:
        return {}
    fts_query = " OR ".join(f'"{t}"' for t in terms if t)
    try:
        rows = idx_conn.execute(
            "SELECT item_id, bm25(search_fts, 4.0, 4.0, 1.5, 1.2, 1.0, 2.0) AS rank "
            "FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT 120",
            (fts_query,),
        ).fetchall()
    except sqlite3.Error:
        return {}
    if not rows:
        return {}
    best = min(float(r[1]) for r in rows)
    worst = max(float(r[1]) for r in rows)
    span = max(1e-6, worst - best)
    out: dict[str, float] = {}
    for iid, rank in rows:
        norm = 1.0 - ((float(rank) - best) / span) if len(rows) > 1 else 1.0
        out[str(iid)] = max(0.0, min(1.0, norm))
    return out


def _lexical_query_score(
    query_low: str,
    q_tokens: frozenset[str],
    q_strong: frozenset[str],
    q_paths: frozenset[str],
    entry: _IndexedEntry,
) -> float:
    title_low = entry.title.lower()
    if query_low and query_low == title_low:
        return 1.0
    score = 0.0
    if query_low and len(query_low) >= 2:
        if query_low in title_low:
            score = max(score, 0.90)
        elif query_low in entry.description.lower():
            score = max(score, 0.72)
        elif query_low in entry.updates_text.lower():
            score = max(score, 0.65)
        elif query_low in entry.labels_text.lower():
            score = max(score, 0.60)
    if q_tokens:
        title_overlap = len(q_tokens & entry.title_tokens) / len(q_tokens)
        all_overlap = len(q_tokens & entry.all_tokens) / len(q_tokens)
        score = max(score, 0.60 * title_overlap + 0.30 * all_overlap)
    if q_strong and (q_strong & entry.strong_anchors):
        score = min(1.0, score + 0.25)
    if q_paths and (q_paths & entry.path_anchors):
        score = min(1.0, score + 0.15)
    return max(0.0, min(1.0, score))


def _calibrate_dense(raw_cos: float, model_id: str) -> float:
    if model_id == BGE_SMALL_MODEL_NAME or "bge-" in model_id.lower():
        # BGE-small cosine space has an isotropic noise floor around ~0.46-0.52;
        # rescale [0.50, 0.88] -> [0.0, 1.0] so true semantic matches stand out sharply.
        if raw_cos <= 0.50:
            return 0.0
        return max(0.0, min(1.0, (raw_cos - 0.50) / 0.38))
    return max(0.0, min(1.0, raw_cos))


def _is_eligible(
    entry: _IndexedEntry,
    *,
    project_id: str | None,
    include_closed: bool,
    include_ideas: bool,
    include_archived: bool,
) -> bool:
    if project_id is not None and entry.project_id != project_id:
        return False
    if not include_archived and entry.archived:
        return False
    if not include_ideas and entry.idea:
        return False
    if not include_closed and entry.status_kind in ("done", "dropped"):
        return False
    return True


def search_tickets_in_conn(
    conn: sqlite3.Connection,
    *,
    query: str,
    project_id: str | None = None,
    include_closed: bool = True,
    include_ideas: bool = False,
    include_archived: bool = False,
    limit: int = DEFAULT_SEARCH_LIMIT,
    max_inline_embed: int = MAX_INLINE_EMBED_ON_SEARCH,
) -> TicketSearchResponse:
    """Search board items by meaning with exact-ref fast path and lexical/FTS5 fallback."""
    t0 = time.perf_counter()
    clean_query = " ".join((query or "").strip().split())
    capped_limit = max(1, min(MAX_SEARCH_LIMIT, int(limit or DEFAULT_SEARCH_LIMIT)))
    if not clean_query:
        return TicketSearchResponse(
            matches=[],
            mode="lexical_fallback",
            model_id="",
            total=0,
            elapsed_ms=(time.perf_counter() - t0) * 1000.0,
        )

    # 1. Exact-ref / exact-id fast path (zero embedding cost, < 2 ms).
    ref_match = _EXACT_REF_RE.fullmatch(clean_query)
    if ref_match is not None:
        ref_num = int(ref_match.group(1))
        row = conn.execute(
            "SELECT id FROM action_items WHERE ref_number = ?",
            (ref_num,),
        ).fetchone()
        if row is not None:
            exact_id = str(row[0])
            loaded = _load_source_entries(conn, item_ids={exact_id})
            if loaded:
                entry = loaded[0]
                if _is_eligible(
                    entry,
                    project_id=project_id,
                    include_closed=include_closed,
                    include_ideas=include_ideas,
                    include_archived=include_archived,
                ):
                    passage, _ = _extract_passage(entry, clean_query, frozenset())
                    exact_hit = TicketSearchHit(
                        item_id=entry.item_id,
                        ref=entry.ref,
                        title=entry.title,
                        status=entry.status,
                        priority=entry.priority,
                        project_id=entry.project_id,
                        score=1.0,
                        dense_score=1.0,
                        lexical_score=1.0,
                        match_kind="exact_ref",
                        passage=passage or entry.title,
                        highlight=entry.ref,
                    )
                    return TicketSearchResponse(
                        matches=[exact_hit],
                        mode="exact_ref",
                        model_id="",
                        total=1,
                        elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                    )

    # 2. Ensure derived index is fresh (incremental delta sync).
    entries, idx_conn, model_id, dim = _get_or_sync_index(
        conn,
        max_inline_embed=max_inline_embed,
        embed_all=False,
    )
    try:
        # Exact UUID fast path against indexed entries.
        if clean_query in entries:
            entry = entries[clean_query]
            if _is_eligible(
                entry,
                project_id=project_id,
                include_closed=include_closed,
                include_ideas=include_ideas,
                include_archived=include_archived,
            ):
                passage, _ = _extract_passage(entry, clean_query, frozenset())
                exact_hit = TicketSearchHit(
                    item_id=entry.item_id,
                    ref=entry.ref,
                    title=entry.title,
                    status=entry.status,
                    priority=entry.priority,
                    project_id=entry.project_id,
                    score=1.0,
                    dense_score=1.0,
                    lexical_score=1.0,
                    match_kind="exact_ref",
                    passage=passage or entry.title,
                    highlight=entry.ref or entry.item_id,
                )
                return TicketSearchResponse(
                    matches=[exact_hit],
                    mode="exact_ref",
                    model_id=model_id,
                    total=1,
                    elapsed_ms=(time.perf_counter() - t0) * 1000.0,
                )

        fts_map = _fts_scores(idx_conn, clean_query)
    finally:
        if idx_conn is not None:
            try:
                idx_conn.close()
            except Exception:
                pass

    eligible = [
        e
        for e in entries.values()
        if _is_eligible(
            e,
            project_id=project_id,
            include_closed=include_closed,
            include_ideas=include_ideas,
            include_archived=include_archived,
        )
    ]
    if not eligible:
        return TicketSearchResponse(
            matches=[],
            mode="lexical_fallback",
            model_id=model_id,
            total=0,
            elapsed_ms=(time.perf_counter() - t0) * 1000.0,
        )

    # 3. Embed query text if any eligible items have vectors.
    q_vec: array.array | None = None
    active_model = model_id
    mode = "lexical_fallback"
    if any(e.vector is not None for e in eligible):
        embedded_q = embed_texts([clean_query], is_query=True)
        if embedded_q is not None and embedded_q[1]:
            q_model, q_vecs = embedded_q
            norm_q = _normalize_vector(q_vecs[0])
            if norm_q is not None:
                q_vec = norm_q
                active_model = q_model or active_model
                mode = "hybrid"

    # Compute dense similarities in one vectorized BLAS call when numpy is available.
    dense_by_id: dict[str, float] = {}
    if mode == "hybrid" and q_vec is not None:
        db_key = _db_key_for_connection(conn)
        with _STATE_LOCK:
            cached_ref = _CACHE_BY_DB.get(db_key)
        if (
            _np is not None
            and cached_ref is not None
            and cached_ref.matrix_np is not None
            and cached_ref.dim == len(q_vec)
        ):
            q_np = _np.asarray(q_vec, dtype=_np.float32)
            sims = cached_ref.matrix_np @ q_np
            for iid, val in zip(cached_ref.matrix_ids, sims.tolist()):
                dense_by_id[iid] = max(0.0, min(1.0, float(val)))
        else:
            q_len = len(q_vec)
            for entry in eligible:
                if entry.vector is not None and len(entry.vector) == q_len:
                    dense_by_id[entry.item_id] = _dot_normalized(q_vec, entry.vector)

    q_low = clean_query.lower()
    q_tokens = normalize_tokens(clean_query, drop_stops=True) or normalize_tokens(clean_query, drop_stops=False)
    q_strong, q_paths = extract_anchors(clean_query)

    hits: list[TicketSearchHit] = []
    for entry in eligible:
        lex = _lexical_query_score(q_low, q_tokens, q_strong, q_paths, entry)
        fts = fts_map.get(entry.item_id, 0.0)
        lex_combined = min(1.0, max(lex, 0.80 * fts, 0.65 * lex + 0.35 * fts))

        raw_dense = dense_by_id.get(entry.item_id, 0.0) if mode == "hybrid" else 0.0
        dense_sig = _calibrate_dense(raw_dense, active_model) if mode == "hybrid" else 0.0

        if mode == "hybrid":
            # Balanced hybrid fusion: dense semantic meaning + stemmed FTS5 BM25 + lexical overlap.
            blended = 0.56 * dense_sig + 0.24 * fts + 0.20 * lex
            # Preserve both strong pure-semantic paraphrases AND strong verbatim title/phrase matches,
            # while rewarding tickets that agree on both dense meaning and stemmed FTS5 BM25.
            score = blended
            if dense_sig >= 0.42:
                score = max(score, 0.80 * dense_sig + 0.20 * lex_combined)
            if dense_sig >= 0.28 and fts >= 0.55:
                score = max(score, min(1.0, 0.58 * dense_sig + 0.34 * fts + 0.14 * lex))
            if lex >= 0.88:
                score = max(score, 0.90 * lex + 0.10 * dense_sig)
            elif lex >= 0.65:
                score = max(score, 0.72 * lex + 0.28 * dense_sig)
            if score < 0.18 and lex_combined <= 0.0:
                continue
            if dense_sig >= 0.20 and lex_combined >= 0.15:
                kind = "hybrid"
            elif dense_sig >= 0.20:
                kind = "semantic"
            elif lex_combined > 0.0:
                kind = "lexical"
            else:
                continue
        else:
            score = lex_combined
            if score <= 0.0:
                continue
            kind = "lexical"

        passage, highlight = _extract_passage(entry, clean_query, q_tokens)
        hits.append(
            TicketSearchHit(
                item_id=entry.item_id,
                ref=entry.ref,
                title=entry.title,
                status=entry.status,
                priority=entry.priority,
                project_id=entry.project_id,
                score=score,
                dense_score=raw_dense,
                lexical_score=lex_combined,
                match_kind=kind,
                passage=passage,
                highlight=highlight,
            )
        )

    hits.sort(
        key=lambda h: (
            -round(h.score, 6),
            -round(h.dense_score, 6),
            -round(h.lexical_score, 6),
            h.ref or h.item_id,
        )
    )
    total = len(hits)
    return TicketSearchResponse(
        matches=hits[:capped_limit],
        mode=mode,
        model_id=active_model,
        total=total,
        elapsed_ms=(time.perf_counter() - t0) * 1000.0,
    )


def rebuild_ticket_search_index(
    conn: sqlite3.Connection,
    *,
    batch_size: int = 32,
) -> dict[str, Any]:
    """Wipe and rebuild the derived ticket search index from scratch."""
    t0 = time.perf_counter()
    db_key = _db_key_for_connection(conn)
    idx_path = index_path_for_connection(conn)

    with _STATE_LOCK:
        _DIRTY_BY_DB.pop(db_key, None)
        _CACHE_BY_DB.pop(db_key, None)

    if idx_path is not None:
        _unlink_index_files(idx_path)

    entries_list = _load_source_entries(conn)
    idx_conn = _open_index_conn(idx_path, recreate_if_corrupt=True)
    embedded_count = 0
    model_id = ""
    dim = 0
    mode = "lexical_fallback"
    try:
        step = max(1, min(64, int(batch_size or 32)))
        if entries_list and not _vector_disabled_by_env():
            for start in range(0, len(entries_list), step):
                chunk = entries_list[start : start + step]
                texts = [
                    build_item_search_text(e.title, e.description, e.labels_text.split(), e.updates_text)
                    for e in chunk
                ]
                emb = embed_texts(texts, is_query=False)
                if emb is None:
                    break
                emb_model, vecs = emb
                model_id = emb_model
                mode = "hybrid"
                for entry, raw_vec in zip(chunk, vecs):
                    norm = _normalize_vector(raw_vec)
                    if norm is not None:
                        entry.vector = norm
                        entry.model_id = emb_model
                        dim = len(norm)
                        embedded_count += 1

        now = time.time()
        for entry in entries_list:
            _upsert_index_row_and_fts(idx_conn, entry, now=now)
        idx_conn.execute(
            "INSERT OR REPLACE INTO search_meta (key, value) VALUES ('last_rebuilt_at', ?)",
            (str(int(now * 1000)),),
        )
        idx_conn.commit()
    finally:
        idx_conn.close()

    fingerprint = _source_fingerprint(conn)
    new_mtime, new_size = _stat_path(idx_path)
    _store_cache_bounded(
        db_key,
        _DbIndexCache(
            index_path=str(idx_path) if idx_path is not None else ":memory:",
            source_fingerprint=fingerprint,
            index_mtime_ns=new_mtime,
            index_size=new_size,
            model_id=model_id,
            dim=dim,
            entries={e.item_id: e for e in entries_list},
        ),
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return {
        "ok": True,
        "indexed": len(entries_list),
        "embedded": embedded_count,
        "modelId": model_id,
        "mode": mode,
        "elapsedMs": round(elapsed_ms, 2),
    }


def _fast_scheduler_status_if_clean(
    conn: sqlite3.Connection,
    db_key: str,
    idx_path: Path | None,
) -> dict[str, Any] | None:
    """SQLite-only O(1) check so idle background ticks never hydrate _CACHE_BY_DB (~67 MB)
    or wake the ONNX worker (~165 MB) when the derived index is already up to date."""
    if idx_path is None or not idx_path.is_file():
        return None
    with _STATE_LOCK:
        dirty = _DIRTY_BY_DB.get(db_key)
        if dirty and (dirty[0] or dirty[1]):
            return None
    fingerprint = _source_fingerprint(conn)
    fp_json = json.dumps(list(fingerprint), separators=(",", ":"))
    try:
        idx_conn = _open_index_conn(idx_path)
    except (sqlite3.Error, OSError):
        return None
    try:
        fp_row = idx_conn.execute(
            "SELECT value FROM search_meta WHERE key = 'source_fingerprint'"
        ).fetchone()
        if fp_row is None or str(fp_row[0] or "") != fp_json:
            return None
        total, embedded, model_id = idx_conn.execute(
            "SELECT COUNT(*), SUM(CASE WHEN vector_blob IS NOT NULL THEN 1 ELSE 0 END), "
            "COALESCE(MAX(NULLIF(model_id, '')), '') FROM search_items"
        ).fetchone()
        total_i = int(total or 0)
        embedded_i = int(embedded or 0)
        remaining = max(0, total_i - embedded_i)
        embed_cooldown = _EMBED_UNAVAILABLE_UNTIL > time.monotonic()
        if remaining > 0 and not _vector_disabled_by_env() and not embed_cooldown:
            return None
        return {
            "indexed": total_i,
            "embedded": embedded_i,
            "remaining": remaining,
            "modelId": str(model_id or ""),
        }
    except sqlite3.Error:
        return None
    finally:
        idx_conn.close()


def scheduler_tick(*, max_embed_per_tick: int = DEFAULT_BG_EMBED_BATCH) -> dict[str, Any]:
    """Incrementally index & embed dirty/missing board items in the background scheduler."""
    from lens.domains.logs.embeddings import close_onnx_workers
    from lens.stores import scaffold_cache as sc

    evict_idle_ticket_search_caches()
    conn = sc._connect_ui_cache_db()
    try:
        db_key = _db_key_for_connection(conn)
        idx_path = index_path_for_connection(conn)
        clean_status = _fast_scheduler_status_if_clean(conn, db_key, idx_path)
        if clean_status is not None:
            return clean_status

        entries, idx_conn, model_id, _dim = _get_or_sync_index(
            conn,
            max_inline_embed=max(1, int(max_embed_per_tick)),
            embed_all=False,
            keep_in_memory=False,
        )
        if idx_conn is not None:
            idx_conn.close()
        embedded = sum(1 for e in entries.values() if e.vector is not None)
        remaining = len(entries) - embedded
        if remaining == 0:
            # Release the ~165 MB ONNX worker once background catch-up finishes.
            close_onnx_workers(reason="scheduler_catchup_complete")
        return {
            "indexed": len(entries),
            "embedded": embedded,
            "remaining": remaining,
            "modelId": model_id,
        }
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Async IPC implementations (projects.action_items_search & rebuild)
# ---------------------------------------------------------------------------

async def action_items_search_impl(body: Any, app_handle: Any) -> Any:
    from lens.domains.projects.action_items import _read_connection, _snapshot
    from lens.schemas import ActionItemSearchMatch, ActionItemsSearchResult
    from lens.stores.blocking import run_blocking

    _ = app_handle

    def _run() -> ActionItemsSearchResult:
        with _read_connection() as conn, _snapshot(conn):
            res = search_tickets_in_conn(
                conn,
                query=body.query,
                project_id=body.project_id,
                include_closed=bool(body.include_closed),
                include_ideas=bool(body.include_ideas),
                include_archived=bool(body.include_archived),
                limit=int(body.limit),
            )
        return ActionItemsSearchResult(
            matches=[
                ActionItemSearchMatch(
                    itemId=m.item_id,
                    ref=m.ref,
                    title=m.title,
                    status=m.status,
                    priority=m.priority,
                    projectId=m.project_id,
                    score=round(m.score, 4),
                    denseScore=round(m.dense_score, 4),
                    lexicalScore=round(m.lexical_score, 4),
                    matchKind=m.match_kind,  # type: ignore[arg-type]
                    passage=m.passage,
                    highlight=m.highlight,
                )
                for m in res.matches
            ],
            mode=res.mode,  # type: ignore[arg-type]
            modelId=res.model_id,
            total=res.total,
            elapsedMs=round(res.elapsed_ms, 2),
        )

    return await run_blocking(_run)


async def action_items_search_rebuild_impl(body: Any, app_handle: Any) -> Any:
    from lens.domains.projects.action_items import _read_connection, _snapshot
    from lens.schemas import ActionItemsSearchRebuildResult
    from lens.stores.blocking import run_blocking

    _ = (body, app_handle)

    def _run() -> ActionItemsSearchRebuildResult:
        with _read_connection() as conn, _snapshot(conn):
            res = rebuild_ticket_search_index(conn)
        return ActionItemsSearchRebuildResult(**res)

    return await run_blocking(_run)
