"""Pure Jira Cloud ADF/Markdown conversion, priority mapping, timestamps, and external reporter helpers.

Security invariants:
- Jira text is untrusted external data. Only ``http://`` and ``https://`` URLs are preserved in
  converted links; avatar URLs require ``https://`` (or loopback ``http://`` for local test servers).
- External reporter records NEVER read or store email addresses and NEVER auto-match Lens users
  or agents by name or email. The immutable key is ``(source, site, accountId)``.
"""
from __future__ import annotations

import hashlib
import json
import re
import urllib.parse
from datetime import datetime, timezone
from typing import Any


_JIRA_PRIORITY_TO_BOARD: dict[str, str] = {
    "lowest": "low",
    "low": "low",
    "trivial": "low",
    "minor": "low",
    "medium": "medium",
    "normal": "medium",
    "high": "high",
    "major": "high",
    "highest": "urgent",
    "critical": "urgent",
    "blocker": "urgent",
    "urgent": "urgent",
}

_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_BULLET_RE = re.compile(r"^[-*+]\s+(.+)$")
_ORDERED_RE = re.compile(r"^\d+\.\s+(.+)$")
_RULE_RE = re.compile(r"^(?:-{3,}|\*{3,}|_{3,})\s*$")
_FENCE_RE = re.compile(r"^(`{3,})(.*)$")


def jira_priority_to_board(raw_priority: Any) -> str:
    """Map a Jira priority field (dict with ``name`` or string) to a Lens priority."""
    if isinstance(raw_priority, dict):
        name = str(raw_priority.get("name") or "").strip().lower()
    else:
        name = str(raw_priority or "").strip().lower()
    return _JIRA_PRIORITY_TO_BOARD.get(name, "medium")


def parse_jira_timestamp_ms(raw: Any) -> int | None:
    """Parse Jira Cloud ISO-8601 timestamps (e.g. ``2026-12-28T07:15:00.123+0000``) to epoch ms."""
    text = str(raw or "").strip()
    if not text:
        return None
    normalized = text
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    elif re.search(r"[+-]\d{4}$", normalized):
        normalized = normalized[:-5] + normalized[-5:-2] + ":" + normalized[-2:]
    try:
        dt = datetime.fromisoformat(normalized)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(round(dt.timestamp() * 1000.0))


def adf_digest(raw_desc: Any) -> str:
    """Deterministic SHA-256 digest of a raw Jira ADF description value (empty string when absent)."""
    if raw_desc is None or raw_desc == "":
        return ""
    encoded = json.dumps(raw_desc, separators=(",", ":"), sort_keys=True, ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _safe_web_url(raw_url: Any, *, require_https: bool = False) -> str:
    text = str(raw_url or "").strip()
    if not text or len(text) > 2048:
        return ""
    try:
        parsed = urllib.parse.urlsplit(text)
    except ValueError:
        return ""
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if scheme == "https" and host:
        return text
    if scheme == "http" and host:
        if not require_https or host in ("127.0.0.1", "localhost", "::1"):
            return text
    return ""


def extract_external_reporter(fields: dict[str, Any], site_url: str) -> dict[str, str] | None:
    """Extract a minimal external reporter record from Jira ``creator`` or ``reporter``.

    Stores ONLY ``source``, ``site``, ``accountId``, ``displayName``, and safe ``avatarUrl``.
    NEVER stores email and NEVER matches to a Lens person by name or email.
    """
    raw = fields.get("creator")
    if not isinstance(raw, dict) or (
        not str(raw.get("accountId") or "").strip() and not str(raw.get("displayName") or "").strip()
    ):
        raw = fields.get("reporter")
    if not isinstance(raw, dict):
        return None
    account_id = str(raw.get("accountId") or "").strip()[:128]
    display_name = str(raw.get("displayName") or "").strip()[:200]
    if not account_id and not display_name:
        return None
    avatar_url = ""
    avatars = raw.get("avatarUrls")
    if isinstance(avatars, dict):
        for size_key in ("48x48", "32x32", "24x24", "16x16"):
            candidate = _safe_web_url(avatars.get(size_key), require_https=True)
            if candidate:
                avatar_url = candidate
                break
        if not avatar_url:
            for val in avatars.values():
                candidate = _safe_web_url(val, require_https=True)
                if candidate:
                    avatar_url = candidate
                    break
    return {
        "source": "jira",
        "site": str(site_url or "").strip().rstrip("/"),
        "accountId": account_id,
        "displayName": display_name,
        "avatarUrl": avatar_url,
    }


def format_external_reporter_label(reporter: dict[str, Any] | None) -> str:
    """Render an external Jira reporter as ``<displayName>, Jira`` (or ``Jira`` when unnamed)."""
    if not isinstance(reporter, dict):
        return ""
    name = str(reporter.get("displayName") or "").strip()
    if name:
        return f"{name}, Jira"
    return "Jira"


def _extract_safe_jira_avatar(raw_user: dict[str, Any]) -> str:
    avatars = raw_user.get("avatarUrls")
    if isinstance(avatars, dict):
        for size_key in ("48x48", "32x32", "24x24", "16x16"):
            candidate = _safe_web_url(avatars.get(size_key), require_https=True)
            if candidate:
                return candidate
        for val in avatars.values():
            candidate = _safe_web_url(val, require_https=True)
            if candidate:
                return candidate
    direct = _safe_web_url(raw_user.get("avatarUrl"), require_https=True)
    return direct or ""


MAX_JIRA_ACCOUNT_ID_LEN = 128


def _parse_jira_account_id(raw_value: Any) -> str | None:
    """Validate a Jira Cloud accountId strictly as a non-empty string within the length limit."""
    if not isinstance(raw_value, str):
        return None
    cleaned = raw_value.strip()
    if not cleaned or len(cleaned) > MAX_JIRA_ACCOUNT_ID_LEN:
        return None
    return cleaned


def parse_jira_assignee_field(
    fields: dict[str, Any], site_url: str = ""
) -> tuple[str, dict[str, str] | None]:
    """Classify Jira ``fields['assignee']`` without collapsing absent or malformed payloads to null.

    Returns ``(state, record)`` where ``state`` is one of:
    - ``"absent"``: ``'assignee'`` key was omitted from ``fields`` (partial payload; preserve state)
    - ``"cleared"``: ``fields['assignee'] is None`` (explicit JSON ``null``; unassigned in Jira)
    - ``"valid"``: dict with a non-empty string ``accountId`` within length limits
    - ``"malformed"``: non-null non-dict or dict with missing/invalid ``accountId`` (preserve state)
    """
    if not isinstance(fields, dict) or "assignee" not in fields:
        return "absent", None
    raw = fields.get("assignee")
    if raw is None:
        return "cleared", None
    if not isinstance(raw, dict):
        return "malformed", None
    account_id = _parse_jira_account_id(raw.get("accountId"))
    if not account_id:
        return "malformed", None
    raw_display = raw.get("displayName")
    display_name = raw_display.strip()[:200] if isinstance(raw_display, str) else ""
    return "valid", {
        "source": "jira",
        "site": str(site_url or "").strip().rstrip("/"),
        "accountId": account_id,
        "displayName": display_name,
        "avatarUrl": _extract_safe_jira_avatar(raw),
    }


def extract_jira_assignee(fields: dict[str, Any], site_url: str = "") -> dict[str, str] | None:
    """Extract a minimal Jira assignee record from ``fields['assignee']``.

    Stores ONLY ``source``, ``site``, ``accountId``, ``displayName``, and safe ``avatarUrl``.
    NEVER reads or stores email addresses and NEVER auto-matches Lens users by name or email.
    """
    _state, record = parse_jira_assignee_field(fields, site_url)
    return record


def normalize_jira_assignable_user(raw: Any) -> dict[str, str] | None:
    """Normalize one Jira Cloud assignable user entry, dropping email and non-human accounts."""
    if not isinstance(raw, dict):
        return None
    if raw.get("active") is False:
        return None
    raw_type = raw.get("accountType")
    if raw_type is not None:
        if not isinstance(raw_type, str):
            return None
        account_type = raw_type.strip().lower()
        if account_type and account_type != "atlassian":
            return None
    account_id = _parse_jira_account_id(raw.get("accountId"))
    if not account_id:
        return None
    raw_display = raw.get("displayName")
    display_name = (raw_display.strip()[:200] if isinstance(raw_display, str) else "") or account_id
    return {
        "accountId": account_id,
        "displayName": display_name,
        "avatarUrl": _extract_safe_jira_avatar(raw),
    }


def adf_to_markdown(raw_desc: Any) -> tuple[str, bool]:
    """Convert a Jira Cloud ADF document (or plain string) to readable Markdown.

    Returns ``(markdown_text, lossy)`` where ``lossy`` is ``True`` whenever the source ADF
    contained formatting or node types (tables, panels, media, mentions, colors, unknown nodes)
    that cannot be round-tripped back to Jira without degrading formatting.
    """
    if raw_desc is None:
        return "", False
    if isinstance(raw_desc, str):
        return raw_desc.replace("\r\n", "\n").replace("\r", "\n").strip(), False
    if not isinstance(raw_desc, dict):
        return str(raw_desc).strip(), True

    lossy = False

    def _render_inline(nodes: Any) -> str:
        nonlocal lossy
        if not isinstance(nodes, list):
            return ""
        parts: list[str] = []
        for node in nodes:
            if not isinstance(node, dict):
                continue
            ntype = str(node.get("type") or "")
            attrs = node.get("attrs") if isinstance(node.get("attrs"), dict) else {}
            if ntype == "text":
                txt = str(node.get("text") or "")
                marks = node.get("marks") if isinstance(node.get("marks"), list) else []
                for mark in marks:
                    if not isinstance(mark, dict):
                        continue
                    mtype = str(mark.get("type") or "")
                    mattrs = mark.get("attrs") if isinstance(mark.get("attrs"), dict) else {}
                    if mtype == "code":
                        ticks = "``" if "`" in txt else "`"
                        txt = f"{ticks}{txt}{ticks}"
                    elif mtype == "strong":
                        txt = f"**{txt}**"
                    elif mtype == "em":
                        txt = f"*{txt}*"
                    elif mtype == "strike":
                        txt = f"~~{txt}~~"
                    elif mtype == "link":
                        href = _safe_web_url(mattrs.get("href"))
                        if href:
                            txt = f"[{txt or href}]({href})"
                        else:
                            lossy = True
                    else:
                        lossy = True
                parts.append(txt)
            elif ntype == "hardBreak":
                parts.append("\n")
            elif ntype == "mention":
                lossy = True
                label = str(attrs.get("text") or "").strip()
                if label:
                    parts.append(label if label.startswith("@") else f"@{label}")
            elif ntype == "emoji":
                lossy = True
                parts.append(str(attrs.get("text") or attrs.get("shortName") or ""))
            elif ntype in ("inlineCard", "blockCard", "embedCard"):
                lossy = True
                href = _safe_web_url(attrs.get("url"))
                if href:
                    parts.append(href)
            elif ntype == "status":
                lossy = True
                label = str(attrs.get("text") or "").strip()
                if label:
                    parts.append(f"[{label}]")
            elif ntype == "date":
                lossy = True
                raw_ts = attrs.get("timestamp")
                try:
                    sec = float(str(raw_ts))
                    if sec > 1e11:
                        sec /= 1000.0
                    parts.append(datetime.fromtimestamp(sec, tz=timezone.utc).strftime("%Y-%m-%d"))
                except (TypeError, ValueError, OSError):
                    if raw_ts is not None:
                        parts.append(str(raw_ts))
            elif ntype == "media":
                lossy = True
                alt = str(attrs.get("alt") or attrs.get("id") or "").strip()
                parts.append(f"[attachment: {alt}]" if alt else "[attachment]")
            else:
                lossy = True
                inner = _render_inline(node.get("content"))
                if inner:
                    parts.append(inner)
                elif attrs.get("text"):
                    parts.append(str(attrs.get("text")))
        return "".join(parts)

    def _render_blocks(nodes: Any, *, indent: str = "") -> list[str]:
        nonlocal lossy
        if not isinstance(nodes, list):
            return []
        blocks: list[str] = []
        for node in nodes:
            if not isinstance(node, dict):
                continue
            ntype = str(node.get("type") or "")
            attrs = node.get("attrs") if isinstance(node.get("attrs"), dict) else {}
            content = node.get("content")
            if ntype == "paragraph":
                text = _render_inline(content).strip()
                if text:
                    lines = [f"{indent}{line}" for line in text.split("\n")]
                    blocks.append("\n".join(lines))
            elif ntype == "heading":
                raw_lvl = attrs.get("level", 1)
                lvl = max(1, min(6, int(raw_lvl))) if isinstance(raw_lvl, int) else 1
                text = _render_inline(content).strip()
                if text:
                    blocks.append(f"{indent}{'#' * lvl} {text}")
            elif ntype == "codeBlock":
                lang = re.sub(r"[^A-Za-z0-9_+#.-]", "", str(attrs.get("language") or "").strip())
                code = _render_inline(content)
                fence = "````" if "```" in code else "```"
                body_lines = [f"{indent}{fence}{lang}"]
                if code:
                    body_lines.extend(f"{indent}{line}" for line in code.split("\n"))
                body_lines.append(f"{indent}{fence}")
                blocks.append("\n".join(body_lines))
            elif ntype == "blockquote":
                inner = "\n\n".join(_render_blocks(content))
                if inner:
                    quoted = "\n".join(f"{indent}> {line}" if line else f"{indent}>" for line in inner.split("\n"))
                    blocks.append(quoted)
            elif ntype == "rule":
                blocks.append(f"{indent}---")
            elif ntype in ("bulletList", "orderedList"):
                items_out: list[str] = []
                order_start = attrs.get("order", 1)
                idx = int(order_start) if isinstance(order_start, int) and order_start > 0 else 1
                for item_node in content if isinstance(content, list) else []:
                    if not isinstance(item_node, dict):
                        continue
                    prefix = f"{idx}. " if ntype == "orderedList" else "- "
                    idx += 1
                    item_blocks = _render_blocks(item_node.get("content"), indent="")
                    if not item_blocks:
                        continue
                    first_lines = item_blocks[0].split("\n")
                    rendered = [f"{indent}{prefix}{first_lines[0]}"]
                    cont_indent = indent + " " * len(prefix)
                    for extra in first_lines[1:]:
                        rendered.append(f"{cont_indent}{extra}")
                    for sub_blk in item_blocks[1:]:
                        for sub_line in sub_blk.split("\n"):
                            rendered.append(f"{cont_indent}{sub_line}")
                    items_out.append("\n".join(rendered))
                if items_out:
                    blocks.append("\n".join(items_out))
            elif ntype == "table":
                lossy = True
                rows_out: list[str] = []
                for row_node in content if isinstance(content, list) else []:
                    if not isinstance(row_node, dict) or row_node.get("type") != "tableRow":
                        continue
                    cells: list[str] = []
                    for cell_node in row_node.get("content") if isinstance(row_node.get("content"), list) else []:
                        if not isinstance(cell_node, dict):
                            continue
                        cell_text = " ".join(
                            " ".join(_render_blocks(cell_node.get("content"))).split()
                        ).replace("|", "\\|")
                        cells.append(cell_text)
                    if cells:
                        rows_out.append(f"{indent}| " + " | ".join(cells) + " |")
                        if len(rows_out) == 1:
                            rows_out.append(f"{indent}| " + " | ".join("---" for _ in cells) + " |")
                if rows_out:
                    blocks.append("\n".join(rows_out))
            elif ntype in ("panel", "expand", "nestedExpand"):
                lossy = True
                title = str(attrs.get("title") or "").strip()
                inner_blocks = _render_blocks(content, indent=indent)
                if title:
                    blocks.append(f"{indent}**{title}**")
                blocks.extend(inner_blocks)
            elif ntype in ("mediaSingle", "mediaGroup"):
                lossy = True
                media_text = _render_inline(content).strip() or "[attachment]"
                blocks.append(f"{indent}{media_text}")
            elif ntype in ("blockCard", "embedCard"):
                lossy = True
                href = _safe_web_url(attrs.get("url"))
                if href:
                    blocks.append(f"{indent}{href}")
            else:
                lossy = True
                if isinstance(content, list):
                    sub = _render_blocks(content, indent=indent)
                    if sub:
                        blocks.extend(sub)
                    else:
                        inline = _render_inline(content).strip()
                        if inline:
                            blocks.append(f"{indent}{inline}")
                elif attrs.get("text"):
                    blocks.append(f"{indent}{str(attrs.get('text')).strip()}")
        return blocks

    if raw_desc.get("type") == "doc":
        rendered = "\n\n".join(_render_blocks(raw_desc.get("content"))).strip()
    else:
        lossy = True
        rendered = "\n\n".join(_render_blocks([raw_desc])).strip()
    return rendered, lossy


def _paragraph_node(lines: list[str]) -> dict[str, Any]:
    para_content: list[dict[str, Any]] = []
    for idx, line in enumerate(lines):
        if idx > 0:
            para_content.append({"type": "hardBreak"})
        if line:
            para_content.append({"type": "text", "text": line[:10000]})
    return {"type": "paragraph", "content": para_content}


def text_to_adf(text: str) -> dict[str, Any]:
    """Convert plain text or common Markdown blocks into valid Jira Cloud ADF."""
    clean = str(text or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not clean:
        return {"type": "doc", "version": 1, "content": []}

    lines = clean.split("\n")
    content: list[dict[str, Any]] = []
    i = 0
    n = len(lines)

    while i < n:
        line = lines[i]
        if not line.strip():
            i += 1
            continue

        fence_m = _FENCE_RE.match(line.strip())
        if fence_m:
            fence = fence_m.group(1)
            lang = fence_m.group(2).strip()
            code_lines: list[str] = []
            i += 1
            while i < n and not lines[i].strip().startswith(fence):
                code_lines.append(lines[i])
                i += 1
            if i < n:
                i += 1
            node: dict[str, Any] = {
                "type": "codeBlock",
                "content": [{"type": "text", "text": "\n".join(code_lines)[:50000]}],
            }
            if lang:
                node["attrs"] = {"language": lang[:40]}
            content.append(node)
            continue

        heading_m = _HEADING_RE.match(line)
        if heading_m:
            lvl = len(heading_m.group(1))
            htext = heading_m.group(2).strip()
            content.append(
                {
                    "type": "heading",
                    "attrs": {"level": lvl},
                    "content": [{"type": "text", "text": htext[:10000]}],
                }
            )
            i += 1
            continue

        if _RULE_RE.match(line.strip()):
            content.append({"type": "rule"})
            i += 1
            continue

        if line.lstrip().startswith(">"):
            quote_lines: list[str] = []
            while i < n and lines[i].lstrip().startswith(">"):
                stripped = lines[i].lstrip()[1:]
                quote_lines.append(stripped[1:] if stripped.startswith(" ") else stripped)
                i += 1
            quote_doc = text_to_adf("\n".join(quote_lines))
            if quote_doc.get("content"):
                content.append({"type": "blockquote", "content": quote_doc["content"]})
            continue

        if _BULLET_RE.match(line.strip()):
            items: list[dict[str, Any]] = []
            while i < n:
                bm = _BULLET_RE.match(lines[i].strip())
                if not bm:
                    break
                items.append({"type": "listItem", "content": [_paragraph_node([bm.group(1)])]})
                i += 1
            content.append({"type": "bulletList", "content": items})
            continue

        if _ORDERED_RE.match(line.strip()):
            items = []
            while i < n:
                om = _ORDERED_RE.match(lines[i].strip())
                if not om:
                    break
                items.append({"type": "listItem", "content": [_paragraph_node([om.group(1)])]})
                i += 1
            content.append({"type": "orderedList", "content": items})
            continue

        para_lines: list[str] = []
        while i < n and lines[i].strip():
            cur = lines[i]
            if (
                _FENCE_RE.match(cur.strip())
                or _HEADING_RE.match(cur)
                or _RULE_RE.match(cur.strip())
                or cur.lstrip().startswith(">")
                or _BULLET_RE.match(cur.strip())
                or _ORDERED_RE.match(cur.strip())
            ):
                break
            para_lines.append(cur)
            i += 1
        if para_lines:
            content.append(_paragraph_node(para_lines))

    return {"type": "doc", "version": 1, "content": content}
