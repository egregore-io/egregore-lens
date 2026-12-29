"""Project-bound command discovery for both CLI and MCP clients."""
from __future__ import annotations

from dataclasses import replace
import os

from lens import cli
from lens.command_registry import ALL_ROLES, CommandRegistry, CommandSpec, default_registry


def command_scope(project, targets, attention=None, files=None):
    caller = cli.resolve_caller()
    if (caller.kind != "agent" or os.environ.get("LENS_MCP_ORIGIN", "local").strip().lower() != "local"
            or os.environ.get("LENS_MCP_AGENT_ID", caller.id) != caller.id
            or os.environ.get("LENS_MCP_SESSION_ID", caller.session_id) != caller.session_id):
        raise ValueError("A verified local agent is required.")
    hint = project or next((os.environ[k] for k in
                            ("LENS_MCP_PROJECT_ID", "LENS_PROJECT_ID", "LENS_PROJECT")
                            if os.environ.get(k)), "")
    if not isinstance(hint, str) or not hint.strip():
        raise ValueError("Choose a Lens project.")
    client = cli.UnixSocketBoardClient(cli._command_home(None))
    scope = client._call("projects.command_scope", {
        "project": hint, "targets": targets, "attention": attention, "files": files,
    })
    if scope.get("actor") != caller.id or not scope.get("role") or not scope.get("project"):
        raise ValueError("Cannot verify the project role.")
    return scope


def project_command(spec: CommandSpec) -> CommandSpec | None:
    """Offer only operations that stay within the host-selected project."""
    if spec.thing == "jira" and spec.verb != "status":
        return None
    if spec.name in {"proj tickets edit", "tasks edit"}:
        # These are move destinations, not project selectors.
        spec = replace(spec, params=tuple(
            p for p in spec.params if p.name not in {"--project", "--project-id"}
        ), aliases=tuple(a for a in spec.aliases if a != "projects ticket project"))
        if spec.name == "proj tickets edit":
            spec = replace(spec, summary="Edit a ticket's title, description, or labels.")
    return spec


def visible_registry(role: str | None) -> CommandRegistry:
    """Filter before ranking, aliases, suggestions and limits, including offline."""
    visible = CommandRegistry()
    for entry in default_registry().catalog():
        if role is None:
            if not set(ALL_ROLES).issubset(entry.roles):
                continue
        elif role not in entry.roles:
            continue
        if (spec := project_command(entry)) is not None:
            visible.register(spec)
    return visible


def cli_registry(project: str | None) -> tuple[CommandRegistry, bool]:
    try:
        role = command_scope(project, [])["role"]
    except (cli.CliError, ValueError, OSError):
        return visible_registry(None), False
    return visible_registry(role), True
