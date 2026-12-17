"""Shared ticket label normalization and fixed impact:* tag validation (T-1745)."""
from __future__ import annotations

from typing import Literal, Sequence

IMPACT_LABEL_PREFIX = "impact:"
IMPACT_LABELS: tuple[str, ...] = (
    "impact:major-feature",
    "impact:overhaul",
    "impact:architecture",
    "impact:stability",
    "impact:bug",
    "impact:polish",
)
IMPACT_LABEL_SET: frozenset[str] = frozenset(IMPACT_LABELS)
MAX_LABEL_LENGTH = 64
MAX_LABELS_PER_ITEM = 32


def is_impact_label(label: str) -> bool:
    return isinstance(label, str) and label.strip().lower().startswith(IMPACT_LABEL_PREFIX)


def normalize_label(raw: str) -> str:
    """Validate and canonicalize one ticket label.

    Any ``impact:*`` label is normalized to lowercase and validated against
    ``IMPACT_LABELS``.
    """
    if not isinstance(raw, str):
        raise ValueError("label must be a string")
    cleaned = raw.strip()
    if not cleaned:
        raise ValueError("label must not be empty")
    if len(cleaned) > MAX_LABEL_LENGTH:
        raise ValueError(f"label must be at most {MAX_LABEL_LENGTH} characters")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("label must not contain control characters")
    lower = cleaned.lower()
    if lower.startswith(IMPACT_LABEL_PREFIX):
        if lower not in IMPACT_LABEL_SET:
            allowed = ", ".join(IMPACT_LABELS)
            raise ValueError(f"invalid impact label {cleaned!r}; allowed: {allowed}")
        return lower
    return cleaned


def validate_labels_for_write(labels: Sequence[str] | None) -> list[str]:
    """Validate a full label list on ticket create or update.

    - Validates every ``impact:*`` label against ``IMPACT_LABELS``.
    - Deduplicates labels while preserving order.
    - Enforces at most one ``impact:*`` label per ticket.
    """
    if labels is None:
        return []
    if isinstance(labels, (str, bytes)) or not isinstance(labels, Sequence):
        raise ValueError("labels must be a list of strings")
    result: list[str] = []
    seen: set[str] = set()
    impact_seen: str | None = None
    for raw in labels:
        lbl = normalize_label(raw)
        if is_impact_label(lbl):
            if impact_seen is not None and impact_seen != lbl:
                raise ValueError(
                    f"a ticket can have at most one impact:* label (got {impact_seen!r} and {lbl!r})"
                )
            impact_seen = lbl
        if lbl not in seen:
            seen.add(lbl)
            result.append(lbl)
    if len(result) > MAX_LABELS_PER_ITEM:
        raise ValueError(f"a ticket can have at most {MAX_LABELS_PER_ITEM} labels")
    return result


def apply_label_change(
    current_labels: Sequence[str] | None,
    *,
    action: Literal["add", "remove"],
    label: str,
) -> tuple[list[str], bool]:
    """Compute ``(next_labels, changed)`` for adding or removing one label.

    Adding an ``impact:*`` label atomically replaces any existing ``impact:*``
    label on the ticket.
    """
    if action not in ("add", "remove"):
        raise ValueError(f"unsupported label action {action!r}; expected 'add' or 'remove'")
    target = normalize_label(label)
    existing = [str(item).strip() for item in (current_labels or []) if str(item).strip()]

    if action == "add":
        if is_impact_label(target):
            existing_impacts = [lbl for lbl in existing if is_impact_label(lbl)]
            if existing_impacts == [target]:
                return existing, False
            next_labels = [lbl for lbl in existing if not is_impact_label(lbl)]
            next_labels.append(target)
        else:
            if target in existing:
                return existing, False
            next_labels = [*existing, target]
        if len(next_labels) > MAX_LABELS_PER_ITEM:
            raise ValueError(f"a ticket can have at most {MAX_LABELS_PER_ITEM} labels")
        return next_labels, True

    if is_impact_label(target):
        next_labels = [lbl for lbl in existing if lbl.lower() != target]
    else:
        next_labels = [lbl for lbl in existing if lbl != target]
    return next_labels, len(next_labels) != len(existing)
