"""Ticket associations: linked documents, ticket-to-ticket links, derived blocked
state, and safe document_id-scoped image thumbnail reading.

Tables live in the Action Board SQLite store (``action_item_documents`` and
``action_item_links``). ``project_resource_relations`` is untouched.
"""
from __future__ import annotations

import base64
import json
import os
import stat
import time
import uuid
from pathlib import Path
from typing import Any, TYPE_CHECKING
from urllib.parse import urlparse

from lens.bridge_events import emit_change
from lens.domains.projects.action_board_rules import has_control_character
from lens.domains.projects.action_column_rules import ColumnsCache, item_scope
from lens.domains.projects.action_items import _read_connection, _snapshot, _write_transaction, task_ref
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

CANONICAL_LINK_KINDS = ("relates_to", "blocks", "duplicates", "causes")

INVERSE_LINK_KIND: dict[str, str] = {
    "relates_to": "relates_to",
    "blocks": "blocked_by",
    "blocked_by": "blocks",
    "duplicates": "duplicated_by",
    "duplicated_by": "duplicates",
    "causes": "caused_by",
    "caused_by": "causes",
}

ALL_LINK_KINDS = frozenset(INVERSE_LINK_KIND.keys())
TERMINAL_COLUMN_KINDS = frozenset(("done", "dropped"))

_KIND_SORT_ORDER: dict[str, int] = {
    "blocked_by": 1,
    "blocks": 2,
    "causes": 3,
    "caused_by": 4,
    "duplicates": 5,
    "duplicated_by": 6,
    "relates_to": 7,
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
        raise RuntimeError("a ticket cannot be linked to itself")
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


def _require_item_exists(conn: Any, item_id: str) -> None:
    if conn.execute("SELECT 1 FROM action_items WHERE id = ?", (item_id,)).fetchone() is None:
        raise RuntimeError(f"action item not found: {item_id}")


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
    return row is not None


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


def delete_item_associations(conn: Any, item_id: str) -> None:
    """Remove all document and ticket links referencing ``item_id`` inside the caller's tx."""
    conn.execute("DELETE FROM action_item_documents WHERE item_id = ?", (item_id,))
    conn.execute(
        "DELETE FROM action_item_links WHERE source_item_id = ? OR target_item_id = ?",
        (item_id, item_id),
    )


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

    link_rows = conn.execute(
        "SELECT source_item_id, target_item_id, kind FROM action_item_links"
    ).fetchall()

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


async def action_item_associations_list_impl(
    body: ActionItemAssociationsListArgs,
    app_handle: "AppHandle",
) -> ActionItemAssociationsResult:
    item_id = str(body.item_id or "").strip()
    if not item_id:
        raise RuntimeError("item_id cannot be empty")
    with _read_connection() as conn, _snapshot(conn):
        _require_item_exists(conn, item_id)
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

        link_rows = conn.execute(
            """
            SELECT id, source_item_id, target_item_id, kind, created_at, created_by
            FROM action_item_links
            WHERE source_item_id = ? OR target_item_id = ?
            ORDER BY created_at ASC, id ASC
            """,
            (item_id, item_id),
        ).fetchall()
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


async def action_item_document_add_impl(
    body: ActionItemDocumentAddArgs,
    app_handle: "AppHandle",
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
        _require_item_exists(conn, item_id)
        if (
            conn.execute(
                "SELECT 1 FROM action_item_documents WHERE item_id = ? AND target = ?",
                (item_id, target),
            ).fetchone()
            is not None
        ):
            raise RuntimeError(f"document is already linked to this ticket: {target}")
        conn.execute(
            """
            INSERT INTO action_item_documents (id, item_id, kind, target, label, created_at, created_by)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (doc_id, item_id, kind, target, label, now, created_by),
        )
        doc = _document_model((doc_id, item_id, kind, target, label, now, created_by))
    emit_change(
        app_handle,
        "action_items_changed",
        {"kind": "association", "change": "document_added", "itemId": item_id, "documentId": doc_id},
    )
    return doc


async def action_item_document_remove_impl(
    body: ActionItemDocumentRemoveArgs,
    app_handle: "AppHandle",
) -> bool:
    doc_id = str(body.id or "").strip()
    if not doc_id:
        raise RuntimeError("document id cannot be empty")
    with _write_transaction() as conn:
        row = conn.execute(
            "SELECT item_id FROM action_item_documents WHERE id = ?",
            (doc_id,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"linked document not found: {doc_id}")
        item_id = str(row[0])
        conn.execute("DELETE FROM action_item_documents WHERE id = ?", (doc_id,))
    emit_change(
        app_handle,
        "action_items_changed",
        {"kind": "association", "change": "document_removed", "itemId": item_id, "documentId": doc_id},
    )
    return True


async def action_item_document_read_image_impl(
    body: ActionItemDocumentReadImageArgs,
    app_handle: "AppHandle",
) -> ActionItemDocumentImageResult:
    """Safely read a linked image document by ``document_id`` only.

    The renderer never supplies a filesystem path. The server looks up the
    linked row in ``action_item_documents``, verifies its ticket still exists,
    validates an allowlisted image extension, refuses dotfiles and non-regular
    files, enforces ``MAX_IMAGE_BYTES``, and returns a ``data:<mime>;base64,...``
    URL.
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
        _require_item_exists(conn, item_id)

    if kind != "file":
        raise RuntimeError("image preview is only available for local file documents")
    if not os.path.isabs(target):
        raise RuntimeError("linked file target is not an absolute path")

    path = Path(target)
    if path.name.startswith("."):
        raise RuntimeError("refusing to read dotfile image")
    mime = IMAGE_MIME_BY_EXT.get(path.suffix.lower())
    if mime is None:
        raise RuntimeError(f"linked file is not an image: {path.name}")

    try:
        st = os.stat(path)
    except FileNotFoundError as exc:
        raise RuntimeError(f"linked image file is missing: {path.name}") from exc
    except OSError as exc:
        raise RuntimeError(f"cannot access linked image file: {exc}") from exc

    if not stat.S_ISREG(st.st_mode):
        raise RuntimeError("linked image target is not a regular file")
    if st.st_size > MAX_IMAGE_BYTES:
        raise RuntimeError(f"linked image exceeds {MAX_IMAGE_BYTES // (1024 * 1024)} MiB limit")

    data = path.read_bytes()
    if len(data) > MAX_IMAGE_BYTES:
        raise RuntimeError(f"linked image exceeds {MAX_IMAGE_BYTES // (1024 * 1024)} MiB limit")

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
) -> ActionItemLink:
    perspective_id = str(body.source_item_id or "").strip()
    stored_src, stored_tgt, stored_kind = canonicalize_link(
        body.source_item_id, body.target_item_id, body.kind
    )
    created_by = _clean_actor(body.created_by)
    link_id = f"lnk_{uuid.uuid4().hex[:12]}"
    now = time.time()
    with _write_transaction() as conn:
        _require_item_exists(conn, stored_src)
        _require_item_exists(conn, stored_tgt)
        if _link_pair_exists(conn, stored_src, stored_tgt):
            raise RuntimeError("these two tickets are already linked")
        conn.execute(
            """
            INSERT INTO action_item_links (id, source_item_id, target_item_id, kind, created_at, created_by)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (link_id, stored_src, stored_tgt, stored_kind, now, created_by),
        )
        columns = ColumnsCache(conn)
        projected = _project_link_for_item(
            conn,
            columns,
            (link_id, stored_src, stored_tgt, stored_kind, now, created_by),
            perspective_id,
        )
    emit_change(
        app_handle,
        "action_items_changed",
        {
            "kind": "association",
            "change": "link_added",
            "itemId": perspective_id,
            "targetItemId": projected.target_item_id,
            "linkId": link_id,
        },
    )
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
        row = conn.execute(
            """
            SELECT id, source_item_id, target_item_id, kind, created_at, created_by
            FROM action_item_links
            WHERE id = ?
            """,
            (link_id,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"ticket link not found: {link_id}")
        _, old_src, old_tgt, _old_kind, created_at, created_by = row
        old_src_s, old_tgt_s = str(old_src), str(old_tgt)
        perspective_id = str(body.item_id or "").strip() or old_src_s
        if perspective_id == old_src_s:
            other_id = old_tgt_s
        elif perspective_id == old_tgt_s:
            other_id = old_src_s
        else:
            raise RuntimeError(f"link {link_id} does not belong to action item {perspective_id}")

        new_src, new_tgt, new_kind = canonicalize_link(perspective_id, other_id, body.kind)
        conn.execute(
            """
            UPDATE action_item_links
            SET source_item_id = ?, target_item_id = ?, kind = ?
            WHERE id = ?
            """,
            (new_src, new_tgt, new_kind, link_id),
        )
        columns = ColumnsCache(conn)
        projected = _project_link_for_item(
            conn,
            columns,
            (link_id, new_src, new_tgt, new_kind, created_at, created_by),
            perspective_id,
        )
    emit_change(
        app_handle,
        "action_items_changed",
        {
            "kind": "association",
            "change": "link_updated",
            "itemId": perspective_id,
            "targetItemId": other_id,
            "linkId": link_id,
        },
    )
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
        if row is None:
            raise RuntimeError(f"ticket link not found: {link_id}")
        src_id, tgt_id = str(row[0]), str(row[1])
        conn.execute("DELETE FROM action_item_links WHERE id = ?", (link_id,))
    emit_change(
        app_handle,
        "action_items_changed",
        {
            "kind": "association",
            "change": "link_removed",
            "itemId": src_id,
            "targetItemId": tgt_id,
            "linkId": link_id,
        },
    )
    return True
