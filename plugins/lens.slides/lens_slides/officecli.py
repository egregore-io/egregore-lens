"""Subprocess wrapper, binary resolver, and OOXML deck parser for officecli."""

from __future__ import annotations

import json
import logging
import os
import re
import subprocess
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

from lens_slides.sanitizer import extract_slide_html_map, extract_slide_html_reports

logger = logging.getLogger(__name__)

_DEFAULT_TIMEOUT_SECONDS = 30.0
_CLOSE_TIMEOUT_SECONDS = 10.0
_VERSION_TIMEOUT_SECONDS = 5.0

_LENGTH_RE = re.compile(r"^\s*(-?\d+(?:\.\d+)?)\s*(cm|mm|in|pt|px|emu)?\s*$", re.IGNORECASE)
_NOTES_PATH_RE = re.compile(r"^/slide\[(\d+)\]/notes$")
_SLIDE_PATH_RE = re.compile(r"^/slide\[(\d+)\]$")

# Unit conversion factors to typographic points (1 in = 72 pt, 1 in = 2.54 cm).
_UNIT_TO_PT = {
    "emu": 1 / 12700,
    "pt": 1.0,
    "in": 72.0,
    "cm": 72.0 / 2.54,
    "mm": 72.0 / 25.4,
    "px": 72.0 / 96.0,
    "": 1.0,
}


class OfficeCliError(RuntimeError):
    """Raised when an officecli command fails or returns malformed output."""


def _is_executable_file(path: Path) -> bool:
    try:
        return path.is_file() and os.access(path, os.X_OK)
    except OSError:
        return False


def resolve_officecli_path() -> Path | None:
    """Use the packaged sidecar or an explicit development/test binary."""
    if "LENS_OFFICECLI_PATH" in os.environ:
        override = os.environ.get("LENS_OFFICECLI_PATH", "").strip()
        if not override:
            return None
        candidate = Path(override).expanduser()
        return candidate if _is_executable_file(candidate) else None

    plugin_root = Path(__file__).resolve().parents[1]
    binary = plugin_root / "bin" / ("officecli.exe" if os.name == "nt" else "officecli")
    return binary if _is_executable_file(binary) else None


def run_officecli(
    args: list[str],
    *,
    binary: Path | None = None,
    timeout: float = _DEFAULT_TIMEOUT_SECONDS,
) -> tuple[int, str, str]:
    """Execute officecli directly (never through a shell) with a strict timeout."""
    exe = binary or resolve_officecli_path()
    if exe is None:
        raise OfficeCliError("officecli binary is not installed or not executable.")
    try:
        proc = subprocess.run(
            [str(exe), *args],
            env={**os.environ, "OFFICECLI_SKIP_UPDATE": "1"},
            capture_output=True,
            encoding="utf-8",
            text=True,
            shell=False,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise OfficeCliError(f"officecli timed out after {timeout:.0f}s") from exc
    except OSError as exc:
        raise OfficeCliError(f"Failed to run officecli: {exc}") from exc
    return proc.returncode, proc.stdout, proc.stderr


def run_officecli_json(
    args: list[str],
    *,
    binary: Path | None = None,
    timeout: float = _DEFAULT_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    """Run an officecli command with ``--json`` and parse its JSON envelope."""
    cmd = [*args, "--json"] if "--json" not in args else list(args)
    rc, stdout, stderr = run_officecli(cmd, binary=binary, timeout=timeout)
    raw = stdout.strip()
    parsed: Any = None
    if raw:
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = None
    if isinstance(parsed, dict):
        if rc != 0 or parsed.get("success") is not True:
            msg = parsed.get("error") or parsed.get("message") or stderr.strip()
            if isinstance(msg, dict):
                msg = msg.get("error") or msg.get("message")
            raise OfficeCliError(str(msg or "officecli could not complete the command."))
        return parsed
    if rc != 0:
        detail = stderr.strip() or raw or f"officecli exited with {rc}"
        raise OfficeCliError(detail)
    raise OfficeCliError("officecli returned non-JSON output")


def close_officecli_session(
    path: str | Path,
    *,
    binary: Path | None = None,
    strict: bool = False,
) -> bool:
    """Shut down officecli's resident process for ``path``.

    When ``strict=True``, a failed or timed-out close raises ``OfficeCliError``
    so callers never treat an unknown stage flush as a positive acknowledgement.
    """
    exe = binary or resolve_officecli_path()
    if exe is None:
        if strict:
            raise OfficeCliError("officecli binary is unavailable; staged flush outcome is unknown.")
        return False
    try:
        rc, stdout, stderr = run_officecli(
            ["close", str(path)], binary=exe, timeout=_CLOSE_TIMEOUT_SECONDS
        )
    except OfficeCliError as exc:
        if strict:
            raise OfficeCliError(
                f"officecli close failed or timed out ({exc}); staged flush outcome is unknown."
            ) from exc
        logger.debug("officecli close failed for %s", path, exc_info=True)
        return False
    if rc == 0:
        return True
    detail = (stderr or stdout).strip()
    if "no resident running" in detail.lower():
        return True
    if strict:
        raise OfficeCliError(
            f"officecli close exited with {rc} ({detail or 'unknown error'}); staged flush outcome is unknown."
        )
    logger.debug("officecli close exited with %s for %s: %s", rc, path, detail)
    return False


def get_officecli_status() -> dict[str, Any]:
    exe = resolve_officecli_path()
    if exe is None:
        return {"available": False, "version": None, "path": None}
    try:
        rc, stdout, _stderr = run_officecli(
            ["--version"], binary=exe, timeout=_VERSION_TIMEOUT_SECONDS
        )
    except OfficeCliError:
        return {"available": False, "version": None, "path": str(exe)}
    if rc != 0:
        return {"available": False, "version": None, "path": str(exe)}
    version = stdout.strip().splitlines()[0].strip() if stdout.strip() else None
    return {"available": True, "version": version, "path": str(exe)}


def require_supported_version(version: str | None) -> None:
    # Both the legacy node and the newer single-result envelope are supported.
    match = re.fullmatch(r"(?:officecli\s+)?v?1\.0\.(\d+)", version or "", re.I)
    if not match or match[1] != "168":
        raise OfficeCliError(
            "Lens cannot read this version of officecli. Restore the bundled officecli 1.0.168 or open the file in PowerPoint."
        )


def get_node(pptx_path: Path, data_path: str, *, binary: Path, depth: int | None = None) -> dict[str, Any]:
    args = ["get", str(pptx_path), data_path]
    if depth is not None:
        args.extend(["--depth", str(depth)])
    data = run_officecli_json(args, binary=binary).get("data")
    if isinstance(data, dict) and "results" in data:
        results = data["results"]
        data = results[0] if isinstance(results, list) and len(results) == 1 else None
    if not isinstance(data, dict) or not data.get("path"):
        raise OfficeCliError("Lens could not read the presentation data from officecli. Open the file in PowerPoint.")
    return data


def presentation_node(path: Path, *, binary: Path) -> dict[str, Any]:
    root = get_node(path, "/", binary=binary)
    slides = root.get("children")
    if (root["path"] != "/" or root.get("type") != "presentation"
            or not isinstance(slides, list) or type(root.get("childCount")) is not int
            or root["childCount"] != len(slides)
            or any(not isinstance(slide, dict) or slide.get("path") != f"/slide[{i}]"
                   for i, slide in enumerate(slides, 1))):
        raise OfficeCliError("Lens could not verify the slide list. Reopen the presentation in PowerPoint.")
    if not slides:
        # A zero result enables Add first slide. Require independent evidence of an empty deck.
        try:
            with zipfile.ZipFile(path) as archive:
                member = archive.getinfo("ppt/presentation.xml")
                if member.file_size > 4 * 1024 * 1024:
                    raise ValueError
                document = ET.fromstring(archive.read(member))
                if not document.tag.endswith("}presentation") or document.find(".//{*}sldId") is not None:
                    raise ValueError
        except (KeyError, OSError, ValueError, zipfile.BadZipFile, ET.ParseError) as exc:
            raise OfficeCliError("Lens could not confirm that this presentation is empty. Open it in PowerPoint.") from exc
    return root


def parse_length_to_pt(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return round(float(value), 2)
    if not isinstance(value, str):
        return None
    match = _LENGTH_RE.match(value)
    if not match:
        return None
    num = float(match.group(1))
    unit = (match.group(2) or "pt").lower()
    factor = _UNIT_TO_PT.get(unit)
    if factor is None:
        return None
    return round(num * factor, 2)


def format_length_pt(value: float | int | str) -> str:
    if isinstance(value, str):
        match = _LENGTH_RE.match(value)
        if not match:
            raise ValueError(f"Invalid length value: {value!r}")
        num = float(match.group(1))
        unit = (match.group(2) or "pt").lower()
        return f"{round(num, 2):g}{unit}"
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return f"{round(float(value), 2):g}pt"
    raise ValueError(f"Invalid length value: {value!r}")


def aspect_ratio_label(width_pt: float, height_pt: float) -> str:
    if width_pt <= 0 or height_pt <= 0:
        return "16:9"
    ratio = width_pt / height_pt
    for label, target in (
        ("16:9", 16 / 9),
        ("16:10", 16 / 10),
        ("4:3", 4 / 3),
        ("3:2", 3 / 2),
        ("1:1", 1.0),
    ):
        if abs(ratio - target) / target <= 0.02:
            return label
    return f"{ratio:.2f}:1"


def _read_notes_from_pptx_zip(pptx_path: Path) -> dict[int, str]:
    """Fallback reader for speaker notes directly from OOXML notesSlide XML parts."""
    notes_by_slide: dict[int, str] = {}
    try:
        with zipfile.ZipFile(pptx_path, "r") as zf:
            names = set(zf.namelist())
            for name in sorted(names):
                m = re.match(r"^ppt/notesSlides/notesSlide(\d+)\.xml$", name)
                if not m:
                    continue
                slide_idx = int(m.group(1))
                root = ET.fromstring(zf.read(name))
                paragraphs: list[str] = []
                for p in root.iter("{http://schemas.openxmlformats.org/drawingml/2006/main}p"):
                    runs = [
                        t.text or ""
                        for t in p.iter("{http://schemas.openxmlformats.org/drawingml/2006/main}t")
                    ]
                    line = "".join(runs)
                    if line:
                        paragraphs.append(line)
                if paragraphs:
                    notes_by_slide[slide_idx] = "\n".join(paragraphs)
    except (OSError, zipfile.BadZipFile, ET.ParseError):
        return {}
    return notes_by_slide


def _classify_element_kind(node: dict[str, Any]) -> str:
    raw_type = str(node.get("type") or "").lower()
    fmt = node.get("format") if isinstance(node.get("format"), dict) else {}
    name = str(fmt.get("name") or "").lower()
    geometry = str(fmt.get("geometry") or "").lower()

    if raw_type == "title" or fmt.get("isTitle") is True:
        return "title"
    if "subtitle" in name:
        return "subtitle"
    if raw_type == "picture":
        return "picture"
    if raw_type == "group":
        return "group"
    if raw_type in {"textbox", "shape"}:
        if "content" in name or "body" in name:
            return "body"
        if geometry and geometry != "rect":
            return "shape"
        if raw_type == "shape":
            return "shape"
        return "textbox"
    if raw_type in {"table", "chart", "connector"}:
        return raw_type
    return "shape"


def _parse_bool(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        low = value.strip().lower()
        if low == "true":
            return True
        if low == "false":
            return False
    return None


def _parse_element(node: dict[str, Any]) -> dict[str, Any] | None:
    data_path = node.get("path")
    if not isinstance(data_path, str) or not data_path:
        return None
    fmt = node.get("format") if isinstance(node.get("format"), dict) else {}
    kind = _classify_element_kind(node)
    text = node.get("text")
    if not isinstance(text, str):
        text = ""
    font_size = parse_length_to_pt(fmt.get("size") or fmt.get("effective.size"))
    bold = _parse_bool(fmt.get("bold") if "bold" in fmt else fmt.get("effective.bold"))
    italic = _parse_bool(fmt.get("italic", fmt.get("effective.italic")))
    align_raw = fmt.get("align") or fmt.get("effective.align")
    align = str(align_raw).lower() if isinstance(align_raw, str) and align_raw else None
    color_raw = fmt.get("color") or fmt.get("effective.color")
    color = str(color_raw) if isinstance(color_raw, str) and color_raw else None
    geometry_raw = fmt.get("geometry")
    geometry = str(geometry_raw) if isinstance(geometry_raw, str) and geometry_raw else None
    editable = kind in {"title", "subtitle", "body", "textbox", "shape", "picture"}

    return {
        "dataPath": data_path,
        "kind": kind,
        "name": str(fmt.get("name") or ""),
        "text": text,
        "x": parse_length_to_pt(fmt.get("x", fmt.get("effective.x"))),
        "y": parse_length_to_pt(fmt.get("y", fmt.get("effective.y"))),
        "width": parse_length_to_pt(fmt.get("width", fmt.get("effective.width"))),
        "height": parse_length_to_pt(fmt.get("height", fmt.get("effective.height"))),
        "fontSizePt": font_size,
        "bold": bold,
        "italic": italic,
        "align": align,
        "color": color,
        "geometry": geometry,
        "editable": editable,
    }


def inspect_pptx_file(
    pptx_path: Path,
    *,
    binary: Path,
    close_after: bool = True,
) -> dict[str, Any]:
    """Inspect a ``.pptx`` via officecli and return structured deck metadata + sanitized per-slide HTML."""
    try:
        root_data = presentation_node(pptx_path, binary=binary)
        pres_fmt = root_data.get("format") if isinstance(root_data.get("format"), dict) else {}
        width_pt = parse_length_to_pt(pres_fmt.get("slideWidth")) or 960.0
        height_pt = parse_length_to_pt(pres_fmt.get("slideHeight")) or 540.0
        width_px = int(round(width_pt * 96.0 / 72.0))
        height_px = int(round(height_pt * 96.0 / 72.0))
        aspect_ratio = aspect_ratio_label(width_pt, height_pt)

        # Fetch all speaker notes in one call; fall back to OOXML zip if needed.
        notes_map: dict[int, str] = {}
        try:
            notes_env = run_officecli_json(["query", str(pptx_path), "notes"], binary=binary)
            notes_data = notes_env.get("data")
            results = notes_data.get("results", []) if isinstance(notes_data, dict) else []
            for item in results:
                if not isinstance(item, dict):
                    continue
                m = _NOTES_PATH_RE.match(str(item.get("path") or ""))
                if not m:
                    continue
                idx = int(m.group(1))
                text = item.get("text")
                if not isinstance(text, str):
                    fmt = item.get("format") if isinstance(item.get("format"), dict) else {}
                    text = str(fmt.get("text") or "")
                notes_map[idx] = text
        except OfficeCliError:
            notes_map = _read_notes_from_pptx_zip(pptx_path)

        # Render full HTML in memory via --json (no temp preview file created).
        html_env = run_officecli_json(["view", str(pptx_path), "html"], binary=binary)
        full_html = html_env.get("data") if isinstance(html_env.get("data"), str) else ""
        slide_html_reports = extract_slide_html_reports(full_html)

        slides_out: list[dict[str, Any]] = []
        raw_slides = root_data["children"]
        for pos, slide_node in enumerate(raw_slides, start=1):
            if not isinstance(slide_node, dict):
                continue
            m = _SLIDE_PATH_RE.match(str(slide_node.get("path") or ""))
            slide_idx = int(m.group(1)) if m else pos
            slide_fmt = slide_node.get("format") if isinstance(slide_node.get("format"), dict) else {}
            children = slide_node.get("children") if isinstance(slide_node.get("children"), list) else []
            elements = [
                parsed
                for child in children
                if isinstance(child, dict)
                for parsed in [_parse_element(child)]
                if parsed is not None
            ]
            title_el = next((el for el in elements if el["kind"] == "title" and el["text"]), None)
            preview = str(slide_node.get("preview") or "")
            if preview == "(untitled)":
                preview = ""
            title = title_el["text"] if title_el else preview
            html_report = slide_html_reports.get(slide_idx)
            slides_out.append({
                "index": slide_idx,
                "title": title,
                "layout": str(slide_fmt.get("layout") or ""),
                "notes": notes_map.get(slide_idx, ""),
                "html": html_report.html if html_report is not None else "",
                "htmlComplete": bool(html_report.complete) if html_report is not None else False,
                "htmlOmittedImages": html_report.omitted_images if html_report is not None else 0,
                "htmlOmittedReasons": list(html_report.omitted_reasons) if html_report is not None else [],
                "htmlTruncated": html_report.truncated if html_report is not None else False,
                "elements": elements,
            })

        return {
            "widthPt": width_pt,
            "heightPt": height_pt,
            "widthPx": width_px,
            "heightPx": height_px,
            "aspectRatio": aspect_ratio,
            "slideCount": len(slides_out),
            "slides": slides_out,
        }
    finally:
        if close_after:
            close_officecli_session(pptx_path, binary=binary)


def validate_pptx_file(pptx_path: Path, *, binary: Path) -> dict[str, Any]:
    """Run ``officecli validate <path> --json`` and return ``{ valid, errors }``."""
    try:
        rc, stdout, stderr = run_officecli(
            ["validate", str(pptx_path), "--json"], binary=binary
        )
    finally:
        close_officecli_session(pptx_path, binary=binary)

    raw = stdout.strip()
    parsed: Any = None
    if raw:
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = None

    errors: list[str] = []
    if isinstance(parsed, dict):
        success = parsed.get("success") is True and rc == 0
        data = parsed.get("data")
        if isinstance(data, list):
            errors = [str(item) for item in data]
        elif isinstance(data, dict) and isinstance(data.get("errors"), list):
            errors = [str(item) for item in data["errors"]]
        elif not success and isinstance(parsed.get("warnings"), list):
            errors = [str(w.get("message") or w) if isinstance(w, dict) else str(w)
                      for w in parsed["warnings"]]
        elif not success:
            err_msg = parsed.get("error") or parsed.get("message") or (str(data) if data else None)
            if err_msg:
                errors = [str(err_msg)]
        if errors:
            success = False
        return {"valid": bool(success), "errors": errors}

    return {"valid": False, "errors": ["officecli could not verify the presentation. Try opening it in PowerPoint."]}
