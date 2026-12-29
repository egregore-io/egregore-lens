"""Project content search over the local, peer-authenticated command socket."""
from __future__ import annotations

import asyncio
from urllib.parse import quote

from lens.plugin.tool_permissions import PluginToolCaller
from lens.plugin.tools import default_tool_registry
from lens.runtime.command import dispatch
from lens.schemas import ActionItemsSearchArgs

from . import ticket_caller
from .search_access import readable_project_ids
from .search_content import search_content
from .ticket_search_index import action_items_search_impl


async def _changes(project: str, query: str, limit: int, app_handle) -> list[dict]:
    # The normal Activity list reconciles merges and can close tickets. A search
    # must never apply those effects or subscribe the caller to a file watcher.
    data = await dispatch("activity.changes_list", {
        "projectId": project, "limit": 100, "includeOlderBranches": True, "readOnly": True,
    }, app_handle)
    hits = []
    for group in ("branches", "merges", "olderBranches"):
        for item in data.get(group) or ():
            text = " ".join(str(item.get(k) or "") for k in (
                "title", "subject", "summary", "branch", "oid", "builderNote",
            )).strip()
            if query.casefold() not in text.casefold():
                continue
            parts = str(item.get("changeKey") or "").split(":", 2)
            if len(parts) != 3 or parts[1] not in ("branch", "merge", "commit"):
                continue
            repo, kind, target = parts
            hits.append({
                "kind": "change", "projectId": project,
                "title": item.get("title") or item.get("subject") or target,
                "snippet": text[:160],
                "link": f"lens://project/{project}/change/{repo}/{kind}/{target}",
            })
            if len(hits) == limit:
                return hits
    return hits


async def search_for_peer(pid: int, args: dict, app_handle) -> dict:
    query, limit = args.get("query"), args.get("limit")
    if (set(args) != {"expectedActor", "query", "limit"} or type(limit) is not int
            or not 1 <= limit <= 50 or not isinstance(query, str)
            or not 1 <= len(query.strip()) <= 200 or not query.isprintable()):
        raise ValueError("Use lens-cmd search QUERY with a limit between 1 and 50.")
    query = query.strip()
    # The expected ID detects session changes, it never supplies authority.
    actor, kind = await asyncio.to_thread(ticket_caller.identify, pid, False)
    if kind not in ("agent", "user") or actor != args["expectedActor"]:
        raise ValueError("Cannot verify this search caller. Check nexus --json whoami.")
    projects = await readable_project_ids(kind, actor, app_handle)
    registry = default_tool_registry()
    hits = []
    for project in sorted(projects):
        if registry.is_plugin_enabled("lens.action-board"):
            result = await action_items_search_impl(ActionItemsSearchArgs(
                query=query, project_id=project, limit=limit, include_ideas=True,
            ), app_handle)
            for match in result.matches:
                if match.projectId != project or not match.ref:
                    continue
                hits.append({
                    "kind": "ticket", "projectId": project, "title": f"{match.ref} {match.title}",
                    "snippet": match.highlight or match.passage,
                    "link": f"lens://project/{quote(project, safe='')}/ticket/{match.ref}",
                })
        hits.extend(await search_content(project, query, limit, app_handle))
        if registry.get_tool("activity__changes_list"):
            caller = PluginToolCaller(agent_id=actor, name=actor, project_id=project)
            tools = registry.list_tools(caller=caller, filter_denied=True, plugin_id="lens.activity")
            if any(tool["name"] == "activity__changes_list" for tool in tools):
                hits.extend(await _changes(project, query, limit, app_handle))

    for hit in hits:
        for key in ("title", "snippet", "link"):
            hit[key] = " ".join("".join(
                c if c.isprintable() else " " for c in (hit[key] or "")
            ).split())
        hit["title"] = hit["title"][:200]
        hit["snippet"] = hit["snippet"][:180]
    needle = query.casefold()
    hits.sort(key=lambda h: (
        not h["title"].casefold().startswith(needle),
        needle not in h["title"].casefold(),
        h["title"].casefold(), h["link"],
    ))
    return {"matches": hits[:limit]}
