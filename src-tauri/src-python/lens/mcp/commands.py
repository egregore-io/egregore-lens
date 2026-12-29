"""The two public tools use the CLI registry and its existing dispatch."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import os
import sys

from lens import cli
from lens.command_registry import default_registry


def _argv(spec, params):
    args = spec.name.split()
    if params.keys() - {p.name for p in spec.params}:
        raise ValueError("Unknown parameter.")
    for param in spec.params:
        key = param.name
        if key not in params:
            if param.required:
                raise ValueError(f"Missing {key}.")
            continue
        value = params[key]
        flag = key.startswith("-")
        if param.type == "boolean":
            if type(value) is not bool or not flag:
                raise ValueError(f"Expected a boolean for {key}.")
            if value:
                args.append(key)
            elif spec.plugin == "tasks":
                args.append("--no-" + key[2:])
            continue
        array = param.type in ("array", "string[]")
        if array and not isinstance(value, list):
            raise ValueError(f"Expected an array for {key}.")
        for item in value if array else [value]:
            if type(item) is not (int if param.type == "integer" else str):
                raise ValueError(f"Invalid type for {key}.")
            if param.choices and item not in param.choices:
                raise ValueError(f"Invalid choice for {key}.")
            word = str(item)
            if word.startswith("-") or "\x00" in word:
                raise ValueError(f"Invalid value for {key}.")
            if flag:
                args.append(key)
            args.append(word)
    if spec.name == "proj tickets edit" and len(params) != 2:
        raise ValueError("Edit one ticket field at a time.")
    return args


async def _scope(project, targets, attention=None, files=None):
    caller = await asyncio.to_thread(cli.resolve_caller)
    if (caller.kind != "agent" or os.environ.get("LENS_MCP_ORIGIN", "local").strip().lower() != "local"
            or os.environ.get("LENS_MCP_AGENT_ID", caller.id) != caller.id
            or os.environ.get("LENS_MCP_SESSION_ID", caller.session_id) != caller.session_id):
        raise ValueError("A verified local agent is required.")
    hint = project or next((os.environ[k] for k in
                            ("LENS_MCP_PROJECT_ID", "LENS_PROJECT_ID", "LENS_PROJECT")
                            if os.environ.get(k)), "")
    client = cli.UnixSocketBoardClient(cli._command_home(None))
    scope = await asyncio.to_thread(client._call, "projects.command_scope", {
        "project": hint, "targets": targets, "attention": attention, "files": files,
    })
    if scope.get("actor") != caller.id or not scope.get("role") or not scope.get("project"):
        raise ValueError("Cannot verify the project role.")
    return scope


def _project_command(spec):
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


def _search(query, role):
    registry = default_registry()
    results = registry.search(query, limit=len(registry.catalog()))
    return [spec.to_dict() for entry in results
            if role in entry.roles and (spec := _project_command(entry)) is not None][:5]


async def invoke(name, arguments):
    if name == "search":
        scope = await _scope(arguments.get("project"), [])
        return _search(arguments["query"], scope["role"])
    if name != "execute":
        raise ValueError("Unknown tool.")
    match = default_registry().get(arguments["command"])
    if not match or match[1] or not match[0].published:
        raise ValueError("Choose a command returned by search.")
    spec = _project_command(match[0])
    if spec is None:
        raise ValueError("Choose a project command returned by search.")
    params = dict(arguments.get("params", {}))
    keys = {p.name for p in spec.params}
    project_key = next((k for k in ("project", "--project", "--project-id") if k in keys), None)
    if project_key in params and (not isinstance(params[project_key], str) or not params[project_key].strip()):
        raise ValueError("Specify a project ID or name.")
    project = params.get(project_key) or arguments.get("project")
    targets = [params[k] for k in ("ref", "ticket", "a", "b", "--canonical", "--item",
                                   "itemId", "--parent-id", "--target-item-id") if k in keys and k in params]
    attention = params.get("--id") if spec.name == "attention resolve" else None
    files = None
    if spec.name == "proj page check":
        files = {"paths": params.get("paths", []), "roots": params.get("--source", [])}
    scope = await _scope(project, targets, attention, files)
    role = scope["role"]
    if role not in spec.roles:
        raise ValueError(f"The {role} role cannot run this command, which is available to {', '.join(spec.roles)}.")
    if spec.name == "attention resolve" and not attention:
        raise ValueError("Specify the attention item ID.")
    if project_key:
        params[project_key] = scope["project"]
    args = _argv(spec, params)
    if spec.name == "tool-search":
        return _search(params["query"], role)
    # Keep stdin, printed output and argparse exits isolated from the stdio server.
    env = {**os.environ, "LENS_PROJECT_ID": scope["project"], "NEXUS_AGENT_ID": scope["actor"]}
    env.pop("LENS_CDP_URL", None)
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-P", "-m", "lens.cli", *args, env=env,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await proc.communicate(arguments.get("stdin", "").encode())
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    if proc.returncode:
        raise ValueError(err.decode(errors="replace").strip() or "Command failed.")
    return out.decode().rstrip()
