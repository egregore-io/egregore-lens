"""Read-only command context for a verified local socket peer."""
from __future__ import annotations

import asyncio
import re
from pathlib import Path

from lens.stores.blocking import run_blocking
from . import ticket_caller
from .action_items import _read_connection, _snapshot
from .role_policies import read_policy_conn
from .search_access import readable_project_ids
from .team_roles import _normalize_team_member_roles, _read_json_safe, _team_roles_paths


def _check_files(project, files):
    """Page checks can use the project's own Markdown and linked workspaces."""
    from ._helpers import _project_internal_workspace_dir
    from .search_files import _roots

    roots, boundaries = _roots(project)
    home = _project_internal_workspace_dir(project)
    for raw in files["roots"]:
        path = Path(raw)
        if path not in roots or path.resolve(strict=True) != path:
            raise ValueError("Choose a linked source root.")
    for raw in files["paths"]:
        path = Path(raw)
        if path.suffix.lower() == ".md" and path.resolve(strict=True) == path and path.is_file():
            if any(path.is_relative_to(home / kind) for kind in ("plans", "docs", "reports", "templates")):
                continue
            nearest = next((p for p in path.parents if p in boundaries), None)
            if nearest in roots:
                continue
        raise ValueError("Choose an absolute Markdown path in this project.")


def _scope(actor, projects, hint, targets, attention, files):
    with _read_connection() as conn, _snapshot(conn):
        names = {pid: name for pid, name in conn.execute("SELECT id, name FROM projects")
                 if pid in projects}
        matches = [pid for pid, name in names.items() if name.casefold() == hint.casefold()]
        project = hint if hint in names else matches[0] if len(matches) == 1 else None
        if not project:
            raise ValueError("Choose an accessible Lens project.")
        for target in targets:
            if re.fullmatch(r"T-[1-9][0-9]*", target, re.I):
                row = conn.execute(
                    "SELECT b.project_id FROM action_items a JOIN board_items b ON b.id=a.id WHERE a.ref_number=?",
                    (int(target[2:]),),
                ).fetchone()
            elif re.fullmatch(r"TH-[1-9][0-9]*", target, re.I):
                row = conn.execute("SELECT project_id FROM comment_threads WHERE ref_number=?",
                                   (int(target[3:]),)).fetchone()
            else:
                row = conn.execute("SELECT project_id FROM board_items WHERE id=?", (target,)).fetchone()
            if not row or row[0] != project:
                raise ValueError("The target is unavailable in this project.")
        if attention is not None:
            row = conn.execute("SELECT project_id FROM needs_you_items WHERE id=?", (attention,)).fetchone()
            if not row or row[0] != project:
                raise ValueError("The attention item is unavailable in this project.")
        manager = read_policy_conn(conn, project)["pm"]
    if files is not None:
        _check_files(project, files)
    _, path, legacy = _team_roles_paths(project)
    data = _read_json_safe(path if path.exists() else legacy) or {}
    roles = _normalize_team_member_roles(data.get("memberRoles", data.get("member_roles")))
    role = roles.get(actor) or "builder"
    role = {"builder-backend": "builder", "builder-ui": "builder", "integrator": "merger"}.get(role, role)
    if manager == actor:
        role = "pm"
    elif role not in {"builder", "reviewer", "designer", "merger", "pa", "external"}:
        role = "external"
    return {"actor": actor, "project": project, "role": role}


async def for_peer(pid, args, app_handle):
    actor, kind = await asyncio.to_thread(ticket_caller.identify, pid, False)
    hint = args.get("project")
    targets = args.get("targets", [])
    if (kind != "agent" or not actor or not isinstance(hint, str) or not hint.strip()
            or not isinstance(targets, list) or len(targets) > 4
            or not all(isinstance(ref, str) and ref for ref in targets)):
        raise ValueError("A verified local agent and Lens project are required.")
    projects = await readable_project_ids(kind, actor, app_handle)
    return await run_blocking(lambda: _scope(
        actor, projects, hint.strip(), targets, args.get("attention"), args.get("files"),
    ))
