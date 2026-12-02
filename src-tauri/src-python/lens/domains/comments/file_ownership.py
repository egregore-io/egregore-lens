"""File ownership storage and resolution (T-660).

Storage rules:
- Markdown files (``.md``, ``.markdown``, ``.mdx``) store ``owner: <id>`` in YAML
  front matter as the source of truth; ``file_owners`` keeps the optional linked
  recipient metadata when the stored handle still matches front matter.
- Non-Markdown files (PDF, HTML, images, code, etc.) persist ownership in Lens
  SQLite (``file_owners``), with a bounded read-only migration fallback to an
  adjacent ``.mockup-owner`` file when no SQLite record exists yet.
"""
from __future__ import annotations

import hashlib
import os
import re
import tempfile
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from lens.bridge_events import emit_change
from lens.domains.comments.file_threads import MAX_FILE_BYTES, _read_file, project_for_path
from lens.domains.comments.subjects import absolute_path
from lens.domains.projects.action_board_rules import single_line_text
from lens.schemas import (
    CommentFileOwner,
    CommentFileOwnerGetArgs,
    CommentFileOwnerResult,
    CommentFileOwnerSetArgs,
    CommentRecipientIdentity,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

_MARKDOWN_EXTENSIONS = frozenset({".md", ".markdown", ".mdx"})
_MOCKUP_OWNER_MAX_BYTES = 4096
_OWNER_KEY_LINE = re.compile(r"^([ \t]*owner[ \t]*:[ \t]*)(.*?)([ \t]*)$", re.IGNORECASE)
_YAML_UNQUOTED_SAFE = re.compile(r"^[A-Za-z0-9._/@-]+$")


def is_markdown_path(path: str) -> bool:
    return Path(path).suffix.lower() in _MARKDOWN_EXTENSIONS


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


def _yaml_scalar(value: str) -> str:
    if _YAML_UNQUOTED_SAFE.match(value) and value.lower() not in {"null", "true", "false", "~"}:
        return value
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _split_frontmatter_lines(text: str) -> tuple[list[str], int, str] | None:
    """Return ``(lines_with_ends, closing_index, newline)`` for a leading YAML block, else None."""
    if not text.startswith("---"):
        return None
    lines = text.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        return None
    newline = "\r\n" if lines[0].endswith("\r\n") else "\n"
    for index in range(1, len(lines)):
        if lines[index].strip() == "---":
            return lines, index, newline
    return None


def read_frontmatter_owner(text: str) -> str | None:
    """Read ``owner:`` from a Markdown file's leading YAML front matter, or None."""
    parsed = _split_frontmatter_lines(text)
    if parsed is None:
        return None
    lines, end_index, _ = parsed
    for line in lines[1:end_index]:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        match = _OWNER_KEY_LINE.match(line.rstrip("\r\n"))
        if not match:
            continue
        raw_val = match.group(2).strip()
        # Strip inline YAML comment if unquoted
        if raw_val and not (raw_val.startswith('"') or raw_val.startswith("'")):
            raw_val = raw_val.split(" #", 1)[0].strip()
        if raw_val.lower() in {"", "null", "~", "(none)"}:
            return None
        return _normalize_handle(raw_val)
    return None


def write_frontmatter_owner(text: str, owner: str | None) -> str:
    """Update, insert, or remove ``owner:`` in a Markdown file's leading YAML front matter."""
    normalized = _normalize_handle(owner) if owner is not None else None
    parsed = _split_frontmatter_lines(text)
    if parsed is None:
        if normalized is None:
            return text
        newline = "\r\n" if "\r\n" in text else "\n"
        header = f"---{newline}owner: {_yaml_scalar(normalized)}{newline}---{newline}"
        if not text:
            return header
        separator = "" if text.startswith(("\n", "\r\n")) else newline
        return f"{header}{separator}{text}"

    lines, end_index, newline = parsed
    body = "".join(lines[end_index + 1:])
    fm_lines = list(lines[1:end_index])

    owner_indices = [
        idx for idx, line in enumerate(fm_lines)
        if not line.strip().startswith("#") and _OWNER_KEY_LINE.match(line.rstrip("\r\n")) is not None
    ]

    if normalized is None:
        if not owner_indices:
            return text
        kept = [line for idx, line in enumerate(fm_lines) if idx not in set(owner_indices)]
        has_content = any(line.strip() for line in kept)
        if not has_content:
            # Remove empty front-matter wrapper and at most one separating blank line.
            if body.startswith(newline):
                body = body[len(newline):]
            return body
        return f"{lines[0]}{''.join(kept)}{lines[end_index]}{body}"

    new_line = f"owner: {_yaml_scalar(normalized)}{newline}"
    if owner_indices:
        first_idx = owner_indices[0]
        match = _OWNER_KEY_LINE.match(fm_lines[first_idx].rstrip("\r\n"))
        prefix = match.group(1) if match else "owner: "
        fm_lines[first_idx] = f"{prefix}{_yaml_scalar(normalized)}{newline}"
        # Drop any duplicate owner lines if present.
        for dup_idx in reversed(owner_indices[1:]):
            fm_lines.pop(dup_idx)
    else:
        fm_lines.append(new_line)

    return f"{lines[0]}{''.join(fm_lines)}{lines[end_index]}{body}"


def _read_mockup_owner(path: str) -> str | None:
    """Bounded read-only migration fallback to an adjacent ``.mockup-owner`` file."""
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


def _owner_from_handle(handle: str, stored: CommentFileOwner | None = None) -> CommentFileOwner:
    if stored is not None and stored.id.lower() == handle.lower():
        return stored
    if handle.lower() == "earl":
        return CommentFileOwner(kind="human", id="earl", label="Earl", recipient=None)
    return CommentFileOwner(kind="agent", id=handle, label=handle, recipient=None)


def _read_stored_owner(conn: Any, path: str) -> CommentFileOwner | None:
    row = conn.execute(
        """
        SELECT owner_kind, owner_id, owner_label, project_id, recipient_kind, recipient_source, recipient_target_id
        FROM file_owners WHERE path = ?
        """,
        (path,),
    ).fetchone()
    if row is None:
        return None
    kind, owner_id, owner_label, project_id, rec_kind, rec_source, rec_target = row
    recipient = None
    if project_id and rec_kind and rec_source and rec_target:
        recipient = CommentRecipientIdentity(
            project_id=str(project_id),
            kind=str(rec_kind),
            source=str(rec_source),
            target_id=str(rec_target),
        )
    return CommentFileOwner(
        kind=str(kind),
        id=str(owner_id),
        label=str(owner_label),
        recipient=recipient,
    )


def _validate_owner_input(owner: CommentFileOwner) -> CommentFileOwner:
    if owner.kind not in ("agent", "human"):
        raise ValueError("File owner kind must be 'agent' or 'human'.")
    owner_id = _normalize_handle(single_line_text(owner.id, "owner id", max_len=128, required=True))
    if not owner_id:
        raise ValueError("File owner id cannot be empty.")
    owner_label = single_line_text(owner.label, "owner label", max_len=120, required=True)
    recipient = owner.recipient if owner.kind == "agent" else None
    if recipient is not None:
        recipient = CommentRecipientIdentity(
            project_id=single_line_text(recipient.project_id, "project_id", max_len=128, required=True),
            kind=single_line_text(recipient.kind, "recipient kind", max_len=64, required=True),
            source=single_line_text(recipient.source, "recipient source", max_len=64, required=True),
            target_id=single_line_text(recipient.target_id, "recipient target_id", max_len=256, required=True),
        )
    return CommentFileOwner(kind=owner.kind, id=owner_id, label=owner_label, recipient=recipient)


def _atomic_write_text(path: str, content: str, mode: int) -> bytes:
    encoded = content.encode("utf-8")
    if len(encoded) > MAX_FILE_BYTES:
        raise ValueError("Updated Markdown file exceeds maximum allowed size.")
    parent = os.path.dirname(path) or "."
    fd, tmp_path = tempfile.mkstemp(prefix=".lens-owner-", dir=parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
    return encoded


async def comment_file_owner_get_impl(
    body: CommentFileOwnerGetArgs, app_handle: "AppHandle",
) -> CommentFileOwnerResult:
    """wire: comments.file_owner_get"""
    from lens.domains.comments.threads import _comment_read

    path = absolute_path(body.path)
    storage_kind = "frontmatter" if is_markdown_path(path) else "record"
    with _comment_read() as conn:
        project_id = project_for_path(conn, path)
        stored = _read_stored_owner(conn, path)

    if storage_kind == "frontmatter":
        read = _read_file(path)
        if read is None:
            return CommentFileOwnerResult(
                path=path,
                storage_kind=storage_kind,
                owner=stored,
                source="record" if stored is not None else "none",
                project_id=project_id,
                content_hash=None,
            )
        _, data = read
        digest = "sha256:" + hashlib.sha256(data).hexdigest()
        text = data.decode("utf-8", errors="replace")
        fm_handle = read_frontmatter_owner(text)
        if fm_handle is not None:
            return CommentFileOwnerResult(
                path=path,
                storage_kind=storage_kind,
                owner=_owner_from_handle(fm_handle, stored),
                source="frontmatter",
                project_id=project_id,
                content_hash=digest,
            )
        return CommentFileOwnerResult(
            path=path,
            storage_kind=storage_kind,
            owner=None,
            source="none",
            project_id=project_id,
            content_hash=digest,
        )

    if stored is not None:
        return CommentFileOwnerResult(
            path=path,
            storage_kind=storage_kind,
            owner=stored,
            source="record",
            project_id=project_id,
            content_hash=None,
        )
    migrated = _read_mockup_owner(path)
    if migrated is not None:
        return CommentFileOwnerResult(
            path=path,
            storage_kind=storage_kind,
            owner=_owner_from_handle(migrated),
            source="mockup_owner",
            project_id=project_id,
            content_hash=None,
        )
    return CommentFileOwnerResult(
        path=path,
        storage_kind=storage_kind,
        owner=None,
        source="none",
        project_id=project_id,
        content_hash=None,
    )


async def comment_file_owner_set_impl(
    body: CommentFileOwnerSetArgs, app_handle: "AppHandle",
) -> CommentFileOwnerResult:
    """wire: comments.file_owner_set"""
    from lens.domains.comments.threads import _CHANGE_CHANNEL, _comment_write

    path = absolute_path(body.path)
    owner = _validate_owner_input(body.owner) if body.owner is not None else None
    storage_kind = "frontmatter" if is_markdown_path(path) else "record"
    new_digest: str | None = None
    now = time.time()

    if storage_kind == "frontmatter":
        if os.path.islink(path):
            raise ValueError("Cannot update Markdown front matter through a symbolic link.")
        read = _read_file(path)
        if read is None:
            raise ValueError("Cannot update Markdown front matter: file is missing, unreadable, or too large.")
        stat, data = read
        if b"\x00" in data:
            raise ValueError("Cannot update front matter on a binary file.")
        current_digest = "sha256:" + hashlib.sha256(data).hexdigest()
        if body.expected_content_hash is not None and body.expected_content_hash != current_digest:
            raise ValueError("File changed on disk before owner could be saved. Reload and try again.")
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError("Cannot update front matter on a non-UTF-8 file.") from exc
        updated = write_frontmatter_owner(text, owner.id if owner is not None else None)
        if updated != text:
            written = _atomic_write_text(path, updated, stat.st_mode & 0o7777)
            new_digest = "sha256:" + hashlib.sha256(written).hexdigest()
        else:
            new_digest = current_digest

    with _comment_write() as conn:
        project_id = project_for_path(conn, path)
        if owner is None:
            conn.execute("DELETE FROM file_owners WHERE path = ?", (path,))
        else:
            rec = owner.recipient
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
                    rec.kind if rec else None,
                    rec.source if rec else None,
                    rec.target_id if rec else None,
                    now,
                ),
            )

    emit_change(app_handle, _CHANGE_CHANNEL, {
        "threadId": None,
        "subjectKind": "file",
        "subjectKey": path,
        "change": "file_owner_changed",
    })
    source = (
        "none"
        if owner is None
        else ("frontmatter" if storage_kind == "frontmatter" else "record")
    )
    return CommentFileOwnerResult(
        path=path,
        storage_kind=storage_kind,
        owner=owner,
        source=source,
        project_id=project_id,
        content_hash=new_digest,
    )
