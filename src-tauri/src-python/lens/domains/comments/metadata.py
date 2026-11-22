"""Comment metadata, version 1: closed, versioned and bounded.

    {"v": 1, "mentions": [{"recipient": {"project_id", "kind", "source",
                                         "target_id"}, "label": str}]}

Unknown keys are refused at every level. At most 32 mentions; recipient fields
are bounded like thread recipients; a label is 1-120 characters on one line
and display-only (never identity). A duplicated identity is refused, and so is
one label used for two different identities. The canonical UTF-8 encoding is
at most 16 KiB. Omitted metadata, ``{"v": 1}`` and ``{"v": 1, "mentions":
[]}`` all normalise to ``{"mentions": [], "v": 1}``. Metadata is immutable
with its comment.
"""
from __future__ import annotations

import json
from typing import Any

from lens.domains.projects.action_board_rules import single_line_text

METADATA_MAX_BYTES = 16 * 1024
MENTIONS_MAX = 32
LABEL_MAX = 120
_RECIPIENT_KEYS = ("project_id", "kind", "source", "target_id")


def _empty() -> dict[str, Any]:
    return {"mentions": [], "v": 1}


def canonical_json(value: dict[str, Any]) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _closed(raw: dict[str, Any], allowed: tuple[str, ...], label: str) -> None:
    unknown = sorted(set(raw) - set(allowed))
    if unknown:
        raise RuntimeError(f"unknown {label} fields: {', '.join(str(k)[:32] for k in unknown)}")


def _recipient(raw: Any) -> dict[str, str]:
    from lens.domains.comments.threads import _recipient_identity
    from lens.schemas import CommentRecipientIdentity

    if not isinstance(raw, dict):
        raise RuntimeError("mention recipient must be an object")
    _closed(raw, _RECIPIENT_KEYS, "recipient")
    missing = [key for key in _RECIPIENT_KEYS if not isinstance(raw.get(key), str)]
    if missing:
        raise RuntimeError(f"mention recipient needs {', '.join(missing)}")
    project_id, kind, source, target_id = _recipient_identity(CommentRecipientIdentity(**raw))
    return {"project_id": project_id, "kind": kind, "source": source, "target_id": target_id}


def validate_metadata_payload(raw: Any) -> dict[str, Any]:
    """Validate and normalise metadata; ``None`` is the empty metadata."""
    if raw is None:
        return _empty()
    if not isinstance(raw, dict):
        raise RuntimeError("metadata must be an object")
    if type(raw.get("v")) is not int or raw.get("v") != 1:
        raise RuntimeError("metadata needs v: 1")
    _closed(raw, ("v", "mentions"), "metadata")
    mentions_raw = raw.get("mentions", [])
    if not isinstance(mentions_raw, list):
        raise RuntimeError("mentions must be a list")
    if len(mentions_raw) > MENTIONS_MAX:
        raise RuntimeError(f"metadata allows at most {MENTIONS_MAX} mentions")
    mentions: list[dict[str, Any]] = []
    seen_identities: set[tuple[str, ...]] = set()
    labels: dict[str, tuple[str, ...]] = {}
    for item in mentions_raw:
        if not isinstance(item, dict) or "recipient" not in item or "label" not in item:
            raise RuntimeError("mention needs recipient and label")
        _closed(item, ("recipient", "label"), "mention")
        recipient = _recipient(item["recipient"])
        label = single_line_text(item["label"], "mention label", max_len=LABEL_MAX, required=True)
        key = tuple(recipient[k] for k in _RECIPIENT_KEYS)
        if key in seen_identities:
            raise RuntimeError("duplicate mention of one recipient")
        if label in labels and labels[label] != key:
            raise RuntimeError("ambiguous mention label for two recipients")
        seen_identities.add(key)
        labels[label] = key
        mentions.append({"label": label, "recipient": recipient})
    value = {"mentions": mentions, "v": 1}
    if len(canonical_json(value).encode("utf-8")) > METADATA_MAX_BYTES:
        raise RuntimeError(f"metadata exceeds {METADATA_MAX_BYTES} bytes")
    return value


def parse_stored(metadata_json: Any) -> dict[str, Any]:
    """Read stored metadata; legacy rows (NULL) read as empty metadata."""
    if metadata_json is None:
        return _empty()
    return validate_metadata_payload(json.loads(str(metadata_json)))
