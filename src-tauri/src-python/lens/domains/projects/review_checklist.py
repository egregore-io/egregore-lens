"""Single-source-of-truth reviewer checklist shared by reviewer onboarding and Lens review forms."""
from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from functools import lru_cache
from pathlib import Path
from typing import Any

REVIEWER_CHECKLIST_PATH = Path(__file__).resolve().with_name("reviewer_checklist.md")
VALID_CHECKLIST_ANSWERS = frozenset({"yes", "no", "not_checked"})

_ITEM_LINE_RE = re.compile(
    r"^(?P<num>\d+)\.\s+\[(?P<id>[a-z][a-z0-9_]*)\]\s+\*\*(?P<title>[^*]+)\*\*\s*(?P<prompt>.+?)\s*$"
)


@lru_cache(maxsize=1)
def _load_parsed_checklist() -> tuple[str, tuple[dict[str, Any], ...]]:
    markdown = REVIEWER_CHECKLIST_PATH.read_text(encoding="utf-8").strip()
    items: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for raw_line in markdown.splitlines():
        match = _ITEM_LINE_RE.match(raw_line.strip())
        if not match:
            continue
        item_id = match.group("id").strip()
        if item_id in seen_ids:
            continue
        seen_ids.add(item_id)
        items.append(
            {
                "id": item_id,
                "number": int(match.group("num")),
                "title": match.group("title").strip(),
                "prompt": match.group("prompt").strip(),
            }
        )
    if not items:
        raise RuntimeError(f"Reviewer checklist file contains no items: {REVIEWER_CHECKLIST_PATH}")
    return markdown, tuple(items)


def load_reviewer_checklist() -> dict[str, Any]:
    """Return parsed checklist items and raw markdown from ``reviewer_checklist.md``."""
    markdown, items = _load_parsed_checklist()
    return {
        "sourcePath": str(REVIEWER_CHECKLIST_PATH),
        "markdown": markdown,
        "items": [dict(item) for item in items],
        "outcomes": ["yes", "no", "not_checked"],
    }


def format_reviewer_checklist_summary() -> str:
    """One-line numbered summary built directly from ``reviewer_checklist.md``."""
    _, items = _load_parsed_checklist()
    return " ".join(f"{item['number']}. {item['title']}" for item in items)


def default_reviewer_role_guide() -> str:
    """Canonical default reviewer role instructions embedding ``reviewer_checklist.md``."""
    markdown, _ = _load_parsed_checklist()
    return markdown


def normalize_checklist_answers(
    raw: Iterable[Mapping[str, Any]] | None,
    *,
    require_all_passing: bool = False,
) -> list[dict[str, Any]]:
    """Validate and normalize structured reviewer checklist answers against ``reviewer_checklist.md``."""
    _, items = _load_parsed_checklist()
    if raw is None:
        if require_all_passing:
            missing = [item["id"] for item in items]
            raise ValueError(
                f"Passing a change requires answering all {len(items)} reviewer checklist points; "
                f"missing: {', '.join(missing)}."
            )
        return []
    by_id = {item["id"]: item for item in items}
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for entry in list(raw)[:20]:
        if not isinstance(entry, Mapping):
            raise ValueError("each checklist entry must be an object")
        item_id = str(entry.get("id") or "").strip()
        if item_id not in by_id:
            raise ValueError(f"unknown reviewer checklist item: {item_id!r}")
        if item_id in seen:
            raise ValueError(f"duplicate reviewer checklist item: {item_id!r}")
        seen.add(item_id)
        answer = str(entry.get("answer") or "").strip().lower().replace(" ", "_")
        if answer not in VALID_CHECKLIST_ANSWERS:
            raise ValueError(
                f"checklist answer for {item_id} must be yes, no, or not_checked"
            )
        raw_detail = entry.get("detail")
        detail = (
            "".join(ch if ch.isprintable() or ch == "\n" else " " for ch in str(raw_detail)).strip()[:600]
            if raw_detail is not None
            else ""
        )
        if answer in ("no", "not_checked") and not detail:
            need = "place and reason" if answer == "no" else "reason"
            raise ValueError(
                f"checklist item {item_id!r} answered {answer!r} requires a detail ({need})"
            )
        normalized: dict[str, Any] = {
            "id": item_id,
            "title": by_id[item_id]["title"],
            "answer": answer,
        }
        if detail:
            normalized["detail"] = detail
        out.append(normalized)
    order = {item["id"]: idx for idx, item in enumerate(items)}
    out.sort(key=lambda row: order.get(row["id"], 999))
    if require_all_passing:
        missing = [item["id"] for item in items if item["id"] not in seen]
        if missing:
            raise ValueError(
                f"Passing a change requires answering all {len(items)} reviewer checklist points; "
                f"missing: {', '.join(missing)}."
            )
        negative = [row["id"] for row in out if row["answer"] == "no"]
        if negative:
            raise ValueError(
                f"Cannot pass a change with a 'no' checklist answer ({', '.join(negative)}); "
                "record a stop verdict instead."
            )
    return out
