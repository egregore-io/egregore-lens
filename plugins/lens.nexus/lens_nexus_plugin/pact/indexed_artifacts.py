"""Artifact selection over a pinned PACT index, never a replayed ledger."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Iterator

from .artifacts import _component_refs
from .pact_recorder import _ARTIFACT_ACTION_BY_TOOL, _normalized_tool_name

_FIELD_BYTES = 1024 * 1024
_METADATA_BYTES = 256 * 1024


def _field(handle: Any, component_id: str, field: str, *, optional: bool = False) -> Any:
    from pactree import PactNotFound

    try:
        page = handle.read_search_field(
            {"component_id": component_id, "field": field, "offset": 0},
            max_bytes=_FIELD_BYTES,
        )
    except PactNotFound:
        if optional:
            return None
        raise
    if page.get("next_offset") is not None:
        raise RuntimeError(f"PACT artifact field {field} exceeds its read budget")
    # Only JSON-valued metadata/parameters are requested; prose is never read.
    return json.loads(bytes(page["data"]).decode("utf-8"))


def _selected(handle: Any, selector: str) -> Iterator[dict[str, Any]]:
    eligibility = handle.search_selector_eligibility(
        selector, allow_expensive_selector=False
    )
    if eligibility.get("execution_plan") not in {
        "indexed_bitmap", "metadata_traversal", "bounded_structural_traversal"
    }:
        raise RuntimeError("PACT indexed artifact selector is unsupported for this snapshot")
    for ordinal in eligibility["eligible_ordinals"]:
        if not isinstance(ordinal, int) or ordinal < 1:
            raise RuntimeError("PACT artifact selector returned an invalid component ordinal")
        page = handle.search_source_page(
            after_ordinal=ordinal - 1, max_components=1,
            max_metadata_bytes=_METADATA_BYTES,
        )
        rows = page["components"]
        if len(rows) != 1 or rows[0]["ordinal"] != ordinal:
            raise RuntimeError("PACT artifact selector/source snapshot identity disagrees")
        yield rows[0]


def _turn_metadata(handle: Any, component_id: str) -> dict[str, Any]:
    return {
        "id": component_id,
        "aux": _field(handle, component_id, "aux", optional=True),
        "created_at_ns": _field(handle, component_id, "created_at_ns", optional=True),
    }


def _latest_turn_id(handle: Any) -> str | None:
    # Same native MessageOrder index as message_surface, but shallow metadata.
    # Two rows allow for the synthetic active placeholder at the end.
    page = handle.stream(mode="current_surface", direction="before", limit=2)
    if page.get("schema") != "pact.stream.v1" or page.get("fallback_used"):
        raise RuntimeError("PACT artifact latest-turn metadata is not an indexed stream")
    for row in reversed(page.get("rows", [])):
        turn = row.get("payload", {})
        if turn.get("id") == "active" or turn.get("componentType") != "message_turn":
            continue
        aux = turn.get("aux")
        if isinstance(aux, dict) and aux.get("turn_id") is not None:
            return str(aux["turn_id"])
        # Recorder logical turn authority can live on the message's children.
        for child_id in turn.get("child_ids") or []:
            child_aux = _field(handle, child_id, "aux", optional=True)
            if isinstance(child_aux, dict) and child_aux.get("turn_id") is not None:
                return str(child_aux["turn_id"])
        return str(turn["id"])
    return None


def read_artifact_sources(
    engine: Any, path: Path, *, archived: bool, source_prefix: str
) -> tuple[list[tuple[dict, dict | None, bool, str]], str | None]:
    opener = getattr(engine, "open_handle", None)
    if not callable(opener):
        opener = getattr(getattr(engine, "file", None), "open_handle", None)
    if not callable(opener):
        raise RuntimeError("PACT engine has no indexed artifact search binding")
    handle = opener(path)
    try:
        if not all(callable(getattr(handle, name, None)) for name in (
            "search_selector_eligibility", "search_source_page", "read_search_field", "stream"
        )):
            raise RuntimeError("PACT engine needs the indexed artifact search binding")
        # Materialize only compact selected metadata, never historical messages.
        calls = list(_selected(handle, ".tool_call" if archived else ".tool_call+artifact"))
        failed = {
            (row["parent_id"], row["tool_call_id"])
            for row in _selected(handle, ".tool_result[success=false]")
            if row.get("tool_call_id")
        }
        latest = None if archived else _latest_turn_id(handle)
        sources = []
        turns: dict[str, dict] = {}
        for row in calls:
            if (row["parent_id"], row.get("tool_call_id")) in failed:
                continue
            component_id = row["component_id"]
            tags = _field(handle, component_id, "tags", optional=True) or []
            if archived and not any(
                tag == "artifact" or tag.startswith("artifact:") for tag in tags
            ) and _normalized_tool_name(str(row.get("tool_name") or "")) not in _ARTIFACT_ACTION_BY_TOOL:
                continue
            component = {
                "id": component_id, "componentType": "tool_call",
                "tool_call_id": row.get("tool_call_id"), "tool_name": row.get("tool_name"),
                "tags": tags,
                "aux": _field(handle, component_id, "aux", optional=True),
                "created_at_ns": _field(handle, component_id, "created_at_ns", optional=True),
                "external_refs": _field(handle, component_id, "external_refs", optional=True),
            }
            if not _component_refs(component) and any(
                field["field"] == "parameters" for field in row["fields"]
            ):
                component["parameters"] = _field(handle, component_id, "parameters")
            # Keep only artifact refs; a large write/edit body must not accumulate
            # in the projection while subsequent selected calls are hydrated.
            component["external_refs"] = _component_refs(component)
            component.pop("parameters", None)
            parent_id = row.get("parent_id")
            if parent_id and parent_id not in turns:
                turns[parent_id] = _turn_metadata(handle, parent_id)
            sources.append((component, turns.get(parent_id), archived, source_prefix))
        return sources, latest
    finally:
        handle.close()
