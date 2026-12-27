"""What a found job says about itself, and the messages it really sent.

Everything here is read, never guessed: a fact that is not written down in the
unit, in its program or in the Nexus record of notifications stays ``None``.
"""
from __future__ import annotations

import logging
import re
import shlex
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable, Iterable

logger = logging.getLogger(__name__)

DAY_MS = 24 * 60 * 60 * 1000
_PAGE_SIZE = 200
_MAX_PAGES = 25
_SHOWN_MESSAGES = 6
_MARKED_MESSAGES = 288
_TEXT_LIMIT = 240

_LABEL = r"([A-Za-z0-9][\w.:-]{0,95})"
_SCRIPT = re.compile(r"\.(?:py|sh|js|mjs|cjs|ts|rb|pl)\Z")
_TECHNICAL = re.compile(r"://|localhost|\d+\.\d+\.\d+|->|@|:\d{2,5}\b|\b[A-Z]{1,5}-\d+\b")
_WEB_SERVER = re.compile(
    r"HTTPServer\b|\bhttp\.server\b|\bcreateServer\(|\buvicorn\b|\bFlask\(|\bFastAPI\(|\bexpress\(\)")
_WEB_PAGE = re.compile(r"text/html|\brender_template\(|\bHTMLResponse\b", re.I)
_SENDS = re.compile(
    r"[\"'](?:notify|dm|publish)[\"']"
    r"|\bnexus\w*[\"'}]*\s+(?:-{1,2}[\w-]+\s+)*(?:notify|dm|push|publish|msg)\b"
    r"|\.(?:dm|dmById|dm_by_id|notify|notify_agent|publish)\(",
    re.I)


def shell_value(corpus: str, name: str) -> str | None:
    """The one plain value a shell variable is given, or its written default."""
    found = re.findall(r"^\s*(?:export\s+|readonly\s+)?" + re.escape(name) + r"=(\S+)", corpus, re.M)
    if len(found) != 1:
        return None
    match = re.fullmatch(r"[\"']?(?:\$\{\w+:-)?" + _LABEL + r"\}?[\"']?", found[0])
    return match[1] if match else None


def message_source(corpus: str) -> tuple[str | None, bool]:
    """Return ``(source, declared)`` for the job's notify calls.

    The source counts only when every notify call names the same one. ``declared``
    says whether any call names a source at all.
    """
    names: set[str | None] = set()
    pattern = r"--source(?:[\"']\s*,\s*[\"']|[= ]+[\"']?)(?:" + _LABEL + r"|\$\{?(\w+))"
    for match in re.finditer(pattern, corpus):
        if not re.search(r"\bnotify\b", corpus[max(0, match.start() - 300):match.start()]):
            continue
        names.add(match[1] or shell_value(corpus, match[2]))
    return (next(iter(names)) if len(names) == 1 else None), bool(names)


def sends_messages(corpus: str) -> bool:
    return bool(_SENDS.search(corpus))


def serves_web_page(corpus: str) -> bool:
    """A program that opens a web server and answers with pages waits for a reader."""
    return bool(_WEB_SERVER.search(corpus) and _WEB_PAGE.search(corpus))


def script_label(command: str) -> str | None:
    """The program behind a job as ``folder/file``, without its full path."""
    try:
        words = shlex.split(command)
    except ValueError:
        return None
    for word in words[:12]:
        path = Path(word)
        if _SCRIPT.search(path.name):
            return "/".join(part for part in (path.parent.name, path.name) if part)
    path = Path(words[0]) if words else None
    if path is None or not path.is_absolute() or path.parent.name in ("bin", "sbin"):
        return path.name if path is not None and path.is_absolute() else None
    return f"{path.parent.name}/{path.name}"


def plain_sentence(text: str | None, unit_stem: str) -> str | None:
    """Turn a unit's ``Description=`` into one plain sentence."""
    value = " ".join((text or "").split())
    if not value or value.casefold().removesuffix(".service") == unit_stem.casefold():
        return None
    if value.casefold().startswith(unit_stem.casefold() + ":"):
        value = value[len(unit_stem) + 1:].strip()
    value = re.sub(r"\s*\(([^()]*)\)", lambda m: "" if _TECHNICAL.search(m[1]) else m[0], value)
    value = re.sub(r"\s+[\u2013\u2014]\s+", ", ", value).strip(" ,;:")
    if not value or re.search(r"%[A-Za-z]", value):
        return None
    value = value[0].upper() + value[1:]
    return value if value[-1] in ".!?" else value + "."


def declared_text(value: str | None) -> str | None:
    text = " ".join((value or "").split()).strip("\"' ")
    return text[:120] or None


def declared_condition(value: str | None) -> str | None:
    text = declared_text(value)
    if text is None:
        return None
    return re.sub(r"^only if\s+", "", text, flags=re.I).rstrip(".") or None


def _message_text(row: dict[str, Any]) -> str:
    for candidate in (row.get("summary"), *str(row.get("body") or "").splitlines()):
        text = " ".join(str(candidate or "").split())
        if text:
            return text if len(text) <= _TEXT_LIMIT else text[:_TEXT_LIMIT - 1].rstrip() + "\u2026"
    return ""


async def read_recent_notifications(
    get_nexus: Callable[[], Awaitable[Any]],
    *,
    now_ms: int | None = None,
) -> list[dict[str, Any]] | None:
    """Every notification of the last day, or ``None`` when the day is not complete."""
    since = (int(time.time() * 1000) if now_ms is None else now_ms) - DAY_MS
    transport = await (await get_nexus())._transport()
    seen: dict[str, dict[str, Any]] = {}
    before: int | None = None
    for _ in range(_MAX_PAGES):
        params = {"limit": _PAGE_SIZE, **({} if before is None else {"before": before})}
        page = await transport.get("/api/v1/notifications", params=params)
        if not isinstance(page, list):
            return None
        known = len(seen)
        for row in page:
            when = row.get("when") if isinstance(row, dict) else None
            if not isinstance(when, int) or isinstance(when, bool) or not row.get("notifId"):
                return None
            seen.setdefault(str(row["notifId"]), row)
        oldest = min((row["when"] for row in page), default=since - 1)
        if len(page) < _PAGE_SIZE or oldest < since:
            return [row for row in seen.values() if row["when"] >= since]
        if len(seen) == known:
            return None
        # One past the oldest, so rows of the same moment are not skipped.
        before = oldest + 1
    return None


def attach_messages(
    rows: Iterable[dict[str, Any]], notifications: list[dict[str, Any]] | None,
) -> frozenset[str]:
    """Give each found job the messages sent under its own source name.

    Returns the source names the jobs send under."""
    rows = list(rows)
    by_source: dict[str, list[dict[str, Any]]] = {}
    for item in notifications or ():
        source = item.get("source")
        if isinstance(source, str) and source:
            by_source.setdefault(source, []).append(item)
    chosen: list[tuple[dict[str, Any], str | None]] = []
    for row in rows:
        source, unit_name = row.pop("_source", None), row.pop("_source_by_name", None)
        if source is None and unit_name in by_source:
            source = unit_name
            if row.get("listens") is False and row.get("target"):
                row["listens"] = True
        chosen.append((row, source))
    shared = Counter(source for _, source in chosen if source)
    for row, source in chosen:
        if notifications is None or not source or shared[source] > 1:
            continue
        sent = sorted(by_source.get(source, ()), key=lambda item: item["when"], reverse=True)
        row["pushed_24h"] = len(sent)
        row["pushed_at"] = [
            datetime.fromtimestamp(item["when"] / 1000, timezone.utc).isoformat() for item in sent[:_MARKED_MESSAGES]
        ]
        row["messages"] = [
            {
                "at": datetime.fromtimestamp(item["when"] / 1000, timezone.utc).isoformat(),
                "text": text,
                "arrived": {"delivered": True, "error": False}.get(str(item.get("deliveryState"))),
            }
            for item in sent[:_SHOWN_MESSAGES]
            if (text := _message_text(item))
        ]
    return frozenset(shared)
