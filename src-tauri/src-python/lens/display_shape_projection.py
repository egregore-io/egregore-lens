"""Pure display-shape projection helpers for the SQLite display broker.

PACT remains the source of truth for content. This module has two sides:

- The *indexing* side (`build_display_shape_rows`, `compute_shape_revision`,
  `select_window`, ...) derives only the display skeleton — row identity,
  order, kind, hierarchy hints — from a Lens UI projection envelope. The
  skeleton is what gets stored in SQLite; it never carries message text, tool
  payloads, reasoning, or scaffold content.
- The *hydration* read-side (`contents_for_node_ids`) reads content back from
  PACT for one viewport window and returns it to the caller. That content is
  handed to the frontend; it is never stored in SQLite.

Everything here is deliberately pure (no SQLite, no PyTauri, no agent runtime)
so it can be unit-tested in isolation and reused by both the indexing command
and the viewport hydration command.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any, Iterable
from urllib.parse import parse_qs, quote, unquote

from lens.chat_event_projection import project_chat_rows_from_projection

# Lens bridge selector adapter scheme. The plan's open question #1 is the exact
# PACT selector syntax for a padded viewport; until Egregore exposes a
# first-class primitive we describe the padded window with this adapter URI and
# parse it back inside `hydrate_pact_viewport`.
SELECTOR_SCHEME = "lens-broker"
DEFAULT_SURFACE = "lens_chat"
DEFAULT_INCLUDE = ("content", "tool_payloads", "reasoning", "scaffold_refs")

# Width of the zero-padded numeric order key. The projection assigns a gapless
# 1-based `seq`, so a fixed-width decimal sorts lexicographically the same way
# it sorts numerically — but only while the value stays within the width.
# 15 digits (up to 10^15 - 1 rows) keeps the fixed-width invariant intact far
# beyond any realistic session size.
_ORDER_KEY_WIDTH = 15


def order_key_for(seq: int) -> str:
    """Return a lexicographically sortable order key for a 1-based seq."""

    return f"{int(seq):0{_ORDER_KEY_WIDTH}d}"


def map_row_kind(projected_row: dict[str, Any]) -> str:
    """Map a projected chat row to a UI display category (`row_kind`).

    `row_kind` is a presentation category, not a new source-of-truth entity.
    """

    kind = projected_row.get("kind")
    payload = projected_row.get("payload") if isinstance(projected_row.get("payload"), dict) else {}

    if kind == "tool_call":
        return "tool_call"

    if kind == "message":
        message = payload.get("message") if isinstance(payload.get("message"), dict) else {}
        render = str(message.get("renderKind") or "").strip()
        xml = str(message.get("xmlKind") or "").strip()
        auxiliary = message.get("auxiliarySurface")

        if render == "provider_reasoning":
            return "provider_reasoning"
        if render == "provider_reasoning_opaque":
            return "provider_reasoning_opaque"
        if render in {"internal_thought", "peer_thought"}:
            return "internal_thought"
        if render == "notification" or xml == "notification":
            return "auxiliary_event"
        if isinstance(auxiliary, str) and auxiliary:
            return "auxiliary_event"
        return "message"

    return str(kind) if kind else "auxiliary_event"


def pact_node_id_for(projected_row: dict[str, Any]) -> str | None:
    """Return the PACT node id a display row maps to (for content hydration)."""

    payload = projected_row.get("payload") if isinstance(projected_row.get("payload"), dict) else {}
    if projected_row.get("kind") == "tool_call":
        tool = payload.get("tool_call") if isinstance(payload.get("tool_call"), dict) else {}
        node = tool.get("toolCallId") or tool.get("id")
        return str(node) if node is not None else None
    message = payload.get("message") if isinstance(payload.get("message"), dict) else {}
    node = message.get("id")
    return str(node) if node is not None else None


def build_display_shape_rows(
    projection: dict[str, Any],
    *,
    session_id: str,
) -> list[dict[str, Any]]:
    """Derive the ordered display skeleton from a Lens UI projection envelope.

    Returns rows with identity/order/kind/hierarchy only — no content payloads.
    """

    chat_rows = projection.get("chat_rows") if isinstance(projection.get("chat_rows"), list) else []
    tool_rows = projection.get("tool_rows") if isinstance(projection.get("tool_rows"), list) else []

    projected = project_chat_rows_from_projection(
        session_id=session_id,
        messages=chat_rows,
        tool_calls=tool_rows,
    )

    shape_rows: list[dict[str, Any]] = []
    for row in projected:
        seq = int(row.get("seq") or (len(shape_rows) + 1))
        shape_rows.append(
            {
                "row_id": str(row.get("row_id")),
                "row_kind": map_row_kind(row),
                "pact_node_id": pact_node_id_for(row),
                "parent_row_id": None,
                "order_key": order_key_for(seq),
                "depth": 0,
                "collapsed": 0,
                "hidden_by_row_id": None,
            }
        )
    return shape_rows


def compute_shape_revision(shape_rows: list[dict[str, Any]]) -> str:
    """Content-address the display skeleton.

    Re-indexing an unchanged PACT head yields the same revision, which makes
    indexing idempotent. Only the skeleton (identity/order/kind/hierarchy) feeds
    the hash — never content.
    """

    skeleton = [
        [
            row.get("row_id"),
            row.get("row_kind"),
            row.get("pact_node_id"),
            row.get("parent_row_id"),
            row.get("order_key"),
            int(row.get("depth") or 0),
        ]
        for row in shape_rows
    ]
    encoded = json.dumps(skeleton, ensure_ascii=False, separators=(",", ":"), default=str)
    digest = hashlib.sha256(encoded.encode("utf-8")).hexdigest()
    return f"shape:{digest}"


def compute_pact_head_id(projection: dict[str, Any]) -> str:
    """Identify which PACT head a shape revision was indexed from."""

    branch = projection.get("branch_id") or projection.get("session_id")
    cycle = projection.get("cycle")
    revision = projection.get("revision")
    head = projection.get("head") if isinstance(projection.get("head"), dict) else {}
    pact_path = head.get("pact_path")

    if revision is None and cycle is None:
        if pact_path:
            return f"path={pact_path}"
        return "unknown"

    parts = []
    if branch:
        parts.append(str(branch))
    parts.append(f"cycle={cycle}")
    parts.append(f"rev={revision}")
    return "|".join(parts)


def pact_revision_of(projection: dict[str, Any]) -> str | None:
    revision = projection.get("revision")
    return str(revision) if revision is not None else None


def window_id_for(padded_start_order_key: str, padded_end_order_key: str) -> str:
    """Deterministic id for a padded viewport window."""

    return f"{padded_start_order_key}..{padded_end_order_key}"


def _resolve_anchor_index(
    shape_rows: list[dict[str, Any]],
    anchor: dict[str, Any] | None,
) -> int | None:
    """Return the index of the anchor row, or None when no anchor is given."""

    if not anchor:
        return None

    row_id = anchor.get("row_id")
    if row_id:
        for index, row in enumerate(shape_rows):
            if row.get("row_id") == row_id:
                return index

    order_key = anchor.get("order_key")
    if order_key:
        for index, row in enumerate(shape_rows):
            if str(row.get("order_key")) >= str(order_key):
                return index
        return len(shape_rows)

    offset = anchor.get("offset")
    if offset is not None:
        try:
            return max(0, min(int(offset), len(shape_rows)))
        except (TypeError, ValueError):
            return None

    return None


def select_window(
    shape_rows: list[dict[str, Any]],
    *,
    anchor: dict[str, Any] | None = None,
    direction: str = "around",
    visible_limit: int = 60,
    overscan_before: int = 40,
    overscan_after: int = 40,
) -> dict[str, Any]:
    """Compute a visible + padded window over the ordered display skeleton.

    The selector is viewport/window scoped, not row scoped: callers fetch PACT
    content once for the whole padded window instead of once per row.
    """

    total = len(shape_rows)
    visible_limit = max(1, int(visible_limit))
    overscan_before = max(0, int(overscan_before))
    overscan_after = max(0, int(overscan_after))

    if total == 0:
        empty: dict[str, Any] = {
            "rows": [],
            "visible_start_index": 0,
            "visible_end_index": 0,
            "padded_start_index": 0,
            "padded_end_index": 0,
            "visible_start_order_key": "",
            "visible_end_order_key": "",
            "padded_start_order_key": "",
            "padded_end_order_key": "",
            "visible_row_count": 0,
            "padded_row_count": 0,
            "has_before": False,
            "has_after": False,
        }
        return empty

    direction_key = str(direction or "around").strip().lower()
    anchor_index = _resolve_anchor_index(shape_rows, anchor)

    if direction_key in {"after", "down"}:
        start = (anchor_index + 1) if anchor_index is not None else 0
        v_start = max(0, min(start, total))
        v_end = min(v_start + visible_limit, total)
    elif direction_key in {"before", "up"}:
        if anchor_index is not None:
            v_end = max(0, min(anchor_index, total))
            v_start = max(v_end - visible_limit, 0)
        else:
            v_end = total
            v_start = max(total - visible_limit, 0)
    else:  # around / default
        if anchor_index is not None:
            half = visible_limit // 2
            v_start = max(anchor_index - half, 0)
            v_end = min(v_start + visible_limit, total)
            v_start = max(v_end - visible_limit, 0)
        else:
            v_end = total
            v_start = max(total - visible_limit, 0)

    p_start = max(v_start - overscan_before, 0)
    p_end = min(v_end + overscan_after, total)

    padded_rows = shape_rows[p_start:p_end]

    def _order_key(index: int) -> str:
        if 0 <= index < total:
            return str(shape_rows[index].get("order_key") or "")
        return ""

    visible_count = max(0, v_end - v_start)
    padded_count = max(0, p_end - p_start)

    return {
        "rows": padded_rows,
        "visible_start_index": v_start,
        "visible_end_index": v_end,
        "padded_start_index": p_start,
        "padded_end_index": p_end,
        "visible_start_order_key": _order_key(v_start) if visible_count else "",
        "visible_end_order_key": _order_key(v_end - 1) if visible_count else "",
        "padded_start_order_key": _order_key(p_start) if padded_count else "",
        "padded_end_order_key": _order_key(p_end - 1) if padded_count else "",
        "visible_row_count": visible_count,
        "padded_row_count": padded_count,
        "has_before": p_start > 0,
        "has_after": p_end < total,
    }


def build_viewport_selector(
    *,
    session_id: str,
    pact_head_id: str,
    padded_start_order_key: str,
    padded_end_order_key: str,
    surface: str = DEFAULT_SURFACE,
    include: Iterable[str] = DEFAULT_INCLUDE,
) -> str:
    """Build one selector describing the padded viewport window."""

    head = quote(str(pact_head_id), safe="")
    sid = quote(str(session_id), safe="")
    rng = f"{padded_start_order_key}..{padded_end_order_key}"
    inc = ",".join(include)
    return (
        f"{SELECTOR_SCHEME}://session/{sid}/head/{head}"
        f"?range={rng}&surface={surface}&include={inc}"
    )


def parse_viewport_selector(selector: str) -> dict[str, Any]:
    """Parse a viewport selector built by `build_viewport_selector`.

    Tolerant of both `scheme://` and `scheme:` forms; does not rely on URL
    authority semantics so the fixed `session`/`head` markers parse cleanly.
    """

    text = str(selector or "")
    if "://" in text:
        _, rest = text.split("://", 1)
    elif ":" in text:
        _, rest = text.split(":", 1)
    else:
        rest = text

    path_part, _, query_part = rest.partition("?")
    segments = [unquote(segment) for segment in path_part.split("/") if segment]

    session_id: str | None = None
    pact_head_id: str | None = None
    if "session" in segments:
        index = segments.index("session")
        if index + 1 < len(segments):
            session_id = segments[index + 1]
    if "head" in segments:
        index = segments.index("head")
        if index + 1 < len(segments):
            pact_head_id = segments[index + 1]

    query = parse_qs(query_part)
    rng = (query.get("range") or [""])[0]
    start, _, end = rng.partition("..")
    include_raw = (query.get("include") or [""])[0]

    return {
        "session_id": session_id,
        "pact_head_id": pact_head_id,
        "padded_start_order_key": start,
        "padded_end_order_key": end,
        "surface": (query.get("surface") or [DEFAULT_SURFACE])[0],
        "include": [part for part in include_raw.split(",") if part],
    }


def select_node_ids_in_range(
    shape_rows: list[dict[str, Any]],
    *,
    start_order_key: str,
    end_order_key: str,
) -> list[str]:
    """Return distinct PACT node ids whose order key is within the range."""

    start = str(start_order_key or "")
    end = str(end_order_key or "")
    # An undefined range (both bounds empty) selects no nodes, never all of
    # them — otherwise a malformed/empty selector would over-hydrate the whole
    # session instead of one viewport window.
    if not start and not end:
        return []
    node_ids: list[str] = []
    seen: set[str] = set()
    for row in shape_rows:
        order_key = str(row.get("order_key") or "")
        if start and order_key < start:
            continue
        if end and order_key > end:
            continue
        node_id = row.get("pact_node_id")
        if node_id and node_id not in seen:
            seen.add(str(node_id))
            node_ids.append(str(node_id))
    return node_ids


def contents_for_node_ids(
    projection: dict[str, Any],
    *,
    node_ids: Iterable[str] | None = None,
) -> dict[str, Any]:
    """Build a node-id -> content map from a projection.

    Content lives in PACT; this is the read side used by viewport hydration.
    When `node_ids` is provided, only those nodes are returned.
    """

    wanted: set[str] | None = None
    if node_ids is not None:
        wanted = {str(node) for node in node_ids}

    contents: dict[str, Any] = {}

    chat_rows = projection.get("chat_rows") if isinstance(projection.get("chat_rows"), list) else []
    for message in chat_rows:
        if not isinstance(message, dict):
            continue
        node_id = message.get("id")
        if not node_id:
            continue
        node_id = str(node_id)
        if wanted is not None and node_id not in wanted:
            continue
        contents[node_id] = {
            "type": "message",
            "role": message.get("role"),
            "content": message.get("content"),
            "metadata": message.get("metadata"),
            "renderKind": message.get("renderKind"),
            "xmlKind": message.get("xmlKind"),
            "chatKind": message.get("chatKind"),
            "auxiliarySurface": message.get("auxiliarySurface"),
            "timestamp": message.get("timestamp"),
        }

    tool_rows = projection.get("tool_rows") if isinstance(projection.get("tool_rows"), list) else []
    for tool in tool_rows:
        if not isinstance(tool, dict):
            continue
        node_id = tool.get("id") or tool.get("toolCallId") or tool.get("tool_call_id")
        if not node_id:
            continue
        node_id = str(node_id)
        if wanted is not None and node_id not in wanted:
            continue
        payload = dict(tool)
        payload["type"] = "tool_call"
        contents[node_id] = payload

    return contents
