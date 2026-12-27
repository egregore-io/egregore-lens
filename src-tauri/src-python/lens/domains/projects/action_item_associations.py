"""Ticket associations: linked documents, ticket-to-ticket links, derived blocked
state, and safe document_id-scoped image thumbnail reading.

Tables live in the Action Board SQLite store (``action_item_documents`` and
``action_item_links``). ``project_resource_relations`` is untouched.
Each write stages its change on ``lens.action-board/items`` inside its own
transaction (B3): key ``document:<id>`` or ``link:<id>``, a removal
leaves a tombstone.
"""
from __future__ import annotations

import base64
import json
import os
import re
import stat
import time
import uuid
from pathlib import Path
from typing import Any, TYPE_CHECKING
from urllib.parse import urlparse

from lens.domains.projects import board_lane
from lens.domains.projects.action_board_rules import has_control_character
from lens.domains.projects.action_column_rules import ColumnsCache, item_scope
from lens.domains.projects.action_items import (
    ActionItemProjectMismatchError,
    _read_connection,
    _snapshot,
    _write_transaction,
    task_ref,
)
from lens.schemas import (
    ActionItem,
    ActionItemAssignee,
    ActionItemAssociationsListArgs,
    ActionItemAssociationsResult,
    ActionItemDocument,
    ActionItemDocumentAddArgs,
    ActionItemDocumentImageResult,
    ActionItemDocumentReadImageArgs,
    ActionItemDocumentRemoveArgs,
    ActionItemLink,
    ActionItemLinkAddArgs,
    ActionItemLinkRemoveArgs,
    ActionItemLinkUpdateArgs,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

TARGET_MAX = 4096
LABEL_MAX = 240
ACTOR_MAX = 120
MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MiB ceiling for linked image reads
_O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)
_O_NONBLOCK = getattr(os, "O_NONBLOCK", 0)
_SVG_SCRIPT_RE = re.compile(r"<\s*script\b", re.IGNORECASE)

IMAGE_MIME_BY_EXT: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".apng": "image/apng",
    ".svg": "image/svg+xml",
}

LEGACY_LINK_KINDS = frozenset(("relates_to", "blocks", "duplicates", "causes"))
EXTENDED_LINK_KINDS = frozenset(("supersedes", "regression_of"))
CANONICAL_LINK_KINDS = (
    "relates_to",
    "blocks",
    "duplicates",
    "causes",
    "supersedes",
    "regression_of",
)

INVERSE_LINK_KIND: dict[str, str] = {
    "relates_to": "relates_to",
    "blocks": "blocked_by",
    "blocked_by": "blocks",
    "duplicates": "duplicated_by",
    "duplicated_by": "duplicates",
    "causes": "caused_by",
    "caused_by": "causes",
    "supersedes": "superseded_by",
    "superseded_by": "supersedes",
    "regression_of": "regressed_by",
    "regressed_by": "regression_of",
}

ALL_LINK_KINDS = frozenset(INVERSE_LINK_KIND.keys())
TERMINAL_COLUMN_KINDS = frozenset(("done", "dropped"))

_KIND_SORT_ORDER: dict[str, int] = {
    "blocked_by": 1,
    "blocks": 2,
    "causes": 3,
    "caused_by": 4,
    "regression_of": 5,
    "regressed_by": 6,
    "duplicates": 7,
    "duplicated_by": 8,
    "supersedes": 9,
    "superseded_by": 10,
    "relates_to": 11,
}


def _clean_actor(value: Any) -> str:
    actor = str(value or "").strip()
    if len(actor) > ACTOR_MAX or has_control_character(actor):
        raise RuntimeError("invalid created_by value")
    return actor


def _clean_label(value: Any) -> str:
    label = str(value or "").strip()
    if len(label) > LABEL_MAX or has_control_character(label):
        raise RuntimeError(f"label must be at most {LABEL_MAX} characters without control characters")
    return label


def validate_document_target(kind: str, raw_target: str) -> tuple[str, str]:
    """Validate and normalize (kind, target) for ``action_item_documents``."""
    if kind not in ("file", "url"):
        raise RuntimeError(f"invalid document kind: {kind!r}; expected 'file' or 'url'")
    target = str(raw_target or "").strip()
    if not target:
        raise RuntimeError("document target cannot be empty")
    if len(target) > TARGET_MAX or has_control_character(target):
        raise RuntimeError("invalid document target")
    if kind == "file":
        if not os.path.isabs(target):
            raise RuntimeError("file document target must be an absolute path")
        return kind, target
    parsed = urlparse(target)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise RuntimeError("URL document target must use http:// or https://")
    return kind, target


def canonicalize_link(source_id: str, target_id: str, kind: str) -> tuple[str, str, str]:
    """Return canonical ``(stored_source, stored_target, stored_kind)``."""
    src = str(source_id or "").strip()
    tgt = str(target_id or "").strip()
    if not src or not tgt:
        raise RuntimeError("both source_item_id and target_item_id are required")
    if src == tgt:
        raise RuntimeError("A ticket cannot be linked to itself.")
    if kind not in ALL_LINK_KINDS:
        raise RuntimeError(f"invalid link kind: {kind!r}")
    if kind == "relates_to":
        a, b = (src, tgt) if src < tgt else (tgt, src)
        return a, b, "relates_to"
    if kind in CANONICAL_LINK_KINDS:
        return src, tgt, kind
    # Inverse input (blocked_by, duplicated_by, caused_by): flip and store canonical kind.
    return tgt, src, INVERSE_LINK_KIND[kind]


def _file_location(path_str: str) -> str:
    parent = Path(path_str).parent
    parts = [p for p in parent.parts if p not in ("/", "")]
    if not parts:
        return "/"
    return "/".join(parts[-2:])


def _url_display_name(url: str) -> str:
    parsed = urlparse(url)
    path = parsed.path.rstrip("/")
    return f"{parsed.netloc}{path}" if path else parsed.netloc


def _is_image_file(path_str: str) -> bool:
    ext = Path(path_str).suffix.lower()
    return ext in IMAGE_MIME_BY_EXT


def _document_model(row: Any) -> ActionItemDocument:
    doc_id, item_id, kind, target, label, created_at, created_by = row
    kind_s = str(kind)
    target_s = str(target)
    if kind_s == "file":
        file_name = Path(target_s).name or target_s
        location = _file_location(target_s)
        exists = os.path.isfile(target_s)
        is_image = _is_image_file(target_s)
    else:
        file_name = _url_display_name(target_s)
        location = "web"
        exists = True
        is_image = False
    return ActionItemDocument(
        id=str(doc_id),
        item_id=str(item_id),
        kind=kind_s,  # type: ignore[arg-type]
        target=target_s,
        label=str(label or ""),
        file_name=file_name,
        location=location,
        exists=exists,
        is_image=is_image,
        created_at=int(round(float(created_at) * 1000)),
        created_by=str(created_by or ""),
    )


def _require_item_shape(conn: Any, item_id: str, *, ticket: bool = True) -> None:
    from lens.domains.projects.ticket_rules import require_shape

    row = conn.execute("SELECT item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()
    if row is None:
        raise RuntimeError(f"action item not found: {item_id}")
    require_shape(json.loads(row[0]), ticket=ticket)


def _link_pair_exists(conn: Any, a: str, b: str, exclude_id: str | None = None) -> bool:
    lo, hi = (a, b) if a < b else (b, a)
    if exclude_id is None:
        row = conn.execute(
            """
            SELECT 1 FROM action_item_links
            WHERE (source_item_id = ? AND target_item_id = ?)
               OR (source_item_id = ? AND target_item_id = ?)
            LIMIT 1
            """,
            (lo, hi, hi, lo),
        ).fetchone()
    else:
        row = conn.execute(
            """
            SELECT 1 FROM action_item_links
            WHERE id <> ?
              AND ((source_item_id = ? AND target_item_id = ?)
                OR (source_item_id = ? AND target_item_id = ?))
            LIMIT 1
            """,
            (exclude_id, lo, hi, hi, lo),
        ).fetchone()
    if row is not None:
        return True
    if _board_links_table_exists(conn):
        ext_kinds = tuple(sorted(EXTENDED_LINK_KINDS))
        placeholders = ",".join("?" for _ in ext_kinds)
        if exclude_id is None:
            erow = conn.execute(
                f"""
                SELECT 1 FROM board_links
                WHERE to_type = 'item' AND state = 'active' AND kind IN ({placeholders})
                  AND ((from_id = ? AND to_ref = ?) OR (from_id = ? AND to_ref = ?))
                LIMIT 1
                """,
                (*ext_kinds, lo, hi, hi, lo),
            ).fetchone()
        else:
            erow = conn.execute(
                f"""
                SELECT 1 FROM board_links
                WHERE id <> ? AND to_type = 'item' AND state = 'active' AND kind IN ({placeholders})
                  AND ((from_id = ? AND to_ref = ?) OR (from_id = ? AND to_ref = ?))
                LIMIT 1
                """,
                (exclude_id, *ext_kinds, lo, hi, hi, lo),
            ).fetchone()
        if erow is not None:
            return True
    return False


def _extended_link_rows(conn: Any, item_id: str | None = None) -> list[tuple[Any, ...]]:
    """Read active extended item-to-item links (supersedes, regression_of) from ``board_links``."""
    if not _board_links_table_exists(conn):
        return []
    ext_kinds = tuple(sorted(EXTENDED_LINK_KINDS))
    placeholders = ",".join("?" for _ in ext_kinds)
    if item_id is None:
        rows = conn.execute(
            f"""
            SELECT id, from_id, to_ref, kind, created_at, metadata_json
            FROM board_links
            WHERE to_type = 'item' AND state = 'active' AND kind IN ({placeholders})
            ORDER BY created_at ASC, id ASC
            """,
            ext_kinds,
        ).fetchall()
    else:
        rows = conn.execute(
            f"""
            SELECT id, from_id, to_ref, kind, created_at, metadata_json
            FROM board_links
            WHERE to_type = 'item' AND state = 'active' AND kind IN ({placeholders})
              AND (from_id = ? OR to_ref = ?)
            ORDER BY created_at ASC, id ASC
            """,
            (*ext_kinds, item_id, item_id),
        ).fetchall()
    out: list[tuple[Any, ...]] = []
    for link_id, src_id, tgt_id, kind, created_at, meta_raw in rows:
        created_by = ""
        try:
            meta = json.loads(str(meta_raw or "{}"))
            if isinstance(meta, dict):
                created_by = str(meta.get("createdBy") or "")
        except Exception:
            created_by = ""
        out.append((link_id, src_id, tgt_id, kind, created_at, created_by))
    return out


def add_item_link_in_tx(
    conn: Any,
    source_item_id: str,
    target_item_id: str,
    kind: str,
    created_by: str = "",
    *,
    allow_existing: bool = False,
    ticket: bool = True,
) -> ActionItemLink | None:
    """Insert a canonical item-to-item link inside the caller's open write transaction.

    Legacy kinds (relates_to, blocks, duplicates, causes) store in ``action_item_links``;
    extended kinds (supersedes, regression_of) store additively in ``board_links`` so
    existing databases never violate the legacy CHECK constraint.
    """
    perspective_id = str(source_item_id or "").strip()
    stored_src, stored_tgt, stored_kind = canonicalize_link(source_item_id, target_item_id, kind)
    actor = _clean_actor(created_by)
    _require_item_shape(conn, stored_src, ticket=ticket)
    _require_item_shape(conn, stored_tgt, ticket=ticket)
    if _link_pair_exists(conn, stored_src, stored_tgt):
        if allow_existing:
            return None
        raise RuntimeError("These tickets are already linked.")
    link_id = f"lnk_{uuid.uuid4().hex[:12]}"
    now = time.time()
    if stored_kind in LEGACY_LINK_KINDS:
        conn.execute(
            """
            INSERT INTO action_item_links (id, source_item_id, target_item_id, kind, created_at, created_by)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (link_id, stored_src, stored_tgt, stored_kind, now, actor),
        )
    else:
        if not _board_links_table_exists(conn):
            raise RuntimeError(f"board_links table required for link kind {stored_kind!r}")
        meta = {"origin": "manual"}
        if actor:
            meta["createdBy"] = actor
        conn.execute(
            """
            INSERT INTO board_links
            (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json,
             revision, created_at, updated_at)
            VALUES (?, ?, 'item', ?, NULL, ?, 'active', ?, 1, ?, ?)
            """,
            (
                link_id,
                stored_src,
                stored_tgt,
                stored_kind,
                json.dumps(meta, ensure_ascii=False),
                now,
                now,
            ),
        )
    columns = ColumnsCache(conn)
    projected = _project_link_for_item(
        conn,
        columns,
        (link_id, stored_src, stored_tgt, stored_kind, now, actor),
        perspective_id,
    )
    board_lane.stage(conn, "link", link_id, {
        "kind": "association",
        "change": "link_added",
        "itemId": perspective_id,
        "targetItemId": projected.target_item_id,
        "linkId": link_id,
    })
    return projected


def _item_summary_row(
    conn: Any,
    columns: ColumnsCache,
    item_id: str,
) -> tuple[str | None, str, str, str, ActionItemAssignee, str]:
    row = conn.execute(
        "SELECT item_json, ref_number FROM action_items WHERE id = ?",
        (item_id,),
    ).fetchone()
    if row is None:
        raise RuntimeError(f"action item not found: {item_id}")
    try:
        payload = json.loads(str(row[0] or "{}"))
    except Exception:
        payload = {}
    scope_id = item_scope(payload)
    scope = columns.get(scope_id)
    served_status = scope.serve(payload.get("status"))
    status_kind = scope.kind_of(served_status)
    raw_assignee = payload.get("assignee")
    if isinstance(raw_assignee, dict):
        assignee = ActionItemAssignee(
            type=str(raw_assignee.get("type") or "user"),
            id=str(raw_assignee.get("id") or ""),
        )
    else:
        assignee = ActionItemAssignee()
    return (
        task_ref(row[1]),
        str(payload.get("title") or "Untitled action"),
        served_status,
        status_kind,
        assignee,
        scope_id,
    )


def _project_link_for_item(
    conn: Any,
    columns: ColumnsCache,
    link_row: Any,
    perspective_item_id: str,
) -> ActionItemLink:
    link_id, src_id, tgt_id, stored_kind, created_at, created_by = link_row
    src_s = str(src_id)
    tgt_s = str(tgt_id)
    kind_s = str(stored_kind)
    if perspective_item_id == src_s:
        projected_kind = kind_s
        other_id = tgt_s
    elif perspective_item_id == tgt_s:
        projected_kind = INVERSE_LINK_KIND[kind_s]
        other_id = src_s
    else:
        raise RuntimeError(f"link {link_id} does not belong to action item {perspective_item_id}")
    ref, title, status, status_kind, assignee, project_id = _item_summary_row(conn, columns, other_id)
    return ActionItemLink(
        id=str(link_id),
        kind=projected_kind,  # type: ignore[arg-type]
        target_item_id=other_id,
        target_ref=ref,
        target_title=title,
        target_status=status,
        target_status_kind=status_kind,
        target_assignee=assignee,
        target_project_id=project_id,
        created_at=int(round(float(created_at) * 1000)),
        created_by=str(created_by or ""),
    )


def _link_sort_key(link: ActionItemLink) -> tuple[int, int, str]:
    is_active_blocker = link.kind == "blocked_by" and link.target_status_kind not in TERMINAL_COLUMN_KINDS
    bucket = 0 if is_active_blocker else _KIND_SORT_ORDER.get(link.kind, 99)
    return (bucket, link.created_at, link.id)


def _board_links_table_exists(conn: Any) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_links'"
        ).fetchone()
        is not None
    )


def _mirror_document_link_add(
    conn: Any,
    *,
    doc_id: str,
    item_id: str,
    kind: str,
    target: str,
    label: str,
    created_by: str,
    now: float,
) -> None:
    """Mirror an ``action_item_documents`` insert into ``board_links`` (``documented_by``)."""
    if not _board_links_table_exists(conn):
        return
    to_type = "url" if kind == "url" else "document"
    meta: dict[str, Any] = {"label": label, "docKind": kind, "origin": "manual"}
    if created_by:
        meta["createdBy"] = created_by
    meta_json = json.dumps(meta, ensure_ascii=False)
    existing = conn.execute(
        """
        SELECT id FROM board_links
        WHERE from_id = ? AND kind = 'documented_by' AND to_type = ? AND to_ref = ? AND state = 'active'
        LIMIT 1
        """,
        (item_id, to_type, target),
    ).fetchone()
    if existing is not None:
        return
    conn.execute(
        """
        INSERT OR IGNORE INTO board_links
        (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json,
         revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, NULL, 'documented_by', 'active', ?, 1, ?, ?)
        """,
        (doc_id, item_id, to_type, target, meta_json, now, now),
    )


def _mirror_document_link_remove(conn: Any, *, doc_id: str, item_id: str, now: float) -> None:
    """Prune the mirrored ``board_links`` row when an ``action_item_documents`` row is removed."""
    if not _board_links_table_exists(conn):
        return
    conn.execute(
        """
        UPDATE board_links
        SET state = 'pruned', revision = revision + 1, updated_at = ?
        WHERE id = ? AND from_id = ? AND kind = 'documented_by' AND state = 'active'
        """,
        (now, doc_id, item_id),
    )


def delete_item_associations(conn: Any, item_id: str) -> None:
    """Remove all document and ticket links referencing ``item_id`` inside the caller's tx."""
    if _board_links_table_exists(conn):
        now = time.time()
        conn.execute(
            """
            UPDATE board_links
            SET state = 'pruned', revision = revision + 1, updated_at = ?
            WHERE from_id = ? AND kind = 'documented_by' AND state = 'active'
              AND id IN (SELECT id FROM action_item_documents WHERE item_id = ?)
            """,
            (now, item_id, item_id),
        )
    if _board_links_table_exists(conn):
        ext_kinds = tuple(sorted(EXTENDED_LINK_KINDS))
        placeholders = ",".join("?" for _ in ext_kinds)
        conn.execute(
            f"""
            UPDATE board_links
            SET state = 'pruned', revision = revision + 1, updated_at = ?
            WHERE to_type = 'item' AND state = 'active' AND kind IN ({placeholders})
              AND (from_id = ? OR to_ref = ?)
            """,
            (time.time(), *ext_kinds, item_id, item_id),
        )
    conn.execute("DELETE FROM action_item_documents WHERE item_id = ?", (item_id,))
    conn.execute(
        "DELETE FROM action_item_links WHERE source_item_id = ? OR target_item_id = ?",
        (item_id, item_id),
    )


def attach_item_association_summaries_dicts(
    conn: Any,
    columns: ColumnsCache,
    items: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """In-place dict equivalent of ``attach_item_association_summaries`` (zero Pydantic copies)."""
    if not items:
        return items

    doc_counts: dict[str, int] = {
        str(row[0]): int(row[1])
        for row in conn.execute(
            "SELECT item_id, COUNT(*) FROM action_item_documents GROUP BY item_id"
        ).fetchall()
    }

    item_kind_by_id: dict[str, str] = {}
    item_ref_by_id: dict[str, str | None] = {}
    for it in items:
        iid = str(it.get("id") or "")
        scope = columns.get(str(it.get("egregoreProjectId") or ""))
        item_kind_by_id[iid] = scope.kind_of(str(it.get("status") or ""))
        item_ref_by_id[iid] = it.get("ref")

    link_rows = list(
        conn.execute(
            "SELECT source_item_id, target_item_id, kind FROM action_item_links"
        ).fetchall()
    )
    for _lid, src_id, tgt_id, kind, _ts, _by in _extended_link_rows(conn):
        link_rows.append((src_id, tgt_id, kind))

    missing_blockers = {
        str(src)
        for src, tgt, kind in link_rows
        if str(kind) == "blocks" and str(tgt) in item_kind_by_id and str(src) not in item_kind_by_id
    }
    if missing_blockers:
        placeholders = ",".join("?" for _ in missing_blockers)
        for row in conn.execute(
            f"SELECT id, item_json, ref_number FROM action_items WHERE id IN ({placeholders})",
            tuple(missing_blockers),
        ).fetchall():
            bid = str(row[0])
            try:
                payload = json.loads(str(row[1] or "{}"))
            except Exception:
                payload = {}
            scope = columns.get(item_scope(payload))
            served = scope.serve(payload.get("status"))
            item_kind_by_id[bid] = scope.kind_of(served)
            item_ref_by_id[bid] = task_ref(row[2])

    link_counts: dict[str, int] = {}
    blockers_by_item: dict[str, list[str]] = {}
    for src_raw, tgt_raw, kind_raw in link_rows:
        src = str(src_raw)
        tgt = str(tgt_raw)
        kind = str(kind_raw)
        link_counts[src] = link_counts.get(src, 0) + 1
        link_counts[tgt] = link_counts.get(tgt, 0) + 1
        if kind == "blocks" and tgt in item_kind_by_id:
            blocker_kind = item_kind_by_id.get(src)
            if blocker_kind is not None and blocker_kind not in TERMINAL_COLUMN_KINDS:
                ref = item_ref_by_id.get(src) or src
                blockers_by_item.setdefault(tgt, []).append(ref)

    for it in items:
        iid = str(it.get("id") or "")
        refs = blockers_by_item.get(iid, [])
        it["blocked"] = bool(refs)
        it["blockedByCount"] = len(refs)
        it["blockedByRefs"] = refs
        it["documentCount"] = doc_counts.get(iid, 0)
        it["linkCount"] = link_counts.get(iid, 0)
    return items


def attach_item_association_summaries(
    conn: Any,
    columns: ColumnsCache,
    items: list[ActionItem],
) -> list[ActionItem]:
    """Batch-attach ``blocked``, ``blockedByCount``, ``blockedByRefs``,
    ``documentCount``, and ``linkCount`` to ``items`` with zero N+1 queries.
    """
    if not items:
        return items

    doc_counts: dict[str, int] = {
        str(row[0]): int(row[1])
        for row in conn.execute(
            "SELECT item_id, COUNT(*) FROM action_item_documents GROUP BY item_id"
        ).fetchall()
    }

    # Build status_kind and ref lookup for all items in the snapshot so we can
    # derive blocked state even when called for a subset (e.g. single update).
    item_kind_by_id: dict[str, str] = {}
    item_ref_by_id: dict[str, str | None] = {}
    for it in items:
        scope = columns.get(it.egregoreProjectId or "")
        item_kind_by_id[it.id] = scope.kind_of(it.status)
        item_ref_by_id[it.id] = it.ref

    link_rows = list(
        conn.execute(
            "SELECT source_item_id, target_item_id, kind FROM action_item_links"
        ).fetchall()
    )
    for _lid, src_id, tgt_id, kind, _ts, _by in _extended_link_rows(conn):
        link_rows.append((src_id, tgt_id, kind))

    # If called for a single item (e.g. update), hydrate any blocker items not in `items`.
    missing_blockers = {
        str(src)
        for src, tgt, kind in link_rows
        if str(kind) == "blocks" and str(tgt) in item_kind_by_id and str(src) not in item_kind_by_id
    }
    if missing_blockers:
        placeholders = ",".join("?" for _ in missing_blockers)
        for row in conn.execute(
            f"SELECT id, item_json, ref_number FROM action_items WHERE id IN ({placeholders})",
            tuple(missing_blockers),
        ).fetchall():
            bid = str(row[0])
            try:
                payload = json.loads(str(row[1] or "{}"))
            except Exception:
                payload = {}
            scope = columns.get(item_scope(payload))
            served = scope.serve(payload.get("status"))
            item_kind_by_id[bid] = scope.kind_of(served)
            item_ref_by_id[bid] = task_ref(row[2])

    link_counts: dict[str, int] = {}
    blockers_by_item: dict[str, list[str]] = {}
    for src_raw, tgt_raw, kind_raw in link_rows:
        src = str(src_raw)
        tgt = str(tgt_raw)
        kind = str(kind_raw)
        link_counts[src] = link_counts.get(src, 0) + 1
        link_counts[tgt] = link_counts.get(tgt, 0) + 1
        if kind == "blocks" and tgt in item_kind_by_id:
            blocker_kind = item_kind_by_id.get(src)
            if blocker_kind is not None and blocker_kind not in TERMINAL_COLUMN_KINDS:
                ref = item_ref_by_id.get(src) or src
                blockers_by_item.setdefault(tgt, []).append(ref)

    out: list[ActionItem] = []
    for it in items:
        refs = blockers_by_item.get(it.id, [])
        out.append(
            it.model_copy(
                update={
                    "blocked": bool(refs),
                    "blockedByCount": len(refs),
                    "blockedByRefs": refs,
                    "documentCount": doc_counts.get(it.id, 0),
                    "linkCount": link_counts.get(it.id, 0),
                }
            )
        )
    return out


# ---------------------------------------------------------------------------
# Command implementations
# ---------------------------------------------------------------------------


def _action_item_associations_list_sync(item_id: str, ticket: bool = True) -> ActionItemAssociationsResult:
    with _read_connection() as conn, _snapshot(conn):
        _require_item_shape(conn, item_id, ticket=ticket)
        columns = ColumnsCache(conn)
        doc_rows = conn.execute(
            """
            SELECT id, item_id, kind, target, label, created_at, created_by
            FROM action_item_documents
            WHERE item_id = ?
            ORDER BY created_at ASC, id ASC
            """,
            (item_id,),
        ).fetchall()
        documents = [_document_model(row) for row in doc_rows]

        link_rows = list(
            conn.execute(
                """
                SELECT id, source_item_id, target_item_id, kind, created_at, created_by
                FROM action_item_links
                WHERE source_item_id = ? OR target_item_id = ?
                ORDER BY created_at ASC, id ASC
                """,
                (item_id, item_id),
            ).fetchall()
        )
        link_rows.extend(_extended_link_rows(conn, item_id))
        links: list[ActionItemLink] = []
        for row in link_rows:
            try:
                links.append(_project_link_for_item(conn, columns, row, item_id))
            except RuntimeError:
                # Skip dangling link if the other item was deleted externally.
                continue
        links.sort(key=_link_sort_key)
        blocked_by_refs = [
            link.target_ref or link.target_item_id
            for link in links
            if link.kind == "blocked_by" and link.target_status_kind not in TERMINAL_COLUMN_KINDS
        ]
    return ActionItemAssociationsResult(
        item_id=item_id,
        documents=documents,
        links=links,
        blocked=bool(blocked_by_refs),
        blocked_by_refs=blocked_by_refs,
    )


async def action_item_associations_list_impl(
    body: ActionItemAssociationsListArgs,
    app_handle: "AppHandle",
    *,
    ticket: bool = True,
) -> ActionItemAssociationsResult:
    from lens.stores.blocking import run_blocking

    item_id = str(body.item_id or "").strip()
    if not item_id:
        raise RuntimeError("item_id cannot be empty")
    return await run_blocking(_action_item_associations_list_sync, item_id, ticket)


async def action_item_document_add_impl(
    body: ActionItemDocumentAddArgs,
    app_handle: "AppHandle",
    *,
    ticket: bool = True,
) -> ActionItemDocument:
    item_id = str(body.item_id or "").strip()
    if not item_id:
        raise RuntimeError("item_id cannot be empty")
    kind, target = validate_document_target(body.kind, body.target)
    label = _clean_label(body.label)
    created_by = _clean_actor(body.created_by)
    doc_id = f"doc_{uuid.uuid4().hex[:12]}"
    now = time.time()
    with _write_transaction() as conn:
        _require_item_shape(conn, item_id, ticket=ticket)
        if body.expected_project_id is not None:
            row = conn.execute(
                "SELECT COALESCE(project_id, '') FROM action_items WHERE id = ?",
                (item_id,),
            ).fetchone()
            if row is None or str(row[0] or "") != body.expected_project_id:
                raise ActionItemProjectMismatchError(item_id)
        if (
            conn.execute(
                "SELECT 1 FROM action_item_documents WHERE item_id = ? AND target = ?",
                (item_id, target),
            ).fetchone()
            is not None
        ):
            raise RuntimeError("This document is already linked to the ticket.")
        conn.execute(
            """
            INSERT INTO action_item_documents (id, item_id, kind, target, label, created_at, created_by)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (doc_id, item_id, kind, target, label, now, created_by),
        )
        _mirror_document_link_add(
            conn,
            doc_id=doc_id,
            item_id=item_id,
            kind=kind,
            target=target,
            label=label,
            created_by=created_by,
            now=now,
        )
        doc = _document_model((doc_id, item_id, kind, target, label, now, created_by))
        board_lane.stage(conn, "document", doc_id,
                         {"kind": "association", "change": "document_added", "itemId": item_id, "documentId": doc_id})
    return doc


async def action_item_document_remove_impl(
    body: ActionItemDocumentRemoveArgs,
    app_handle: "AppHandle",
) -> bool:
    doc_id = str(body.id or "").strip()
    if not doc_id:
        raise RuntimeError("document id cannot be empty")
    now = time.time()
    with _write_transaction() as conn:
        row = conn.execute(
            "SELECT item_id FROM action_item_documents WHERE id = ?",
            (doc_id,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"linked document not found: {doc_id}")
        item_id = str(row[0])
        _require_item_shape(conn, item_id)
        conn.execute("DELETE FROM action_item_documents WHERE id = ?", (doc_id,))
        _mirror_document_link_remove(conn, doc_id=doc_id, item_id=item_id, now=now)
        board_lane.stage(conn, "document", doc_id,
                         {"kind": "association", "change": "document_removed", "itemId": item_id, "documentId": doc_id},
                         deleted=True)
    return True


def _forbidden_image_roots() -> frozenset[str]:
    candidates = [
        "/",
        "/etc",
        "/var",
        "/usr",
        "/tmp",
        "/root",
        "/bin",
        "/sbin",
        "/lib",
        "/proc",
        "/sys",
        "/dev",
    ]
    home = os.path.expanduser("~")
    if home and os.path.isabs(home):
        candidates.append(home)
    return frozenset(os.path.realpath(p) for p in candidates)


def _allowed_image_roots() -> tuple[list[str], str | None]:
    from lens.domains.workspace.file_edit import linked_workspace_roots
    from lens.domains.workspace.project_documents import PolicyUnavailable, projects_root

    forbidden = _forbidden_image_roots()
    try:
        raw_roots = [root for root, _trust in linked_workspace_roots()]
    except PolicyUnavailable as exc:
        raise RuntimeError("Could not verify linked project folders right now.") from exc

    workspace_roots = [
        root for root in raw_roots
        if root and os.path.isabs(root) and root not in forbidden
    ]
    proj_home = projects_root()
    projects_home = proj_home if proj_home and proj_home not in forbidden else None
    return workspace_roots, projects_home


def _match_allowed_root(
    path_str: str,
    workspace_roots: list[str],
    projects_home: str | None,
) -> tuple[str | None, str | None]:
    for root in workspace_roots:
        prefix = root.rstrip(os.sep) + os.sep
        if path_str.startswith(prefix):
            return root, os.path.relpath(path_str, root)
    if projects_home:
        prefix = projects_home.rstrip(os.sep) + os.sep
        if path_str.startswith(prefix):
            rel = os.path.relpath(path_str, projects_home)
            parts = [p for p in Path(rel).parts if p not in ("", os.sep)]
            # Must be inside <LENS_DATA_HOME>/projects/<project_id>/...
            if len(parts) >= 2:
                return projects_home, rel
    return None, None


def _has_dot_segment(rel_path: str) -> bool:
    return any(part.startswith(".") for part in Path(rel_path).parts if part not in ("", os.sep))


def _read_fd_bounded(fd: int, limit: int) -> bytes:
    chunks: list[bytes] = []
    remaining = limit
    while remaining > 0:
        chunk = os.read(fd, min(remaining, 1024 * 1024))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _sniff_image_mime(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if len(data) >= 12 and data[4:8] == b"ftyp" and data[8:12] in (b"avif", b"avis"):
        return "image/avif"
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    trimmed = text.lstrip("\ufeff \t\r\n").lower()
    if trimmed.startswith("<svg") or (trimmed.startswith("<?xml") and "<svg" in trimmed):
        if _SVG_SCRIPT_RE.search(trimmed):
            return None
        return "image/svg+xml"
    return None


async def action_item_document_read_image_impl(
    body: ActionItemDocumentReadImageArgs,
    app_handle: "AppHandle",
) -> ActionItemDocumentImageResult:
    """Safely read a linked image document by ``document_id`` only.

    The renderer never supplies a filesystem path. The server looks up the
    linked row in ``action_item_documents``, verifies its ticket still exists,
    confines BOTH the raw and canonical path to linked project folders or
    project document homes, refuses symlinks escaping allowed roots and any
    dotfile/dotdir segment, opens the canonical path with ``O_NOFOLLOW``,
    enforces ``S_ISREG`` and ``MAX_IMAGE_BYTES``, sniffs the MIME type by
    magic bytes (never filename extension), and returns a
    ``data:<mime>;base64,...`` URL.
    """
    doc_id = str(body.document_id or "").strip()
    if not doc_id:
        raise RuntimeError("document_id cannot be empty")
    with _read_connection() as conn, _snapshot(conn):
        row = conn.execute(
            "SELECT item_id, kind, target FROM action_item_documents WHERE id = ?",
            (doc_id,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"linked document not found: {doc_id}")
        item_id, kind, target = str(row[0]), str(row[1]), str(row[2])
        _require_item_shape(conn, item_id)

    if kind != "file":
        raise RuntimeError("Image preview is only available for local file documents.")
    if not os.path.isabs(target):
        raise RuntimeError("Linked file target is not an absolute path.")

    workspace_roots, projects_home = _allowed_image_roots()
    raw_norm = os.path.abspath(target)
    canonical = os.path.realpath(target)

    raw_root, raw_rel = _match_allowed_root(raw_norm, workspace_roots, projects_home)
    canon_root, canon_rel = _match_allowed_root(canonical, workspace_roots, projects_home)
    if raw_root is None or canon_root is None or raw_rel is None or canon_rel is None:
        raise RuntimeError("Image preview is only allowed for files inside a linked project folder.")
    if Path(raw_norm).name.startswith(".") or _has_dot_segment(raw_rel) or _has_dot_segment(canon_rel):
        raise RuntimeError("Refusing to read hidden or dotfile image.")

    file_name = Path(target).name or target
    try:
        fd = os.open(canonical, os.O_RDONLY | _O_NOFOLLOW | _O_CLOEXEC | _O_NONBLOCK)
    except FileNotFoundError as exc:
        raise RuntimeError(f"Linked image file is missing: {file_name}") from exc
    except OSError as exc:
        raise RuntimeError(f"Cannot access linked image file: {exc.strerror or exc}") from exc

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise RuntimeError("Linked image target is not a regular file.")
        if st.st_size > MAX_IMAGE_BYTES:
            raise RuntimeError(f"Linked image exceeds {MAX_IMAGE_BYTES // (1024 * 1024)} MiB limit.")
        data = _read_fd_bounded(fd, MAX_IMAGE_BYTES + 1)
    finally:
        os.close(fd)

    if len(data) > MAX_IMAGE_BYTES:
        raise RuntimeError(f"Linked image exceeds {MAX_IMAGE_BYTES // (1024 * 1024)} MiB limit.")

    mime = _sniff_image_mime(data)
    if mime is None:
        raise RuntimeError(f"Linked file is not a valid image: {file_name}")

    encoded = base64.b64encode(data).decode("ascii")
    return ActionItemDocumentImageResult(
        document_id=doc_id,
        mime_type=mime,
        byte_length=len(data),
        data_url=f"data:{mime};base64,{encoded}",
    )


async def action_item_link_add_impl(
    body: ActionItemLinkAddArgs,
    app_handle: "AppHandle",
    *,
    ticket: bool = True,
) -> ActionItemLink:
    with _write_transaction() as conn:
        if body.expected_source_project_id is not None:
            src_row = conn.execute(
                "SELECT COALESCE(project_id, '') FROM action_items WHERE id = ?",
                (str(body.source_item_id).strip(),),
            ).fetchone()
            if src_row is None or str(src_row[0] or "") != body.expected_source_project_id:
                raise ActionItemProjectMismatchError(str(body.source_item_id).strip())
        if body.expected_target_project_id is not None:
            tgt_row = conn.execute(
                "SELECT COALESCE(project_id, '') FROM action_items WHERE id = ?",
                (str(body.target_item_id).strip(),),
            ).fetchone()
            if tgt_row is None or str(tgt_row[0] or "") != body.expected_target_project_id:
                raise ActionItemProjectMismatchError(str(body.target_item_id).strip())
        projected = add_item_link_in_tx(
            conn,
            body.source_item_id,
            body.target_item_id,
            body.kind,
            body.created_by,
            ticket=ticket,
        )
        assert projected is not None
    return projected


async def action_item_link_update_impl(
    body: ActionItemLinkUpdateArgs,
    app_handle: "AppHandle",
) -> ActionItemLink:
    link_id = str(body.id or "").strip()
    if not link_id:
        raise RuntimeError("link id cannot be empty")
    if body.kind not in ALL_LINK_KINDS:
        raise RuntimeError(f"invalid link kind: {body.kind!r}")
    with _write_transaction() as conn:
        in_legacy = True
        row = conn.execute(
            """
            SELECT id, source_item_id, target_item_id, kind, created_at, created_by
            FROM action_item_links
            WHERE id = ?
            """,
            (link_id,),
        ).fetchone()
        if row is None and _board_links_table_exists(conn):
            ext_kinds = tuple(sorted(EXTENDED_LINK_KINDS))
            placeholders = ",".join("?" for _ in ext_kinds)
            erow = conn.execute(
                f"""
                SELECT id, from_id, to_ref, kind, created_at, metadata_json
                FROM board_links
                WHERE id = ? AND to_type = 'item' AND state = 'active' AND kind IN ({placeholders})
                """,
                (link_id, *ext_kinds),
            ).fetchone()
            if erow is not None:
                in_legacy = False
                created_by_val = ""
                try:
                    meta = json.loads(str(erow[5] or "{}"))
                    if isinstance(meta, dict):
                        created_by_val = str(meta.get("createdBy") or "")
                except Exception:
                    created_by_val = ""
                row = (erow[0], erow[1], erow[2], erow[3], erow[4], created_by_val)
        if row is None:
            raise RuntimeError(f"ticket link not found: {link_id}")
        _, old_src, old_tgt, _old_kind, created_at, created_by = row
        old_src_s, old_tgt_s = str(old_src), str(old_tgt)
        _require_item_shape(conn, old_src_s)
        _require_item_shape(conn, old_tgt_s)
        perspective_id = str(body.item_id or "").strip() or old_src_s
        if perspective_id == old_src_s:
            other_id = old_tgt_s
        elif perspective_id == old_tgt_s:
            other_id = old_src_s
        else:
            raise RuntimeError(f"link {link_id} does not belong to action item {perspective_id}")

        new_src, new_tgt, new_kind = canonicalize_link(perspective_id, other_id, body.kind)
        target_legacy = new_kind in LEGACY_LINK_KINDS
        now = time.time()
        if in_legacy and target_legacy:
            conn.execute(
                """
                UPDATE action_item_links
                SET source_item_id = ?, target_item_id = ?, kind = ?
                WHERE id = ?
                """,
                (new_src, new_tgt, new_kind, link_id),
            )
        elif not in_legacy and not target_legacy:
            conn.execute(
                """
                UPDATE board_links
                SET from_id = ?, to_ref = ?, kind = ?, revision = revision + 1, updated_at = ?
                WHERE id = ?
                """,
                (new_src, new_tgt, new_kind, now, link_id),
            )
        elif in_legacy and not target_legacy:
            if not _board_links_table_exists(conn):
                raise RuntimeError(f"board_links table required for link kind {new_kind!r}")
            conn.execute("DELETE FROM action_item_links WHERE id = ?", (link_id,))
            meta = {"origin": "manual"}
            if created_by:
                meta["createdBy"] = str(created_by)
            conn.execute(
                """
                INSERT INTO board_links
                (id, from_id, to_type, to_ref, to_version, kind, state, metadata_json,
                 revision, created_at, updated_at)
                VALUES (?, ?, 'item', ?, NULL, ?, 'active', ?, 1, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    from_id = excluded.from_id,
                    to_ref = excluded.to_ref,
                    kind = excluded.kind,
                    state = 'active',
                    metadata_json = excluded.metadata_json,
                    revision = board_links.revision + 1,
                    updated_at = excluded.updated_at
                """,
                (link_id, new_src, new_tgt, new_kind, json.dumps(meta, ensure_ascii=False), created_at, now),
            )
        else:
            conn.execute(
                "UPDATE board_links SET state = 'pruned', revision = revision + 1, updated_at = ? WHERE id = ?",
                (now, link_id),
            )
            conn.execute(
                """
                INSERT INTO action_item_links (id, source_item_id, target_item_id, kind, created_at, created_by)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (link_id, new_src, new_tgt, new_kind, created_at, str(created_by or "")),
            )
        columns = ColumnsCache(conn)
        projected = _project_link_for_item(
            conn,
            columns,
            (link_id, new_src, new_tgt, new_kind, created_at, created_by),
            perspective_id,
        )
        board_lane.stage(conn, "link", link_id, {
            "kind": "association",
            "change": "link_updated",
            "itemId": perspective_id,
            "targetItemId": other_id,
            "linkId": link_id,
        })
    return projected


async def action_item_link_remove_impl(
    body: ActionItemLinkRemoveArgs,
    app_handle: "AppHandle",
) -> bool:
    link_id = str(body.id or "").strip()
    if not link_id:
        raise RuntimeError("link id cannot be empty")
    with _write_transaction() as conn:
        row = conn.execute(
            "SELECT source_item_id, target_item_id FROM action_item_links WHERE id = ?",
            (link_id,),
        ).fetchone()
        if row is not None:
            src_id, tgt_id = str(row[0]), str(row[1])
            _require_item_shape(conn, src_id)
            _require_item_shape(conn, tgt_id)
            conn.execute("DELETE FROM action_item_links WHERE id = ?", (link_id,))
        elif _board_links_table_exists(conn):
            ext_kinds = tuple(sorted(EXTENDED_LINK_KINDS))
            placeholders = ",".join("?" for _ in ext_kinds)
            erow = conn.execute(
                f"""
                SELECT from_id, to_ref FROM board_links
                WHERE id = ? AND to_type = 'item' AND state = 'active' AND kind IN ({placeholders})
                """,
                (link_id, *ext_kinds),
            ).fetchone()
            if erow is None:
                raise RuntimeError(f"ticket link not found: {link_id}")
            src_id, tgt_id = str(erow[0]), str(erow[1])
            _require_item_shape(conn, src_id)
            _require_item_shape(conn, tgt_id)
            conn.execute(
                "UPDATE board_links SET state = 'pruned', revision = revision + 1, updated_at = ? WHERE id = ?",
                (time.time(), link_id),
            )
        else:
            raise RuntimeError(f"ticket link not found: {link_id}")
        board_lane.stage(conn, "link", link_id, {
            "kind": "association",
            "change": "link_removed",
            "itemId": src_id,
            "targetItemId": tgt_id,
            "linkId": link_id,
        }, deleted=True)
    return True
