"""Strict HTML sanitizer and per-slide extractor for officecli HTML output.

Untrusted .pptx files may contain crafted links, scripts, event handlers, or
external tracking URLs. This module strips all active content and external URLs
while preserving safe inline slide geometry/typography styling and ``data-slide``
/ ``data-path`` attributes for interactive canvas editing, and bounds every slide
string safely below the Electron bridge's 500,000-character string ceiling.
"""

from __future__ import annotations

import html
import re
from html.parser import HTMLParser

# Well below Electron bridge's MAX_BRIDGE_STRING_CHARS (500_000).
MAX_SLIDE_HTML_CHARS = 380_000
MAX_INLINE_DATA_URI_CHARS = 180_000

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


def _sanitize_data_image_uri(value: str, *, allow_large: bool = True) -> str | None:
    cleaned = value.strip()
    if not _SAFE_DATA_IMAGE_RE.match(cleaned):
        return None
    compact = re.sub(r"\s+", "", cleaned)
    if not allow_large and len(compact) > MAX_INLINE_DATA_URI_CHARS:
        return None
    return compact


def _sanitize_css_style(style_value: str, *, allow_large_data_uri: bool = True) -> str:
    stripped = _CSS_COMMENT_RE.sub("", style_value)
    safe_decls: list[str] = []
    for raw_decl in stripped.split(";"):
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
            continue
        # Validate every url(...) inside the declaration: allow ONLY safe inline
        # raster data URIs (block http://, https://, //, file:, svg data URIs, etc.).
        unsafe_url = False

        def _check_url(match: re.Match[str]) -> str:
            nonlocal unsafe_url
            inner = match.group(1).strip().strip("\"'")
            safe_uri = _sanitize_data_image_uri(inner, allow_large=allow_large_data_uri)
            if safe_uri is None:
                unsafe_url = True
                return ""
            return f"url({safe_uri})"

        val_sanitized = _CSS_URL_RE.sub(_check_url, val_clean)
        if unsafe_url:
            continue
        safe_decls.append(f"{prop_clean}:{val_sanitized}")
    return ";".join(safe_decls)


def _sanitize_attrs(
    tag: str,
    attrs: list[tuple[str, str | None]],
    *,
    allow_large_data_uri: bool = True,
) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    omitted_image = False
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
            safe_uri = _sanitize_data_image_uri(val, allow_large=allow_large_data_uri)
            if safe_uri is None:
                if _SAFE_DATA_IMAGE_RE.match(val.strip()):
                    omitted_image = True
                continue
            out.append(("src", safe_uri))
            continue

        if name == "href":
            if not _SAFE_FRAGMENT_RE.match(val.strip()):
                continue
            out.append(("href", val.strip()))
            continue

        if name == "style":
            safe_style = _sanitize_css_style(val, allow_large_data_uri=allow_large_data_uri)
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
                continue
            if _CSS_DANGEROUS_RE.search(val):
                continue

        if name == "data-slide" and not val.strip().isdigit():
            continue

        serialized_name = _SVG_ATTR_CASE.get(name, name)
        out.append((serialized_name, val))

    if omitted_image:
        out.append(("data-image-omitted", "oversize"))
    return out


class _SanitizingSerializer(HTMLParser):
    def __init__(self, *, allow_large_data_uri: bool = True) -> None:
        super().__init__(convert_charrefs=False)
        self._allow_large_data_uri = allow_large_data_uri
        self._out: list[str] = []
        self._drop_depth = 0
        self._open_stack: list[str] = []

    def _emit_tag(self, tag: str, attrs: list[tuple[str, str | None]], *, self_closing: bool) -> None:
        if self._drop_depth > 0:
            if not self_closing and tag not in _VOID_TAGS:
                self._drop_depth += 1
            return
        if tag in _DROP_SUBTREE_TAGS:
            if not self_closing and tag not in _VOID_TAGS:
                self._drop_depth = 1
            return
        if tag not in _ALLOWED_TAGS:
            return
        safe_attrs = _sanitize_attrs(tag, attrs, allow_large_data_uri=self._allow_large_data_uri)
        attr_str = "".join(
            f' {k}="{html.escape(v, quote=True)}"' for k, v in safe_attrs
        )
        serialized_tag = _SVG_TAG_CASE.get(tag, tag)
        if self_closing or tag in _VOID_TAGS:
            self._out.append(f"<{serialized_tag}{attr_str}>")
        else:
            self._open_stack.append(serialized_tag)
            self._out.append(f"<{serialized_tag}{attr_str}>")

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


def sanitize_slide_html(fragment: str, *, max_chars: int = MAX_SLIDE_HTML_CHARS) -> str:
    """Strictly sanitize a slide HTML fragment and keep it under ``max_chars``."""
    parser = _SanitizingSerializer(allow_large_data_uri=True)
    parser.feed(fragment)
    parser.close()
    cleaned = parser.result()
    if len(cleaned) <= max_chars:
        return cleaned

    # Re-sanitize omitting oversized inline base64 images to stay well under
    # Electron bridge's 500,000-character string cap without corrupting HTML.
    compact_parser = _SanitizingSerializer(allow_large_data_uri=False)
    compact_parser.feed(fragment)
    compact_parser.close()
    cleaned = compact_parser.result()
    if len(cleaned) <= max_chars:
        return cleaned

    # Final defensive ceiling: never exceed max_chars.
    return cleaned[:max_chars]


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


def extract_slide_html_map(
    full_html: str,
    *,
    max_slide_chars: int = MAX_SLIDE_HTML_CHARS,
) -> dict[int, str]:
    """Extract and sanitize each slide's ``<div class="slide" data-slide="N">`` HTML."""
    extractor = _SlideExtractor()
    extractor.feed(full_html)
    extractor.close()
    return {
        slide_index: sanitize_slide_html(raw_slide, max_chars=max_slide_chars)
        for slide_index, raw_slide in extractor.slides.items()
    }
