"""The two public tools use the CLI registry and its existing dispatch."""
from __future__ import annotations

import asyncio
import os
import sys

from lens.command_discovery import command_scope, project_command, visible_registry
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


async def _scope(*args):
    return await asyncio.to_thread(command_scope, *args)


def _search(query, role):
    return [spec.to_dict() for spec in visible_registry(role).search(query, limit=5)]


async def invoke(name, arguments):
    if name == "search":
        scope = await _scope(arguments.get("project"), [])
        return _search(arguments["query"], scope["role"])
    if name != "execute":
        raise ValueError("Unknown tool.")
    match = default_registry().get(arguments["command"])
    if not match or match[1] or not match[0].published:
        raise ValueError("Choose a command returned by search.")
    spec = project_command(match[0])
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
