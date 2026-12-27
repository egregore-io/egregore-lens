"""Admission rules shared by ticket CLI, MCP, and desktop writes."""

from __future__ import annotations

import difflib
import json
from pathlib import Path
from typing import Any

from lens.domains.projects.project_scope import resolve_project_scope_detailed

TICKET_TYPES = ("issue", "bug", "feature", "idea", "research", "other")


def require_shape(item: Any, *, ticket: bool) -> None:
    metadata = item.get("metadata") if isinstance(item, dict) else item.metadata
    general = (metadata or {}).get("workShape") == "general"
    if ticket and general:
        raise ValueError("General item. Use lens-cmd task-board instead.")
    if not ticket and not general:
        raise ValueError("Ticket. Use lens-cmd projects ticket instead.")


def require_ticket_targets(*ids: str | None) -> None:
    from lens.domains.projects.action_items import _read_connection

    with _read_connection() as conn:
        for item_id in ids:
            if item_id:
                row = conn.execute(
                    "SELECT item_json FROM action_items WHERE id=?", (item_id.strip(),)
                ).fetchone()
                if row:
                    require_shape(json.loads(row[0]), ticket=True)


def required_type(value: Any) -> str:
    if not isinstance(value, str) or value.strip().lower() not in TICKET_TYPES:
        raise ValueError("Ticket type is required. Choose " + ", ".join(TICKET_TYPES))
    return value.strip().lower()


def named_project(conn: Any, requested: str) -> tuple[str, str]:
    scope = resolve_project_scope_detailed(conn, requested)
    if scope.canonical_id and (scope.canonical_name or "").strip():
        return scope.canonical_id, scope.canonical_name.strip()
    if scope.status == "ambiguous":
        raise ValueError(
            f"Ambiguous project {requested!r}. Choose an id from {', '.join(scope.candidate_ids)}"
        )
    names = [
        str(row[0]).strip()
        for row in conn.execute(
            "SELECT DISTINCT name FROM projects WHERE trim(name) <> '' ORDER BY name COLLATE NOCASE"
        )
    ]
    if not isinstance(requested, str) or not requested.strip():
        raise ValueError(
            "A named project is required. Valid projects: "
            + (", ".join(names) or "(none)")
        )
    matches = difflib.get_close_matches(
        requested.strip().casefold(), [n.casefold() for n in names], cutoff=0
    )
    lookup = {n.casefold(): n for n in names}
    raise ValueError(
        f"Unknown project {requested!r}. Nearest matches: "
        + (", ".join(lookup[m] for m in matches) or "(none)")
    )


def create_scope(conn: Any, item: dict[str, Any], *, inherit: bool = False) -> None:
    requested = item["egregoreProjectId"]
    parent_project = None
    if item.get("parent_id"):
        row = conn.execute(
            "SELECT item_json, project_id FROM action_items WHERE id=?",
            (item["parent_id"],),
        ).fetchone()
        if not row:
            raise ValueError("Parent ticket not found")
        parent = json.loads(row[0])
        require_shape(parent, ticket=True)
        if parent.get("archivedAt"):
            raise ValueError("Cannot add a subtask to an archived ticket")
        if not row[1]:
            raise ValueError("Set the parent ticket's project before creating subtasks")
        if parent.get("parent_id"):
            raise ValueError(
                "Subtasks have one level. Choose a top-level parent ticket."
            )
        parent_project = row[1]
        if inherit:
            requested = parent_project
    project_id, name = named_project(conn, requested)
    if parent_project is not None and parent_project != project_id:
        raise ValueError("A subtask belongs to the same project as its parent")
    item["egregoreProjectId"], item["project"] = project_id, name


def guard_patch(
    conn: Any, previous: dict[str, Any], patch: dict[str, Any], ticket: bool | None
) -> None:
    if ticket is not None:
        require_shape(previous, ticket=ticket)
    if "metadata" in patch:
        incoming = dict(patch["metadata"] or {})
        old = previous.get("metadata") or {}
        if "workShape" in incoming and incoming["workShape"] != old.get("workShape"):
            raise ValueError("Changing the item shape is not supported")
        if "workShape" in old:
            incoming["workShape"] = old["workShape"]
        if "ticketType" in incoming:
            incoming["ticketType"] = required_type(incoming["ticketType"])
        elif "ticketType" in old:
            incoming["ticketType"] = old["ticketType"]
        patch["metadata"] = incoming
    if ticket:
        if "title" in patch and (
            not isinstance(patch["title"], str) or not patch["title"].strip()
        ):
            raise ValueError("Ticket title is required")
        if "egregoreProjectId" in patch:
            patch["egregoreProjectId"], patch["project"] = named_project(
                conn, patch["egregoreProjectId"]
            )


def link_work(body):
    from lens.domains.board.store import add_link

    target = body.target.strip()
    if not target or any(ord(c) < 32 for c in target):
        raise ValueError("A non-empty branch or worktree is required")
    if body.kind == "worktree":
        if not Path(target).is_absolute():
            raise ValueError("Use an absolute worktree path")
        target = str(Path(target).resolve())
    elif any(c.isspace() for c in target):
        raise ValueError("A branch name cannot contain whitespace")
    if not body.author.strip():
        raise ValueError("Author is required")
    return add_link(
        from_id=body.item_id,
        kind="implemented_in",
        to_type=body.kind,
        to_ref=target,
        actor=body.author.strip(),
        expected_project_id=body.expected_project_id,
        expected_updated_at=body.expected_updated_at,
        require_ticket=True,
    )
