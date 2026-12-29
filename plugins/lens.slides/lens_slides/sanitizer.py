"""Strict HTML sanitizer and per-slide extractor for officecli HTML output.

Untrusted .pptx files may contain crafted links, scripts, event handlers, or
external tracking URLs. This module strips all active content and external URLs
while preserving safe inline slide geometry/typography styling and ``data-slide``
/ ``data-path`` attributes for interactive canvas editing, and bounds every slide
string safely below the Electron bridge's 500,000-character string ceiling.
"""

from __future__ import annotations

import base64
import html
import io
import re
from dataclasses import dataclass
from html.parser import HTMLParser

# Well below Electron bridge's MAX_BRIDGE_STRING_CHARS (500_000).
MAX_SLIDE_HTML_CHARS = 380_000
MAX_PREVIEW_IMAGE_BYTES = 25_000_000
MAX_PREVIEW_PIXELS = 32_000_000


@dataclass(frozen=True)
class SanitizedSlideHtml:
    html: str
    omitted_images: int = 0
    truncated: bool = False
    omitted_reasons: tuple[str, ...] = ()

    @property
    def complete(self) -> bool:
        return (
            bool(self.html.strip())
            and self.omitted_images == 0
            and not self.truncated
            and len(self.omitted_reasons) == 0
        )

_DROP_SUBTREE_TAGS = frozenset({
    "script",
    "style",
    "iframe",
    "object",
    "embed",
    "form",
    "input",
    "button",
    "textarea",
    "select",
    "option",
    "link",
    "meta",
    "base",
    "noscript",
    "template",
    "applet",
    "audio",
    "video",
    "foreignobject",
    "animate",
    "animatemotion",
    "animatetransform",
    "set",
})

_VOID_TAGS = frozenset({
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
})

_ALLOWED_HTML_TAGS = frozenset({
    "div",
    "span",
    "p",
    "br",
    "hr",
    "b",
    "strong",
    "i",
    "em",
    "u",
    "s",
    "sub",
    "sup",
    "ul",
    "ol",
    "li",
    "table",
    "thead",
    "tbody",
    "tfoot",
    "tr",
    "td",
    "th",
    "col",
    "colgroup",
    "caption",
    "img",
    "a",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "pre",
    "code",
    "blockquote",
    "figure",
    "figcaption",
})

_ALLOWED_SVG_TAGS = frozenset({
    "svg",
    "g",
    "path",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "defs",
    "lineargradient",
    "radialgradient",
    "stop",
    "clippath",
    "text",
    "tspan",
    "marker",
    "mask",
    "pattern",
    "title",
    "desc",
})

_ALLOWED_TAGS = _ALLOWED_HTML_TAGS | _ALLOWED_SVG_TAGS

_ALLOWED_ATTRS = frozenset({
    "class",
    "style",
    "dir",
    "lang",
    "title",
    "alt",
    "colspan",
    "rowspan",
    "role",
    "aria-label",
    "data-slide",
    "data-path",
    "data-image-omitted",
    "src",
    "href",
    "width",
    "height",
    # Safe SVG presentation & geometry attributes
    "viewbox",
    "xmlns",
    "x",
    "y",
    "x1",
    "y1",
    "x2",
    "y2",
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "d",
    "points",
    "fill",
    "fill-opacity",
    "fill-rule",
    "stroke",
    "stroke-width",
    "stroke-opacity",
    "stroke-dasharray",
    "stroke-linecap",
    "stroke-linejoin",
    "opacity",
    "transform",
    "preserveaspectratio",
    "offset",
    "stop-color",
    "stop-opacity",
    "gradientunits",
    "gradienttransform",
    "text-anchor",
    "dominant-baseline",
    "font-size",
    "font-family",
    "font-weight",
    "font-style",
    "id",
    "clip-path",
    "marker-end",
    "marker-start",
    "loading",
})

# Restore canonical mixed-case SVG attribute names when serializing.
_SVG_ATTR_CASE = {
    "viewbox": "viewBox",
    "preserveaspectratio": "preserveAspectRatio",
    "gradientunits": "gradientUnits",
    "gradienttransform": "gradientTransform",
}

_SVG_TAG_CASE = {
    "lineargradient": "linearGradient",
    "radialgradient": "radialGradient",
    "clippath": "clipPath",
}

_SAFE_DATA_IMAGE_RE = re.compile(
    r"^data:image/(?:png|jpeg|jpg|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$",
    re.IGNORECASE,
)
_SAFE_FRAGMENT_RE = re.compile(r"^#[A-Za-z0-9_.-]{1,128}$")
_CSS_COMMENT_RE = re.compile(r"/\*.*?\*/", re.DOTALL)
_CSS_URL_RE = re.compile(r"url\s*\(([^)]*)\)", re.IGNORECASE)
_CSS_DANGEROUS_RE = re.compile(
    r"expression\s*\(|javascript\s*:|vbscript\s*:|@import|-moz-binding|behavior\s*:",
    re.IGNORECASE,
)
_CSS_DANGEROUS_PROPS = frozenset({"behavior", "-moz-binding", "binding"})
_SVG_LOCAL_URL_RE = re.compile(r"^url\(#([A-Za-z0-9_.-]{1,128})\)$")
_CLASS_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def _resize_preview(uri: str, limit: int) -> str | None:
    """Keep raster previews within the bridge budget without touching the deck."""
    from PIL import Image

    if limit < 256 or len(uri) > MAX_PREVIEW_IMAGE_BYTES * 4 // 3 + 32:
        return None
    try:
        raw = base64.b64decode(uri.partition(",")[2], validate=True)
        with Image.open(io.BytesIO(raw), formats=["PNG", "JPEG", "GIF", "WEBP", "BMP"]) as image:
            if image.width * image.height > MAX_PREVIEW_PIXELS:
                return None
            image.thumbnail((1600, 1600))
            preview = image.convert("RGBA")
            preview.info.clear()
            for edge in (1600, 1024, 640, 384, 192, 96):
                preview.thumbnail((edge, edge))
                encoded = io.BytesIO()
                preview.save(encoded, format="WEBP", quality=85)
                result = "data:image/webp;base64," + base64.b64encode(encoded.getvalue()).decode("ascii")
                if len(result) <= limit:
                    return result
    except (Image.DecompressionBombError, OSError, ValueError, SyntaxError, KeyError):
        # A corrupt or unsupported picture must not prevent opening the deck.
        return None
    return None


@dataclass
class _SlideImages:
    limit: int | None = None
    count: int = 0
    chars: int = 0

    def sanitize(self, value: str) -> str | None:
        cleaned = value.strip()
        if not _SAFE_DATA_IMAGE_RE.match(cleaned):
            return None
        compact = re.sub(r"\s+", "", cleaned)
        self.count += 1
        self.chars += len(compact)
        if self.limit is not None and len(compact) > self.limit:
            return _resize_preview(compact, self.limit)
        return compact


def _split_css_declarations(css_text: str) -> list[str]:
    """Split CSS declarations on ';' only outside parentheses and quoted strings."""
    decls: list[str] = []
    buf: list[str] = []
    paren_depth = 0
    quote: str | None = None
    escaped = False
    for ch in css_text:
        if escaped:
            buf.append(ch)
            escaped = False
            continue
        if ch == "\\":
            buf.append(ch)
            escaped = True
            continue
        if quote is not None:
            buf.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in ("'", '"'):
            buf.append(ch)
            quote = ch
            continue
        if ch == "(":
            paren_depth += 1
            buf.append(ch)
            continue
        if ch == ")" and paren_depth > 0:
            paren_depth -= 1
            buf.append(ch)
            continue
        if ch == ";" and paren_depth == 0:
            decls.append("".join(buf))
            buf.clear()
            continue
        buf.append(ch)
    if buf:
        decls.append("".join(buf))
    return decls


def _sanitize_css_style(
    style_value: str,
    *,
    images: _SlideImages,
) -> tuple[str, int, list[str]]:
    stripped = _CSS_COMMENT_RE.sub("", style_value)
    safe_decls: list[str] = []
    omitted_images = 0
    reasons: list[str] = []
    for raw_decl in _split_css_declarations(stripped):
        decl = raw_decl.strip()
        if not decl or ":" not in decl:
            continue
        prop, val = decl.split(":", 1)
        prop_clean = prop.strip().lower()
        val_clean = val.strip()
        if not prop_clean or not val_clean:
            continue
        if prop_clean in _CSS_DANGEROUS_PROPS:
            continue
        if _CSS_DANGEROUS_RE.search(val_clean):
            if _CSS_URL_RE.search(val_clean):
                omitted_images += 1
                reasons.append("css-background-image")
            continue
        # Validate every url(...) inside the declaration: allow ONLY safe inline
        # raster data URIs (block http://, https://, //, file:, svg data URIs, etc.).
        unsafe_url = False

        def _check_url(match: re.Match[str]) -> str:
            nonlocal unsafe_url, omitted_images
            inner = match.group(1).strip().strip("\"'")
            safe_uri = images.sanitize(inner)
            if safe_uri is None:
                omitted_images += 1
                if _SAFE_DATA_IMAGE_RE.match(inner):
                    reasons.append("css-oversize-image")
                elif inner.lower().startswith("data:image/svg+xml"):
                    reasons.append("css-svg-background")
                else:
                    reasons.append("css-background-image")
                unsafe_url = True
                return ""
            return f"url({safe_uri})"

        val_sanitized = _CSS_URL_RE.sub(_check_url, val_clean)
        if unsafe_url:
            continue
        safe_decls.append(f"{prop_clean}:{val_sanitized}")
    return ";".join(safe_decls), omitted_images, reasons


def _sanitize_attrs(
    tag: str,
    attrs: list[tuple[str, str | None]],
    *,
    images: _SlideImages,
) -> tuple[list[tuple[str, str]], int, list[str]]:
    out: list[tuple[str, str]] = []
    omitted_image_marker: str | None = None
    omitted_count = 0
    omitted_reasons: list[str] = []
    for raw_name, raw_val in attrs:
        if not raw_name:
            continue
        name = raw_name.lower()
        if name.startswith("on"):
            continue
        if name not in _ALLOWED_ATTRS:
            continue
        val = "" if raw_val is None else raw_val

        if name == "src":
            if tag != "img":
                continue
            cleaned_src = val.strip()
            safe_uri = images.sanitize(val)
            if safe_uri is None:
                if cleaned_src:
                    omitted_count += 1
                    if _SAFE_DATA_IMAGE_RE.match(cleaned_src):
                        omitted_image_marker = "oversize"
                        omitted_reasons.append("oversize-image")
                    elif cleaned_src.lower().startswith("data:image/svg+xml"):
                        omitted_image_marker = "svg"
                        omitted_reasons.append("svg-image")
                    else:
                        omitted_image_marker = "blocked"
                        omitted_reasons.append("external-image")
                continue
            out.append(("src", safe_uri))
            continue

        if name == "href":
            if not _SAFE_FRAGMENT_RE.match(val.strip()):
                continue
            out.append(("href", val.strip()))
            continue

        if name == "style":
            safe_style, css_omitted, css_reasons = _sanitize_css_style(
                val, images=images
            )
            omitted_count += css_omitted
            omitted_reasons.extend(css_reasons)
            if safe_style:
                out.append(("style", safe_style))
            continue

        if name == "class":
            tokens = [tok for tok in val.split() if _CLASS_TOKEN_RE.match(tok)]
            if tokens:
                out.append(("class", " ".join(tokens)))
            continue

        if name in {"fill", "stroke", "clip-path", "marker-end", "marker-start"}:
            lowered = val.strip().lower()
            if "url(" in lowered and not _SVG_LOCAL_URL_RE.match(val.strip()):
                omitted_reasons.append("css-background-image")
                continue
            if _CSS_DANGEROUS_RE.search(val):
                continue

        if name == "data-slide" and not val.strip().isdigit():
            continue

        serialized_name = _SVG_ATTR_CASE.get(name, name)
        out.append((serialized_name, val))

    if omitted_image_marker is not None:
        out = [(k, v) for k, v in out if k != "data-image-omitted"]
        out.append(("data-image-omitted", omitted_image_marker))
    return out, omitted_count, omitted_reasons


class _SanitizingSerializer(HTMLParser):
    def __init__(self, *, image_limit: int | None = None) -> None:
        super().__init__(convert_charrefs=False)
        self.images = _SlideImages(limit=image_limit)
        self._out: list[str] = []
        self._drop_depth = 0
        self._open_stack: list[str] = []
        self.omitted_image_count = 0
        self.omitted_reasons: list[str] = []

    def _emit_tag(self, tag: str, attrs: list[tuple[str, str | None]], *, self_closing: bool) -> None:
        if self._drop_depth > 0:
            if not self_closing and tag not in _VOID_TAGS:
                self._drop_depth += 1
            return
        if tag in _DROP_SUBTREE_TAGS:
            if tag in {"video", "audio", "object", "embed", "iframe"}:
                self.omitted_reasons.append("blocked-media")
            if not self_closing and tag not in _VOID_TAGS:
                self._drop_depth = 1
            return
        if tag not in _ALLOWED_TAGS:
            if tag == "image":
                self.omitted_image_count += 1
                self.omitted_reasons.append("svg-image")
            elif tag in {"canvas", "use"}:
                self.omitted_reasons.append("blocked-media")
            return
        safe_attrs, omitted_count, reasons = _sanitize_attrs(
            tag, attrs, images=self.images
        )
        self.omitted_image_count += omitted_count
        self.omitted_reasons.extend(reasons)
        attr_str = "".join(
            f' {k}="{html.escape(v, quote=True)}"' for k, v in safe_attrs
        )
        serialized_tag = _SVG_TAG_CASE.get(tag, tag)
        self._out.append(f"<{serialized_tag}{attr_str}>")
        if tag in _VOID_TAGS:
            return
        if self_closing:
            # A bare <line> would swallow every following bar and label in a chart.
            self._out.append(f"</{serialized_tag}>")
        else:
            self._open_stack.append(serialized_tag)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._emit_tag(tag.lower(), attrs, self_closing=False)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self._emit_tag(tag.lower(), attrs, self_closing=True)

    def handle_endtag(self, tag: str) -> None:
        lowered = tag.lower()
        if self._drop_depth > 0:
            if lowered not in _VOID_TAGS:
                self._drop_depth -= 1
            return
        if lowered not in _ALLOWED_TAGS or lowered in _VOID_TAGS:
            return
        serialized_tag = _SVG_TAG_CASE.get(lowered, lowered)
        if serialized_tag in self._open_stack:
            while self._open_stack:
                top = self._open_stack.pop()
                self._out.append(f"</{top}>")
                if top == serialized_tag:
                    break

    def handle_data(self, data: str) -> None:
        if self._drop_depth > 0:
            return
        self._out.append(html.escape(data, quote=False))

    def handle_entityref(self, name: str) -> None:
        if self._drop_depth > 0:
            return
        self._out.append(f"&{name};")

    def handle_charref(self, name: str) -> None:
        if self._drop_depth > 0:
            return
        self._out.append(f"&#{name};")

    def result(self) -> str:
        while self._open_stack:
            self._out.append(f"</{self._open_stack.pop()}>")
        return "".join(self._out)


def sanitize_slide_html_with_report(
    fragment: str,
    *,
    max_chars: int = MAX_SLIDE_HTML_CHARS,
) -> SanitizedSlideHtml:
    """Strictly sanitize a slide HTML fragment and report any omitted images or truncation."""
    parser = _SanitizingSerializer()
    parser.feed(fragment)
    parser.close()
    cleaned = parser.result()
    if len(cleaned) <= max_chars:
        return SanitizedSlideHtml(
            html=cleaned,
            omitted_images=parser.omitted_image_count,
            truncated=False,
            omitted_reasons=tuple(dict.fromkeys(parser.omitted_reasons)),
        )

    # Reserve space for the entire slide first. Many individually small photos
    # can exceed the bridge limit together, so share the remainder across them.
    markup_chars = len(cleaned) - parser.images.chars
    image_limit = max(0, max_chars - markup_chars) // max(1, parser.images.count)
    compact_parser = _SanitizingSerializer(image_limit=image_limit)
    compact_parser.feed(fragment)
    compact_parser.close()
    cleaned = compact_parser.result()
    compact_reasons = tuple(dict.fromkeys(compact_parser.omitted_reasons))
    if len(cleaned) <= max_chars:
        return SanitizedSlideHtml(
            html=cleaned,
            omitted_images=compact_parser.omitted_image_count,
            truncated=False,
            omitted_reasons=compact_reasons,
        )

    # Final defensive ceiling: never exceed max_chars; explicitly flag truncation.
    return SanitizedSlideHtml(
        html=cleaned[:max_chars],
        omitted_images=compact_parser.omitted_image_count,
        truncated=True,
        omitted_reasons=compact_reasons,
    )


def sanitize_slide_html(fragment: str, *, max_chars: int = MAX_SLIDE_HTML_CHARS) -> str:
    """Strictly sanitize a slide HTML fragment and keep it under ``max_chars``."""
    return sanitize_slide_html_with_report(fragment, max_chars=max_chars).html


class _SlideExtractor(HTMLParser):
    """Extract each ``<div class="slide" ...>`` inside ``.slide-container[data-slide]``."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self.slides: dict[int, str] = {}
        self._current_slide_index: int | None = None
        self._container_depth = 0
        self._capturing_slide = False
        self._slide_depth = 0
        self._buf: list[str] = []

    def _serialize_start(self, tag: str, attrs: list[tuple[str, str | None]], *, self_closing: bool) -> str:
        attr_str = "".join(
            f' {k}="{html.escape("" if v is None else v, quote=True)}"' for k, v in attrs
        )
        return f"<{tag}{attr_str}/>" if self_closing else f"<{tag}{attr_str}>"

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        lowered = tag.lower()
        attr_map = {k.lower(): ("" if v is None else v) for k, v in attrs if k}
        classes = set(attr_map.get("class", "").split())

        if self._capturing_slide:
            self._buf.append(self._serialize_start(tag, attrs, self_closing=False))
            if lowered not in _VOID_TAGS:
                self._slide_depth += 1
            return

        if self._current_slide_index is not None:
            if lowered == "div" and "slide" in classes:
                self._capturing_slide = True
                self._slide_depth = 1
                merged_attrs = list(attrs)
                if "data-slide" not in attr_map:
                    merged_attrs.append(("data-slide", str(self._current_slide_index)))
                self._buf = [self._serialize_start(tag, merged_attrs, self_closing=False)]
                return
            if lowered not in _VOID_TAGS:
                self._container_depth += 1
            return

        if lowered == "div" and "slide-container" in classes:
            raw_idx = attr_map.get("data-slide", "").strip()
            if raw_idx.isdigit():
                self._current_slide_index = int(raw_idx)
                self._container_depth = 1

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if self._capturing_slide:
            self._buf.append(self._serialize_start(tag, attrs, self_closing=True))

    def handle_endtag(self, tag: str) -> None:
        lowered = tag.lower()
        if lowered in _VOID_TAGS:
            return
        if self._capturing_slide:
            self._buf.append(f"</{tag}>")
            self._slide_depth -= 1
            if self._slide_depth <= 0:
                if self._current_slide_index is not None:
                    self.slides[self._current_slide_index] = "".join(self._buf)
                self._capturing_slide = False
                self._buf = []
            return
        if self._current_slide_index is not None:
            self._container_depth -= 1
            if self._container_depth <= 0:
                self._current_slide_index = None
                self._container_depth = 0

    def handle_data(self, data: str) -> None:
        if self._capturing_slide:
            self._buf.append(data)

    def handle_entityref(self, name: str) -> None:
        if self._capturing_slide:
            self._buf.append(f"&{name};")

    def handle_charref(self, name: str) -> None:
        if self._capturing_slide:
            self._buf.append(f"&#{name};")


def extract_slide_html_reports(
    full_html: str,
    *,
    max_slide_chars: int = MAX_SLIDE_HTML_CHARS,
) -> dict[int, SanitizedSlideHtml]:
    """Extract and sanitize each slide's HTML along with completeness metadata."""
    extractor = _SlideExtractor()
    extractor.feed(full_html)
    extractor.close()
    return {
        slide_index: sanitize_slide_html_with_report(raw_slide, max_chars=max_slide_chars)
        for slide_index, raw_slide in extractor.slides.items()
    }


def extract_slide_html_map(
    full_html: str,
    *,
    max_slide_chars: int = MAX_SLIDE_HTML_CHARS,
) -> dict[int, str]:
    """Extract and sanitize each slide's ``<div class="slide" data-slide="N">`` HTML."""
    return {
        slide_index: report.html
        for slide_index, report in extract_slide_html_reports(
            full_html, max_slide_chars=max_slide_chars
        ).items()
    }
