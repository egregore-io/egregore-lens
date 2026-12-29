"""``lens.slides`` Python plugin backend — ``register(host)``.

Registers 5 commands in the ``slides`` namespace:
- ``slides.status``
- ``slides.inspect``
- ``slides.apply_ops``
- ``slides.validate``
- ``slides.close_session``

Security invariants:
- Read-mode inspection NEVER mutates or opens the user's original ``.pptx`` in
  ``officecli`` (because ``officecli close`` rewrites the file on disk). Instead
  it copies the verified workspace file bytes into a private 0o600 scratch file,
  inspects that copy, shuts down the resident, and deletes the scratch file.
- Edit-mode operations (``apply_ops``, ``validate``, ``close_session``) operate
  STRICTLY on a host-owned active staging file verified via
  ``file_edit.verify_binary_staged_path(grant_id, staged_path)``. The original
  workspace ``.pptx`` is untouched until confirmed ``workspace.save_staged_binary_file_edit``.
- Undo/Redo uses bounded byte-exact snapshots stored inside the grant's private
  host-owned staging directory (automatically cleaned up on save or discard).
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import stat
import tempfile
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from lens.appspace import resolve_lens_data_home
from lens.bridge_defaults import DEFAULT_STARTING_CWD
from lens.domains.workspace import file_edit
from lens.domains.workspace.files import _open_regular_file, _workspace_file_metadata
from lens.platform_support import private_file_mode
from lens.plugin import BackendHost, PluginCommandError

from lens_slides.text_edits import set_text
from lens_slides.officecli import (
    OfficeCliError,
    close_officecli_session,
    format_length_pt,
    get_officecli_status,
    inspect_pptx_file,
    presentation_node,
    require_supported_version,
    resolve_officecli_path,
    run_officecli_json,
    validate_pptx_file,
)

logger = logging.getLogger(__name__)

MAX_SLIDES_EDIT_BYTES = file_edit.MAX_BINARY_EDIT_BYTES
MAX_IMAGE_INSERT_BYTES = 25 * 1024 * 1024
MAX_UNDO_STEPS = 35

_ALLOWED_DECK_EXTENSIONS = frozenset({".pptx", ".ppt"})
_ALLOWED_IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"})
_ALLOWED_SHAPES = frozenset({
    "rect",
    "roundRect",
    "ellipse",
    "triangle",
    "diamond",
    "parallelogram",
    "rightArrow",
    "star5",
})
_ALLOWED_ALIGNS = frozenset({"left", "center", "right", "justify"})
_HEX_COLOR_RE = re.compile(r"^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")
_DATA_PATH_RE = re.compile(
    r"^/slide\[\d+\](?:/(?:shape|picture|group|table|connector|placeholder)(?:\[@id=\d+\]|\[\d+\])|/notes)?$"
)
_O_BINARY = getattr(os, "O_BINARY", 0)
_O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_O_CLOEXEC = getattr(os, "O_CLOEXEC", 0)


# --- Wire schemas --------------------------------------------------------------


class SlidesStatusArgs(BaseModel):
    pass


class SlidesStatusResult(BaseModel):
    available: bool
    version: str | None = None
    path: str | None = None


class SlideElementModel(BaseModel):
    dataPath: str
    kind: str
    name: str = ""
    text: str = ""
    x: float | None = None
    y: float | None = None
    width: float | None = None
    height: float | None = None
    fontSizePt: float | None = None
    bold: bool | None = None
    italic: bool | None = None
    align: str | None = None
    color: str | None = None
    geometry: str | None = None
    editable: bool = True


class SlideModel(BaseModel):
    index: int
    title: str = ""
    layout: str = ""
    notes: str = ""
    html: str = ""
    htmlComplete: bool = True
    htmlOmittedImages: int = 0
    htmlOmittedReasons: list[str] = Field(default_factory=list)
    htmlTruncated: bool = False
    elements: list[SlideElementModel] = Field(default_factory=list)


class SlidesInspectArgs(BaseModel):
    path: str
    cwd: str | None = None
    grant_id: str | None = None
    staged_path: str | None = None
    visit_id: str | None = None


class SlidesInspectResult(BaseModel):
    path: str
    extension: str
    sizeBytes: int
    legacyPpt: bool = False
    oversize: bool = False
    officecliAvailable: bool = False
    officecliVersion: str | None = None
    widthPt: float = 960.0
    heightPt: float = 540.0
    widthPx: int = 1280
    heightPx: int = 720
    aspectRatio: str = "16:9"
    slideCount: int = 0
    slides: list[SlideModel] = Field(default_factory=list)
    canUndo: bool = False
    canRedo: bool = False
    undoDepth: int = 0
    redoDepth: int = 0
    error: str | None = None


class SlidesApplyOpsArgs(BaseModel):
    grant_id: str
    staged_path: str
    ops: list[dict[str, Any]] = Field(default_factory=list)


class SlidesApplyOpsResult(BaseModel):
    stagedPath: str
    applied: int
    widthPt: float = 960.0
    heightPt: float = 540.0
    widthPx: int = 1280
    heightPx: int = 720
    aspectRatio: str = "16:9"
    slideCount: int = 0
    slides: list[SlideModel] = Field(default_factory=list)
    canUndo: bool = False
    canRedo: bool = False
    undoDepth: int = 0
    redoDepth: int = 0


class SlidesValidateArgs(BaseModel):
    grant_id: str
    staged_path: str


class SlidesValidateResult(BaseModel):
    valid: bool
    errors: list[str] = Field(default_factory=list)


class SlidesCloseSessionArgs(BaseModel):
    grant_id: str
    staged_path: str


class SlidesCloseSessionResult(BaseModel):
    closed: bool


# --- Per-grant bounded snapshot history (lives inside grant's staging_dir) -----


@dataclass
class _GrantHistory:
    undo_stack: list[Path] = field(default_factory=list)
    redo_stack: list[Path] = field(default_factory=list)
    seq: int = 0
    unknown_stage_reason: str | None = None
    last_good_snap: Path | None = None


_HISTORY_LOCK = threading.RLock()
_HISTORIES: dict[str, _GrantHistory] = {}


def _get_history(grant_id: str) -> _GrantHistory:
    with _HISTORY_LOCK:
        hist = _HISTORIES.get(grant_id)
        if hist is None:
            hist = _GrantHistory()
            _HISTORIES[grant_id] = hist
        return hist


def _unknown_stage_reason_for(grant_id: str) -> str | None:
    with _HISTORY_LOCK:
        hist = _HISTORIES.get(grant_id)
        if hist is not None and hist.unknown_stage_reason:
            return hist.unknown_stage_reason
    return file_edit.get_binary_edit_grant_taint(grant_id)


def _taint_unknown_stage(grant_id: str, reason: str) -> None:
    hist = _get_history(grant_id)
    with _HISTORY_LOCK:
        hist.unknown_stage_reason = reason
    file_edit.taint_binary_edit_grant(grant_id, reason)


def _clear_history_state(grant_id: str) -> None:
    with _HISTORY_LOCK:
        _HISTORIES.pop(grant_id, None)


def _unlink_quiet(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _read_regular_bytes(path: Path, max_bytes: int) -> bytes:
    fd = os.open(str(path), os.O_RDONLY | _O_BINARY | _O_NOFOLLOW | _O_CLOEXEC)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise PermissionError("Target is not a regular file.")
        if st.st_size > max_bytes:
            raise ValueError("File exceeds maximum allowed size.")
        chunks: list[bytes] = []
        remaining = max_bytes + 1
        while remaining > 0:
            chunk = os.read(fd, min(remaining, 1024 * 1024))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b"".join(chunks)
        if len(data) > max_bytes:
            raise ValueError("File exceeds maximum allowed size.")
        return data
    finally:
        os.close(fd)


def _write_private_file(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    fd = os.open(
        str(path),
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | _O_BINARY | _O_NOFOLLOW | _O_CLOEXEC,
        0o600,
    )
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise OSError("Short write while writing snapshot file.")
            view = view[written:]
        private_file_mode(fd)
        os.fsync(fd)
    finally:
        os.close(fd)


def _atomic_write_private_file(path: Path, data: bytes) -> None:
    """Atomically write ``data`` to ``path`` (0o600) via temp file + fsync + os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, 0o700)
    except OSError:
        pass
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{path.stem}-",
        suffix=path.suffix or ".tmp",
        dir=str(path.parent),
    )
    closed = False
    replaced = False
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise OSError("Short write while writing snapshot file.")
            view = view[written:]
        private_file_mode(fd)
        os.fsync(fd)
        closed = True
        os.close(fd)
        os.replace(tmp_name, str(path))
        replaced = True
        if os.name == "nt":
            return  # Windows cannot fsync a directory via os.open.
        dir_fd = os.open(
            str(path.parent),
            os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | _O_CLOEXEC,
        )
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        if not closed:
            try:
                os.close(fd)
            except OSError:
                pass
        if not replaced:
            _unlink_quiet(Path(tmp_name))


def _replace_staged_atomically(grant_id: str, staged_path: Path, data: bytes) -> None:
    """Replace ``staged_path`` atomically via host helper (never truncates in place)."""
    file_edit.atomic_replace_binary_staged_file(grant_id, str(staged_path), data)


def _snapshot_staged(grant_id: str, staged_path: Path, staging_dir: Path) -> Path:
    hist = _get_history(grant_id)
    with _HISTORY_LOCK:
        hist.seq += 1
        snap_path = staging_dir / "history" / f"snap_{hist.seq:06d}.pptx"
    data = _read_regular_bytes(staged_path, MAX_SLIDES_EDIT_BYTES)
    _write_private_file(snap_path, data)
    return snap_path


def _history_flags(grant_id: str | None) -> dict[str, Any]:
    if not grant_id:
        return {"canUndo": False, "canRedo": False, "undoDepth": 0, "redoDepth": 0}
    with _HISTORY_LOCK:
        hist = _HISTORIES.get(grant_id)
        if hist is None:
            return {"canUndo": False, "canRedo": False, "undoDepth": 0, "redoDepth": 0}
        return {
            "canUndo": len(hist.undo_stack) > 0,
            "canRedo": len(hist.redo_stack) > 0,
            "undoDepth": len(hist.undo_stack),
            "redoDepth": len(hist.redo_stack),
        }


# --- Path & op validation helpers ----------------------------------------------


def _validate_data_path(data_path: Any) -> str:
    if not isinstance(data_path, str) or not _DATA_PATH_RE.match(data_path):
        raise PluginCommandError(f"Invalid slide element path: {data_path!r}")
    return data_path


def _validate_slide_index(value: Any, *, field_name: str = "slideIndex") -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 1:
        raise PluginCommandError(f"{field_name} must be a positive integer.")
    return value


def _normalize_hex_color(value: Any) -> str:
    if not isinstance(value, str):
        raise PluginCommandError("color must be a hex color string like #RRGGBB.")
    m = _HEX_COLOR_RE.match(value.strip())
    if not m:
        raise PluginCommandError(f"Invalid hex color: {value!r}")
    digits = m.group(1).upper()
    if len(digits) == 3:
        digits = "".join(ch * 2 for ch in digits)
    return f"#{digits}"


def _validate_image_path(raw_image_path: Any) -> Path:
    if not isinstance(raw_image_path, str) or not raw_image_path.strip():
        raise PluginCommandError("imagePath is required.")
    candidate = Path(raw_image_path).expanduser()
    if not candidate.is_absolute():
        raise PluginCommandError("imagePath must be an absolute file path.")
    try:
        lst = os.lstat(candidate)
    except OSError as exc:
        raise PluginCommandError(f"Image file not found: {raw_image_path}") from exc
    if stat.S_ISLNK(lst.st_mode):
        raise PluginCommandError("Image path must not be a symbolic link.")
    if not stat.S_ISREG(lst.st_mode):
        raise PluginCommandError("Image path must be a regular file.")
    if candidate.suffix.lower() not in _ALLOWED_IMAGE_EXTENSIONS:
        raise PluginCommandError(
            f"Unsupported image extension {candidate.suffix!r}; allowed: {', '.join(sorted(_ALLOWED_IMAGE_EXTENSIONS))}."
        )
    if lst.st_size <= 0 or lst.st_size > MAX_IMAGE_INSERT_BYTES:
        raise PluginCommandError("Image file is empty or exceeds the 25 MiB limit.")
    resolved = candidate.resolve(strict=True)
    # Never allow reading from Lens's internal binary staging tree.
    staging_root = (resolve_lens_data_home() / "tmp" / "binary-edit-staging").resolve(strict=False)
    if resolved.is_relative_to(staging_root):
        raise PluginCommandError("Image path cannot reference internal Lens staging files.")
    return resolved


def _resolve_read_target(
    raw_path: str, cwd: str | None, visit_id: str | None
) -> tuple[Path, os.stat_result]:
    """Validate a workspace presentation path for read-only inspection."""
    if not raw_path or not raw_path.strip():
        raise PluginCommandError("path is required.")
    if visit_id is not None and not file_edit.has_visit_read(
        visit_id, raw_path, cwd, DEFAULT_STARTING_CWD
    ):
        raise PluginCommandError("Open this presentation in Files first.")

    selected = Path(raw_path).expanduser()
    if not selected.is_absolute():
        selected = Path(cwd or DEFAULT_STARTING_CWD or os.getcwd()).expanduser() / selected
    if os.path.islink(selected):
        raise PluginCommandError("Symbolic links cannot be inspected directly; open the target file.")

    try:
        resolved, metadata = _workspace_file_metadata(raw_path, cwd or DEFAULT_STARTING_CWD, None)
    except (FileNotFoundError, IsADirectoryError, PermissionError, ValueError, OSError) as exc:
        raise PluginCommandError(str(exc)) from exc

    ext = resolved.suffix.lower()
    if ext not in _ALLOWED_DECK_EXTENSIONS:
        raise PluginCommandError(f"Unsupported presentation file extension: {ext or '(none)'}")

    # Prevent direct reads into Lens's private staging directory without a valid grant.
    staging_root = (resolve_lens_data_home() / "tmp" / "binary-edit-staging").resolve(strict=False)
    if resolved.is_relative_to(staging_root):
        raise PluginCommandError("Internal staging files require an active binary edit grant.")

    return resolved, metadata


def _copy_to_scratch_pptx(source: Path, metadata: os.stat_result) -> tuple[str, Path]:
    """Copy a verified read-only workspace ``.pptx`` into a private 0o600 scratch file
    so ``officecli`` never touches the original workspace file."""
    scratch_dir = tempfile.mkdtemp(prefix="lens-slides-read-")
    os.chmod(scratch_dir, 0o700)
    scratch_file = Path(scratch_dir) / "preview.pptx"
    try:
        with _open_regular_file(source, metadata, None) as stream:
            data = stream.read(MAX_SLIDES_EDIT_BYTES + 1)
        if len(data) > MAX_SLIDES_EDIT_BYTES:
            raise ValueError("Presentation exceeds the 50 MiB limit.")
        _write_private_file(scratch_file, data)
    except BaseException:
        _unlink_quiet(scratch_file)
        try:
            os.rmdir(scratch_dir)
        except OSError:
            pass
        raise
    return scratch_dir, scratch_file


def _current_slide_count(staged_path: Path, binary: Path) -> int:
    return len(presentation_node(staged_path, binary=binary)["children"])


def _check_version(status: dict[str, Any]) -> None:
    try:
        require_supported_version(status.get("version"))
    except OfficeCliError as exc:
        raise PluginCommandError(str(exc), kind="config") from exc


def _apply_single_op(staged_path: Path, op_spec: dict[str, Any], *, binary: Path) -> None:
    op = str(op_spec.get("op") or "").strip()
    if not op:
        raise PluginCommandError("Each slide operation must specify an 'op' field.")

    if op == "set_text":
        data_path = _validate_data_path(op_spec.get("dataPath"))
        text = op_spec.get("text")
        if not isinstance(text, str):
            raise PluginCommandError("set_text requires a string 'text'.")
        set_text(staged_path, data_path, text, binary=binary)
        return

    if op == "set_style":
        data_path = _validate_data_path(op_spec.get("dataPath"))
        props: list[str] = []
        if "fontSizePt" in op_spec and op_spec["fontSizePt"] is not None:
            size = op_spec["fontSizePt"]
            if not isinstance(size, (int, float)) or isinstance(size, bool) or not (4 <= float(size) <= 400):
                raise PluginCommandError("fontSizePt must be a number between 4 and 400.")
            props.extend(["--prop", f"size={round(float(size), 2):g}pt"])
        if "bold" in op_spec and op_spec["bold"] is not None:
            if not isinstance(op_spec["bold"], bool):
                raise PluginCommandError("bold must be a boolean.")
            props.extend(["--prop", f"bold={'true' if op_spec['bold'] else 'false'}"])
        if "italic" in op_spec and op_spec["italic"] is not None:
            if not isinstance(op_spec["italic"], bool):
                raise PluginCommandError("italic must be a boolean.")
            props.extend(["--prop", f"italic={'true' if op_spec['italic'] else 'false'}"])
        if "align" in op_spec and op_spec["align"] is not None:
            align = str(op_spec["align"]).strip().lower()
            if align not in _ALLOWED_ALIGNS:
                raise PluginCommandError(f"align must be one of: {', '.join(sorted(_ALLOWED_ALIGNS))}.")
            props.extend(["--prop", f"align={align}"])
        if "color" in op_spec and op_spec["color"] is not None:
            props.extend(["--prop", f"color={_normalize_hex_color(op_spec['color'])}"])
        if "fill" in op_spec and op_spec["fill"] is not None:
            fill_val = str(op_spec["fill"]).strip()
            if fill_val.lower() == "transparent":
                props.extend(["--prop", "fill=transparent"])
            else:
                props.extend(["--prop", f"fill={_normalize_hex_color(fill_val)}"])
        if not props:
            raise PluginCommandError("set_style requires at least one style property.")
        run_officecli_json(["set", str(staged_path), data_path, *props], binary=binary)
        return

    if op == "set_bounds":
        data_path = _validate_data_path(op_spec.get("dataPath"))
        props = []
        for axis in ("x", "y", "width", "height"):
            if axis in op_spec and op_spec[axis] is not None:
                try:
                    formatted = format_length_pt(op_spec[axis])
                except ValueError as exc:
                    raise PluginCommandError(str(exc)) from exc
                props.extend(["--prop", f"{axis}={formatted}"])
        if not props:
            raise PluginCommandError("set_bounds requires at least one of x, y, width, height.")
        run_officecli_json(["set", str(staged_path), data_path, *props], binary=binary)
        return

    if op == "add_textbox":
        slide_idx = _validate_slide_index(op_spec.get("slideIndex"))
        text = op_spec.get("text")
        if not isinstance(text, str):
            text = ""
        x = format_length_pt(op_spec.get("x", 120))
        y = format_length_pt(op_spec.get("y", 140))
        w = format_length_pt(op_spec.get("width", 320))
        h = format_length_pt(op_spec.get("height", 80))
        run_officecli_json(
            [
                "add",
                str(staged_path),
                f"/slide[{slide_idx}]",
                "--type",
                "textbox",
                "--prop",
                f"text={text}",
                "--prop",
                f"x={x}",
                "--prop",
                f"y={y}",
                "--prop",
                f"width={w}",
                "--prop",
                f"height={h}",
            ],
            binary=binary,
        )
        return

    if op == "add_shape":
        slide_idx = _validate_slide_index(op_spec.get("slideIndex"))
        shape_type = str(op_spec.get("shapeType") or "rect").strip()
        if shape_type not in _ALLOWED_SHAPES:
            raise PluginCommandError(
                f"Unsupported shapeType {shape_type!r}; allowed: {', '.join(sorted(_ALLOWED_SHAPES))}."
            )
        text = op_spec.get("text")
        x = format_length_pt(op_spec.get("x", 140))
        y = format_length_pt(op_spec.get("y", 140))
        w = format_length_pt(op_spec.get("width", 220))
        h = format_length_pt(op_spec.get("height", 120))
        cmd = [
            "add",
            str(staged_path),
            f"/slide[{slide_idx}]",
            "--type",
            "shape",
            "--prop",
            f"geometry={shape_type}",
            "--prop",
            f"x={x}",
            "--prop",
            f"y={y}",
            "--prop",
            f"width={w}",
            "--prop",
            f"height={h}",
        ]
        if isinstance(text, str) and text:
            cmd.extend(["--prop", f"text={text}"])
        if "fill" in op_spec and op_spec["fill"] is not None:
            cmd.extend(["--prop", f"fill={_normalize_hex_color(op_spec['fill'])}"])
        run_officecli_json(cmd, binary=binary)
        return

    if op == "add_image":
        slide_idx = _validate_slide_index(op_spec.get("slideIndex"))
        image_path = _validate_image_path(op_spec.get("imagePath"))
        x = format_length_pt(op_spec.get("x", 120))
        y = format_length_pt(op_spec.get("y", 120))
        w = format_length_pt(op_spec.get("width", 280))
        h = format_length_pt(op_spec.get("height", 200))
        run_officecli_json(
            [
                "add",
                str(staged_path),
                f"/slide[{slide_idx}]",
                "--type",
                "picture",
                "--prop",
                f"src={image_path}",
                "--prop",
                f"x={x}",
                "--prop",
                f"y={y}",
                "--prop",
                f"width={w}",
                "--prop",
                f"height={h}",
            ],
            binary=binary,
        )
        return

    if op == "remove_element":
        data_path = _validate_data_path(op_spec.get("dataPath"))
        if "/" not in data_path[1:]:
            raise PluginCommandError("Use delete_slide to remove an entire slide.")
        run_officecli_json(["remove", str(staged_path), data_path], binary=binary)
        return

    if op == "add_slide":
        cmd = ["add", str(staged_path), "/", "--type", "slide"]
        after_idx = op_spec.get("afterIndex")
        if after_idx is not None:
            if not isinstance(after_idx, int) or isinstance(after_idx, bool) or after_idx < 0:
                raise PluginCommandError("afterIndex must be a non-negative integer.")
            if after_idx == 0:
                cmd.extend(["--index", "0"])
            else:
                cmd.extend(["--after", f"/slide[{after_idx}]"])
        layout = op_spec.get("layout")
        if isinstance(layout, str) and layout.strip():
            cmd.extend(["--prop", f"layout={layout.strip()}"])
        title = op_spec.get("title")
        if isinstance(title, str) and title:
            cmd.extend(["--prop", f"title={title}"])
        body = op_spec.get("body")
        if isinstance(body, str) and body:
            cmd.extend(["--prop", f"text={body}"])
        run_officecli_json(cmd, binary=binary)
        return

    if op == "duplicate_slide":
        slide_idx = _validate_slide_index(op_spec.get("slideIndex"))
        run_officecli_json(
            ["add", str(staged_path), "/", "--from", f"/slide[{slide_idx}]"],
            binary=binary,
        )
        return

    if op == "move_slide":
        from_idx = _validate_slide_index(op_spec.get("fromIndex"), field_name="fromIndex")
        to_idx = _validate_slide_index(op_spec.get("toIndex"), field_name="toIndex")
        if from_idx == to_idx:
            return
        run_officecli_json(
            ["move", str(staged_path), f"/slide[{from_idx}]", "--index", str(to_idx - 1)],
            binary=binary,
        )
        return

    if op == "delete_slide":
        slide_idx = _validate_slide_index(op_spec.get("slideIndex"))
        count = _current_slide_count(staged_path, binary)
        if count <= 1:
            raise PluginCommandError("Cannot delete the last slide in a presentation.")
        if slide_idx > count:
            raise PluginCommandError(f"Slide {slide_idx} does not exist (deck has {count} slides).")
        run_officecli_json(["remove", str(staged_path), f"/slide[{slide_idx}]"], binary=binary)
        return

    if op == "set_notes":
        slide_idx = _validate_slide_index(op_spec.get("slideIndex"))
        notes = op_spec.get("notes")
        if not isinstance(notes, str):
            raise PluginCommandError("set_notes requires a string 'notes'.")
        run_officecli_json(
            ["set", str(staged_path), f"/slide[{slide_idx}]/notes", "--prop", f"text={notes}"],
            binary=binary,
        )
        return

    raise PluginCommandError(f"Unsupported slide operation: {op!r}")


# --- Synchronous workers executed via asyncio.to_thread ------------------------


def _inspect_sync(body: SlidesInspectArgs) -> SlidesInspectResult:
    status_info = get_officecli_status()
    exe = resolve_officecli_path()

    if body.staged_path is not None:
        if not body.grant_id:
            raise PluginCommandError("grant_id is required when inspecting a staged file.")
        try:
            with file_edit.hold_binary_stage_lock(body.grant_id, body.staged_path) as staged:
                size_bytes = staged.stat().st_size
                ext = Path(body.path).suffix.lower() or staged.suffix.lower()
                legacy = ext == ".ppt"
                oversize = size_bytes > MAX_SLIDES_EDIT_BYTES
                flags = _history_flags(body.grant_id)
                if legacy or oversize or exe is None:
                    return SlidesInspectResult(
                        path=str(body.path),
                        extension=ext,
                        sizeBytes=size_bytes,
                        legacyPpt=legacy,
                        oversize=oversize,
                        officecliAvailable=bool(status_info["available"]),
                        officecliVersion=status_info["version"],
                        error=None if (legacy or oversize) else "officecli binary not found",
                        **flags,
                    )
                _check_version(status_info)
                try:
                    deck = inspect_pptx_file(staged, binary=exe, close_after=True)
                except OfficeCliError as exc:
                    raise PluginCommandError(str(exc)) from exc
                return SlidesInspectResult(
                    path=str(body.path),
                    extension=ext,
                    sizeBytes=size_bytes,
                    legacyPpt=False,
                    oversize=False,
                    officecliAvailable=True,
                    officecliVersion=status_info["version"],
                    **deck,
                    **flags,
                )
        except (file_edit.BinaryStageBusyError, PermissionError) as exc:
            raise PluginCommandError(str(exc)) from exc

    resolved, metadata = _resolve_read_target(body.path, body.cwd, body.visit_id)
    size_bytes = metadata.st_size
    ext = resolved.suffix.lower()
    legacy = ext == ".ppt"
    oversize = size_bytes > MAX_SLIDES_EDIT_BYTES
    if legacy or oversize:
        return SlidesInspectResult(
            path=str(resolved),
            extension=ext,
            sizeBytes=size_bytes,
            legacyPpt=legacy,
            oversize=oversize,
            officecliAvailable=bool(status_info["available"]),
            officecliVersion=status_info["version"],
        )
    if exe is None or not status_info["available"]:
        return SlidesInspectResult(
            path=str(resolved),
            extension=ext,
            sizeBytes=size_bytes,
            legacyPpt=False,
            oversize=False,
            officecliAvailable=False,
            officecliVersion=None,
            error="officecli binary not found",
        )

    _check_version(status_info)
    scratch_dir: str | None = None
    scratch_file: Path | None = None
    try:
        scratch_dir, scratch_file = _copy_to_scratch_pptx(resolved, metadata)
        deck = inspect_pptx_file(scratch_file, binary=exe, close_after=True)
    except OfficeCliError as exc:
        raise PluginCommandError(str(exc)) from exc
    except (OSError, ValueError) as exc:
        raise PluginCommandError(str(exc)) from exc
    finally:
        if scratch_file is not None:
            close_officecli_session(scratch_file, binary=exe)
            _unlink_quiet(scratch_file)
        if scratch_dir is not None:
            try:
                os.rmdir(scratch_dir)
            except OSError:
                pass

    return SlidesInspectResult(
        path=str(resolved),
        extension=ext,
        sizeBytes=size_bytes,
        legacyPpt=False,
        oversize=False,
        officecliAvailable=True,
        officecliVersion=status_info["version"],
        **deck,
    )


def _run_staged_mutation_or_taint(
    grant_id: str,
    staged: Path,
    staging_dir: Path,
    *,
    binary: Path,
    label: str,
    mutate_fn: Callable[[], None],
) -> tuple[dict[str, Any], Path]:
    """Execute a staged pptx mutation behind strict pre/post close + rollback-or-taint.

    Caller MUST hold ``grant.stage_lock`` via ``file_edit.hold_binary_stage_lock``.
    """
    unknown_reason = _unknown_stage_reason_for(grant_id)
    if unknown_reason:
        raise PluginCommandError(unknown_reason, kind="io")

    try:
        close_officecli_session(staged, binary=binary, strict=True)
    except OfficeCliError as exc:
        reason = (
            f"Staged presentation is in an unknown state before {label} "
            f"({exc}). Abandon edits and reopen Edit from disk."
        )
        _taint_unknown_stage(grant_id, reason)
        raise PluginCommandError(reason, kind="io") from exc

    pre_snap = _snapshot_staged(grant_id, staged, staging_dir)
    hist = _get_history(grant_id)
    last_good_path = staging_dir / "history" / "last_good.pptx"
    with _HISTORY_LOCK:
        has_last_good = hist.last_good_snap is not None and hist.last_good_snap.is_file()
    if not has_last_good:
        seed_bytes = _read_regular_bytes(pre_snap, MAX_SLIDES_EDIT_BYTES)
        _atomic_write_private_file(staging_dir / "history" / "original.pptx", seed_bytes)
        _atomic_write_private_file(last_good_path, seed_bytes)
        with _HISTORY_LOCK:
            hist.last_good_snap = last_good_path

    flushed_cleanly = False
    try:
        mutate_fn()
        deck = inspect_pptx_file(staged, binary=binary, close_after=False)
        # Flush all mutations to disk strictly: a failed or timed-out close is an
        # unknown stage outcome, never a positive flush.
        close_officecli_session(staged, binary=binary, strict=True)
        flushed_bytes = _read_regular_bytes(staged, MAX_SLIDES_EDIT_BYTES)
        _atomic_write_private_file(last_good_path, flushed_bytes)
        with _HISTORY_LOCK:
            hist.last_good_snap = last_good_path
        flushed_cleanly = True
    except BaseException as exc:
        if not flushed_cleanly:
            rollback_confirmed = False
            try:
                closed_for_rollback = close_officecli_session(staged, binary=binary)
                if closed_for_rollback:
                    with _HISTORY_LOCK:
                        last_good = hist.last_good_snap
                    rollback_src = pre_snap if pre_snap.is_file() else last_good
                    if rollback_src is None or not rollback_src.is_file():
                        raise RuntimeError("No intact backup snapshot available for rollback.")
                    rollback_bytes = _read_regular_bytes(rollback_src, MAX_SLIDES_EDIT_BYTES)
                    _replace_staged_atomically(grant_id, staged, rollback_bytes)
                    rollback_confirmed = True
            except BaseException:
                logger.exception("Failed to roll back staged pptx after %s error", label)
            finally:
                _unlink_quiet(pre_snap)

            if not rollback_confirmed:
                reason = (
                    f"Staged presentation is in an unknown state after failed {label} "
                    f"close/rollback ({exc}). Abandon edits and reopen Edit from disk."
                )
                _taint_unknown_stage(grant_id, reason)
                raise PluginCommandError(reason, kind="io") from exc
        else:
            _unlink_quiet(pre_snap)
        if isinstance(exc, PluginCommandError):
            raise
        if isinstance(exc, OfficeCliError):
            raise PluginCommandError(str(exc)) from exc
        raise PluginCommandError(f"Could not apply {label}: {exc}", kind="io") from exc

    return deck, pre_snap


def _apply_ops_sync(body: SlidesApplyOpsArgs) -> SlidesApplyOpsResult:
    try:
        with file_edit.hold_binary_stage_lock(body.grant_id, body.staged_path) as staged:
            staging_dir = file_edit.binary_staging_dir(body.grant_id, body.staged_path)

            unknown_reason = _unknown_stage_reason_for(body.grant_id)
            if unknown_reason:
                raise PluginCommandError(unknown_reason, kind="io")

            exe = resolve_officecli_path()
            if exe is None:
                raise PluginCommandError("officecli binary is not available.", kind="config")

            _check_version(get_officecli_status())
            ops = body.ops
            if not ops:
                try:
                    deck = inspect_pptx_file(staged, binary=exe, close_after=True)
                except OfficeCliError as exc:
                    raise PluginCommandError(str(exc)) from exc
                return SlidesApplyOpsResult(
                    stagedPath=str(staged),
                    applied=0,
                    **deck,
                    **_history_flags(body.grant_id),
                )

            # Single-step undo / redo snapshot restore through the shared rollback-or-taint fence.
            if len(ops) == 1 and ops[0].get("op") in {"undo", "redo"}:
                kind = str(ops[0]["op"])
                hist = _get_history(body.grant_id)
                applied = 0
                with _HISTORY_LOCK:
                    src_stack = hist.undo_stack if kind == "undo" else hist.redo_stack
                    dst_stack = hist.redo_stack if kind == "undo" else hist.undo_stack
                    if src_stack:
                        target_snap = src_stack[-1]

                        def _apply_history_restore() -> None:
                            target_bytes = _read_regular_bytes(target_snap, MAX_SLIDES_EDIT_BYTES)
                            _replace_staged_atomically(body.grant_id, staged, target_bytes)

                        deck, current_snap = _run_staged_mutation_or_taint(
                            body.grant_id,
                            staged,
                            staging_dir,
                            binary=exe,
                            label=kind,
                            mutate_fn=_apply_history_restore,
                        )
                        src_stack.pop()
                        dst_stack.append(current_snap)
                        while len(dst_stack) > MAX_UNDO_STEPS:
                            _unlink_quiet(dst_stack.pop(0))
                        _unlink_quiet(target_snap)
                        applied = 1
                    else:
                        try:
                            deck = inspect_pptx_file(staged, binary=exe, close_after=True)
                        except OfficeCliError as exc:
                            raise PluginCommandError(str(exc)) from exc
                return SlidesApplyOpsResult(
                    stagedPath=str(staged),
                    applied=applied,
                    **deck,
                    **_history_flags(body.grant_id),
                )

            # Normal mutating batch through the same shared rollback-or-taint fence.
            def _apply_batch() -> None:
                for op_spec in ops:
                    if not isinstance(op_spec, dict):
                        raise PluginCommandError("Each op must be an object.")
                    _apply_single_op(staged, op_spec, binary=exe)

            deck, pre_snap = _run_staged_mutation_or_taint(
                body.grant_id,
                staged,
                staging_dir,
                binary=exe,
                label="OfficeCLI",
                mutate_fn=_apply_batch,
            )

            hist = _get_history(body.grant_id)
            with _HISTORY_LOCK:
                hist.undo_stack.append(pre_snap)
                while len(hist.undo_stack) > MAX_UNDO_STEPS:
                    _unlink_quiet(hist.undo_stack.pop(0))
                while hist.redo_stack:
                    _unlink_quiet(hist.redo_stack.pop())

            return SlidesApplyOpsResult(
                stagedPath=str(staged),
                applied=len(ops),
                **deck,
                **_history_flags(body.grant_id),
            )
    except (file_edit.BinaryStageBusyError, PermissionError) as exc:
        raise PluginCommandError(str(exc)) from exc


def _validate_sync(body: SlidesValidateArgs) -> SlidesValidateResult:
    try:
        with file_edit.hold_binary_stage_lock(
            body.grant_id, body.staged_path, blocking=False
        ) as staged:
            unknown_reason = _unknown_stage_reason_for(body.grant_id)
            if unknown_reason:
                return SlidesValidateResult(valid=False, errors=[unknown_reason])
            exe = resolve_officecli_path()
            if exe is None:
                raise PluginCommandError("officecli binary is not available.", kind="config")
            try:
                _check_version(get_officecli_status())
                result = validate_pptx_file(staged, binary=exe)
                # Some producers ship charts with schema warnings. Only allow the same
                # structured findings at the same paths as the immutable pre-edit copy.
                errors = result["errors"]
                count = (len(errors) - 1) // 3
                if (not result["valid"] and count > 0 and len(errors) == 1 + count * 3
                        and errors[0] == f"Found {count} validation error(s):"
                        and all(errors[i].startswith("[Schema] ") and errors[i+1].startswith("Path: /")
                                and errors[i+2].startswith("Part: /ppt/charts/")
                                for i in range(1, len(errors), 3))):
                    stage_dir = file_edit.binary_staging_dir(body.grant_id, body.staged_path)
                    baseline = stage_dir / "history" / "original.pptx"
                    if baseline.is_file():
                        with tempfile.TemporaryDirectory(dir=stage_dir) as scratch:
                            copy = Path(scratch) / "baseline.pptx"
                            _write_private_file(copy, _read_regular_bytes(baseline, MAX_SLIDES_EDIT_BYTES))
                            if validate_pptx_file(copy, binary=exe) == result:
                                return SlidesValidateResult(valid=True, errors=[])
            except OfficeCliError as exc:
                raise PluginCommandError(str(exc)) from exc
            return SlidesValidateResult(**result)
    except file_edit.BinaryStageBusyError:
        return SlidesValidateResult(
            valid=False,
            errors=["Staged presentation is currently being modified."],
        )
    except PermissionError as exc:
        raise PluginCommandError(str(exc)) from exc


def _close_session_sync(body: SlidesCloseSessionArgs) -> SlidesCloseSessionResult:
    try:
        with file_edit.hold_binary_stage_lock(body.grant_id, body.staged_path) as staged:
            _clear_history_state(body.grant_id)
            close_officecli_session(staged)
            return SlidesCloseSessionResult(closed=True)
    except (file_edit.BinaryStageBusyError, PermissionError):
        _clear_history_state(body.grant_id)
        return SlidesCloseSessionResult(closed=False)


# --- Plugin entry point --------------------------------------------------------


def register(host: BackendHost) -> None:
    """Register ``slides.*`` backend commands on the Lens plugin host."""

    async def status(body: SlidesStatusArgs, app_handle: Any) -> SlidesStatusResult:
        """Resolve officecli and return its availability and version.  wire: slides.status"""
        del body, app_handle
        info = await asyncio.to_thread(get_officecli_status)
        return SlidesStatusResult(**info)

    async def inspect(body: SlidesInspectArgs, app_handle: Any) -> SlidesInspectResult:
        """Inspect a workspace or staged presentation deck.  wire: slides.inspect"""
        del app_handle
        return await asyncio.to_thread(_inspect_sync, body)

    async def apply_ops(body: SlidesApplyOpsArgs, app_handle: Any) -> SlidesApplyOpsResult:
        """Apply surgical OOXML mutations (or undo/redo) to a verified staged .pptx.  wire: slides.apply_ops"""
        del app_handle
        return await asyncio.to_thread(_apply_ops_sync, body)

    async def validate(body: SlidesValidateArgs, app_handle: Any) -> SlidesValidateResult:
        """Validate a verified staged .pptx against the OpenXML schema.  wire: slides.validate"""
        del app_handle
        return await asyncio.to_thread(_validate_sync, body)

    async def close_session(
        body: SlidesCloseSessionArgs, app_handle: Any
    ) -> SlidesCloseSessionResult:
        """Best-effort close of officecli's resident for a staged .pptx.  wire: slides.close_session"""
        del app_handle
        return await asyncio.to_thread(_close_session_sync, body)

    host.command(status)
    host.command(inspect)
    host.command(apply_ops)
    host.command(validate)
    host.command(close_session)
