"""Project-owned cover and icon image assets stored on disk, never in metadata."""
from __future__ import annotations

import base64
import binascii
import hashlib
import logging
import os
import re
import stat
import threading
import time
import uuid
import xml.etree.ElementTree as ET
from contextlib import closing
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

_SLOT_LOCKS_GUARD = threading.Lock()
_SLOT_LOCKS: dict[tuple[str, str], threading.RLock] = {}


def _slot_lock(project_id: str, slot: str) -> threading.RLock:
    key = (project_id, slot)
    with _SLOT_LOCKS_GUARD:
        lock = _SLOT_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _SLOT_LOCKS[key] = lock
        return lock

from lens.bridge_events import emit_change
from lens.domains.projects._helpers import (
    _PROJECT_FIELDS,
    _json_object,
    _json_object_text,
    _project_from_row,
    _project_internal_workspace_dir,
    _validate_project_id,
)
from lens.schemas import (
    ClearProjectAssetArgs,
    Project,
    ProjectAssetData,
    ReadProjectAssetArgs,
    SaveProjectAssetArgs,
    SaveProjectAssetResult,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

ProjectAssetSlot = Literal["cover", "icon"]

MAX_COVER_BYTES = 2 * 1024 * 1024
MAX_ICON_BYTES = 256 * 1024

_SLOT_LIMITS: dict[str, int] = {
    "cover": MAX_COVER_BYTES,
    "icon": MAX_ICON_BYTES,
}
_SLOT_META_KEYS: dict[str, str] = {
    "cover": "customCover",
    "icon": "customIcon",
}
_MIME_TO_EXT: dict[str, str] = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/svg+xml": "svg",
}
_SAFE_ASSET_FILENAME_RE = re.compile(r"^(?:cover|icon)-[a-f0-9]{12}\.(?:png|jpg|webp|svg)$")

_SVG_DISALLOWED_TAGS = frozenset({
    "script",
    "foreignobject",
    "iframe",
    "object",
    "embed",
    "applet",
    "meta",
    "link",
    "base",
    "audio",
    "video",
    "canvas",
    "handler",
    "listener",
    "image",
})
_SVG_DOCTYPE_OR_ENTITY_RE = re.compile(r"<!\s*(?:doctype|entity)\b", re.IGNORECASE)
_SVG_PROCESSING_IMPORT_RE = re.compile(r"<\?\s*xml-stylesheet\b", re.IGNORECASE)
_SVG_DANGEROUS_SCHEME_RE = re.compile(
    r"(?:javascript|vbscript|data|file)\s*:|https?\s*:|//",
    re.IGNORECASE,
)
_SVG_LOCAL_FRAGMENT_RE = re.compile(r"^#[A-Za-z_][A-Za-z0-9_.:-]*$")
_CSS_URL_RE = re.compile(r"url\(\s*([^)]*?)\s*\)", re.IGNORECASE)
_CSS_IMPORT_RE = re.compile(r"@import\b", re.IGNORECASE)
_CSS_EXPRESSION_RE = re.compile(r"expression\s*\(", re.IGNORECASE)


def _local_name(tag_or_attr: str) -> str:
    if "}" in tag_or_attr:
        tag_or_attr = tag_or_attr.rsplit("}", 1)[1]
    if ":" in tag_or_attr:
        tag_or_attr = tag_or_attr.rsplit(":", 1)[1]
    return tag_or_attr.strip().lower()


def _validate_css_urls(text: str) -> None:
    if _CSS_IMPORT_RE.search(text) or _CSS_EXPRESSION_RE.search(text):
        raise RuntimeError("This SVG references external styles or scripts and cannot be used.")
    if _SVG_DANGEROUS_SCHEME_RE.search(text):
        raise RuntimeError("This SVG references external files or addresses and cannot be used.")
    for match in _CSS_URL_RE.finditer(text):
        inner = match.group(1).strip().strip("\"'").strip()
        if not _SVG_LOCAL_FRAGMENT_RE.match(inner):
            raise RuntimeError("This SVG references external files or addresses and cannot be used.")


def _validate_svg_bytes(raw: bytes) -> None:
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise RuntimeError("This SVG file is not valid UTF-8.") from exc

    stripped = text.lstrip("\ufeff \t\r\n")
    if _SVG_DOCTYPE_OR_ENTITY_RE.search(stripped) or _SVG_PROCESSING_IMPORT_RE.search(stripped):
        raise RuntimeError("This SVG contains disallowed declarations and cannot be used.")

    try:
        root = ET.fromstring(stripped)
    except ET.ParseError as exc:
        raise RuntimeError("This SVG file could not be read.") from exc

    if _local_name(root.tag) != "svg":
        raise RuntimeError("This file is not a valid SVG image.")

    for elem in root.iter():
        tag = _local_name(elem.tag)
        if tag in _SVG_DISALLOWED_TAGS:
            raise RuntimeError("This SVG contains active or embedded elements and cannot be used.")

        if tag == "style" and elem.text:
            _validate_css_urls(elem.text)

        if tag in ("animate", "set", "animatetransform", "animatemotion"):
            attr_target = str(elem.attrib.get("attributeName") or "").strip().lower()
            if attr_target in ("href", "xlink:href", "src") or attr_target.startswith("on"):
                raise RuntimeError("This SVG contains active animation attributes and cannot be used.")

        for attr_name, attr_val in elem.attrib.items():
            local = _local_name(attr_name)
            val = str(attr_val or "").strip()
            if local.startswith("on"):
                raise RuntimeError("This SVG contains event attributes and cannot be used.")
            if local == "href":
                if val and not _SVG_LOCAL_FRAGMENT_RE.match(val):
                    raise RuntimeError("This SVG references external files or addresses and cannot be used.")
                continue
            if local == "src":
                raise RuntimeError("This SVG references external files or addresses and cannot be used.")
            if _SVG_DANGEROUS_SCHEME_RE.search(val):
                raise RuntimeError("This SVG references external files or addresses and cannot be used.")
            if "url(" in val.lower() or "@import" in val.lower() or "expression(" in val.lower():
                _validate_css_urls(val)


def _sniff_and_validate_asset(raw: bytes, slot: str) -> tuple[str, str]:
    limit = _SLOT_LIMITS[slot]
    if not raw:
        raise RuntimeError("The image file is empty.")
    if len(raw) > limit:
        label = "2 MB" if slot == "cover" else "256 KB"
        raise RuntimeError(f"This image is too large (maximum {label}).")

    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", "png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", "jpg"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp", "webp"

    try:
        head = raw[:512].decode("utf-8", errors="strict").lstrip("\ufeff \t\r\n").lower()
    except UnicodeDecodeError:
        head = ""
    if head.startswith("<svg") or (head.startswith("<?xml") and "<svg" in raw[:4096].decode("utf-8", errors="ignore").lower()):
        _validate_svg_bytes(raw)
        return "image/svg+xml", "svg"

    raise RuntimeError("Use a PNG, JPEG, WebP, or SVG image.")


def _decode_asset_base64(data_base64: str, slot: str) -> bytes:
    cleaned = str(data_base64 or "").strip()
    if "," in cleaned and cleaned.lower().startswith("data:"):
        cleaned = cleaned.split(",", 1)[1].strip()
    if not cleaned:
        raise RuntimeError("The image file is empty.")
    limit = _SLOT_LIMITS[slot]
    # Base64 expands 3 bytes to 4 characters; reject oversized payloads before decoding.
    max_b64_chars = ((limit + 2) // 3) * 4 + 256
    if len(cleaned) > max_b64_chars:
        label = "2 MB" if slot == "cover" else "256 KB"
        raise RuntimeError(f"This image is too large (maximum {label}).")
    try:
        return base64.b64decode(cleaned, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise RuntimeError("The image data could not be decoded.") from exc


def _assets_dir(project_id: str) -> Path:
    root = _project_internal_workspace_dir(project_id).resolve(strict=False)
    assets = root / "assets"
    return assets


def _ensure_assets_dir(project_id: str) -> Path:
    root = _project_internal_workspace_dir(project_id)
    root.mkdir(parents=True, exist_ok=True)
    assets = root / "assets"
    if assets.is_symlink():
        raise RuntimeError("Project assets folder cannot be a symlink.")
    assets.mkdir(parents=True, exist_ok=True)
    return assets


def _safe_read_asset_file(assets_dir: Path, filename: str, slot: str, expected_sha256: str) -> bytes | None:
    if not _SAFE_ASSET_FILENAME_RE.match(filename) or not filename.startswith(f"{slot}-"):
        return None
    if assets_dir.is_symlink() or not assets_dir.is_dir():
        return None
    resolved_root = assets_dir.resolve(strict=True)
    target = assets_dir / filename
    if target.is_symlink():
        return None
    try:
        resolved_target = target.resolve(strict=True)
    except FileNotFoundError:
        return None
    if resolved_target.parent != resolved_root:
        return None

    limit = _SLOT_LIMITS[slot]
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(resolved_target), flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0 or st.st_size > limit:
            return None
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                return None
            chunks.append(chunk)
        raw = b"".join(chunks)
    finally:
        os.close(fd)

    if expected_sha256 and hashlib.sha256(raw).hexdigest() != expected_sha256:
        return None
    return raw


def _live_slot_filename(project_id: str, slot: str) -> str | None:
    meta_key = _SLOT_META_KEYS[slot]
    with closing(_connect_ui_cache_db()) as conn:
        row = conn.execute(
            "SELECT metadata_json FROM projects WHERE id = ?",
            (project_id,),
        ).fetchone()
    if row is None:
        return None
    meta = _json_object(row[0])
    ref = meta.get(meta_key)
    if not isinstance(ref, dict):
        return None
    name = str(ref.get("file") or "").strip()
    return name or None


def _remove_old_slot_files(assets_dir: Path, slot: str, keep_filename: str | None) -> None:
    if not assets_dir.is_dir() or assets_dir.is_symlink():
        return
    prefix = f"{slot}-"
    for child in assets_dir.iterdir():
        if child.name == keep_filename:
            continue
        if child.name.startswith(prefix) and _SAFE_ASSET_FILENAME_RE.match(child.name):
            try:
                child.unlink()
            except OSError:
                logger.debug("[projects] could not remove old asset %s", child)


async def save_project_asset_impl(
    body: SaveProjectAssetArgs,
    app_handle: "AppHandle",
) -> SaveProjectAssetResult:
    project_id = _validate_project_id(body.project_id)
    slot = body.slot
    meta_key = _SLOT_META_KEYS[slot]

    raw = _decode_asset_base64(body.data_base64, slot)
    mime, ext = _sniff_and_validate_asset(raw, slot)
    digest = hashlib.sha256(raw).hexdigest()
    filename = f"{slot}-{digest[:12]}.{ext}"

    with _slot_lock(project_id, slot):
        # Verify the project and fencing expectations before writing anything to disk.
        with closing(_connect_ui_cache_db()) as conn:
            row = conn.execute(
                "SELECT metadata_json, status_revision FROM projects WHERE id = ?",
                (project_id,),
            ).fetchone()
            if row is None:
                raise RuntimeError(f"project not found: {project_id}")
            current_meta = _json_object(row[0])
            current_rev = int(row[1] or 0)
            if body.expected_metadata is not None and _json_object_text(current_meta) != _json_object_text(body.expected_metadata):
                raise RuntimeError("The project settings changed. Reopen them before saving.")
            if body.expected_status_revision is not None and current_rev != body.expected_status_revision:
                raise RuntimeError("The project status changed. Review its current status and try again.")

        assets_dir = _ensure_assets_dir(project_id)
        target = assets_dir / filename
        tmp_path = assets_dir / f".{slot}.{uuid.uuid4().hex}.tmp"
        wrote_new_file = not target.exists()
        if wrote_new_file:
            try:
                with open(tmp_path, "wb") as handle:
                    handle.write(raw)
                os.replace(tmp_path, target)
            except Exception:
                try:
                    if tmp_path.exists():
                        tmp_path.unlink()
                except OSError:
                    pass
                raise

        ref = {"file": filename, "mime": mime, "sha256": digest}
        now = time.time()
        try:
            with closing(_connect_ui_cache_db()) as conn, conn:
                current_row = conn.execute(
                    "SELECT metadata_json, status_revision FROM projects WHERE id = ?",
                    (project_id,),
                ).fetchone()
                if current_row is None:
                    raise RuntimeError(f"project not found: {project_id}")
                current_raw_meta = current_row[0]
                current_meta = _json_object(current_raw_meta)
                current_rev = int(current_row[1] or 0)
                if body.expected_metadata is not None and _json_object_text(current_meta) != _json_object_text(body.expected_metadata):
                    raise RuntimeError("The project settings changed. Reopen them before saving.")
                if body.expected_status_revision is not None and current_rev != body.expected_status_revision:
                    raise RuntimeError("The project status changed. Review its current status and try again.")

                next_meta = dict(current_meta)
                next_meta[meta_key] = ref
                where = "id = ? AND metadata_json IS ?"
                values: list[Any] = [now, _json_object_text(next_meta), project_id, current_raw_meta]
                if body.expected_status_revision is not None:
                    where += " AND status_revision = ?"
                    values.append(body.expected_status_revision)
                updated_row = conn.execute(
                    f"UPDATE projects SET updated_at = ?, metadata_json = ? WHERE {where} RETURNING {_PROJECT_FIELDS}",
                    values,
                ).fetchone()
                if updated_row is None:
                    raise RuntimeError("The project settings changed. Reopen them before saving.")
                updated = _project_from_row(updated_row)
        except Exception:
            if wrote_new_file and _live_slot_filename(project_id, slot) != filename:
                try:
                    target.unlink()
                except OSError:
                    pass
            raise

        # Re-read live metadata under the slot lock so a delayed cleanup can never delete a newer asset.
        _remove_old_slot_files(assets_dir, slot, _live_slot_filename(project_id, slot))

    emit_change(app_handle, "projects_changed", {"id": project_id, "updated": True})
    data_url = f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"
    return SaveProjectAssetResult(
        project=updated,
        asset=ProjectAssetData(slot=slot, file=filename, mime=mime, sha256=digest, data_url=data_url),
    )


async def read_project_asset_impl(
    body: ReadProjectAssetArgs,
    app_handle: "AppHandle",
) -> ProjectAssetData | None:
    del app_handle
    project_id = _validate_project_id(body.project_id)
    slot = body.slot
    meta_key = _SLOT_META_KEYS[slot]

    with closing(_connect_ui_cache_db()) as conn:
        row = conn.execute("SELECT metadata_json FROM projects WHERE id = ?", (project_id,)).fetchone()
        if row is None:
            return None
        meta = _json_object(row[0])

    ref = meta.get(meta_key)
    if not isinstance(ref, dict):
        return None
    filename = str(ref.get("file") or "").strip()
    expected_sha = str(ref.get("sha256") or "").strip().lower()
    if not filename or not expected_sha:
        return None

    assets_dir = _assets_dir(project_id)
    raw = _safe_read_asset_file(assets_dir, filename, slot, expected_sha)
    if raw is None:
        return None
    try:
        mime, _ = _sniff_and_validate_asset(raw, slot)
    except RuntimeError:
        return None
    data_url = f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"
    return ProjectAssetData(slot=slot, file=filename, mime=mime, sha256=expected_sha, data_url=data_url)


async def clear_project_asset_impl(
    body: ClearProjectAssetArgs,
    app_handle: "AppHandle",
) -> Project:
    project_id = _validate_project_id(body.project_id)
    slot = body.slot
    meta_key = _SLOT_META_KEYS[slot]
    now = time.time()

    with _slot_lock(project_id, slot):
        with closing(_connect_ui_cache_db()) as conn, conn:
            current_row = conn.execute(
                "SELECT metadata_json, status_revision FROM projects WHERE id = ?",
                (project_id,),
            ).fetchone()
            if current_row is None:
                raise RuntimeError(f"project not found: {project_id}")
            current_raw_meta = current_row[0]
            current_meta = _json_object(current_raw_meta)
            current_rev = int(current_row[1] or 0)
            if body.expected_metadata is not None and _json_object_text(current_meta) != _json_object_text(body.expected_metadata):
                raise RuntimeError("The project settings changed. Reopen them before saving.")
            if body.expected_status_revision is not None and current_rev != body.expected_status_revision:
                raise RuntimeError("The project status changed. Review its current status and try again.")

            next_meta = dict(current_meta)
            next_meta.pop(meta_key, None)
            where = "id = ? AND metadata_json IS ?"
            values: list[Any] = [now, _json_object_text(next_meta), project_id, current_raw_meta]
            if body.expected_status_revision is not None:
                where += " AND status_revision = ?"
                values.append(body.expected_status_revision)
            updated_row = conn.execute(
                f"UPDATE projects SET updated_at = ?, metadata_json = ? WHERE {where} RETURNING {_PROJECT_FIELDS}",
                values,
            ).fetchone()
            if updated_row is None:
                raise RuntimeError("The project settings changed. Reopen them before saving.")
            updated = _project_from_row(updated_row)

        _remove_old_slot_files(_assets_dir(project_id), slot, _live_slot_filename(project_id, slot))

    emit_change(app_handle, "projects_changed", {"id": project_id, "updated": True})
    return updated
