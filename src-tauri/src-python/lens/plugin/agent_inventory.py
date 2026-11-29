"""Generic active-agent inventory seat (Prime Law core->extension seam).

Core domains (such as ``lens.domains.usage``) query active provider agents
through this declared seat without naming any specific extension. Plugins
holding the ``events:fleet`` capability may contribute a read-only
provider-wide inventory callback via
``BackendHost.register_active_agent_inventory(fn)``.

Failure and absence semantics:
- No registered contributor -> ``status="unavailable"``, ``reason="no_provider"``.
- Any contributor raises, returns ``status != "available"``, or returns a
  malformed payload -> ``status="unavailable"`` (never silently collapsed to an
  empty ``available`` list).
- All contributors succeed -> ``status="available"`` with deduplicated, sorted
  agent records.
"""

from __future__ import annotations

import inspect
import logging
from collections.abc import Callable
from typing import Any

from pydantic import ValidationError

from lens.schemas.usage import UsageActiveAgent, UsageActiveAgentsResult

logger = logging.getLogger(__name__)

ActiveAgentInventoryProvider = Callable[[str, Any], Any]

_providers: dict[str, ActiveAgentInventoryProvider] = {}


def register_provider(plugin_id: str, provider: ActiveAgentInventoryProvider) -> None:
    if not plugin_id or not callable(provider):
        raise ValueError("plugin_id and callable provider are required")
    _providers[plugin_id] = provider
    logger.info("active-agent inventory contributed by %s", plugin_id)


def unregister_provider(plugin_id: str) -> None:
    _providers.pop(plugin_id, None)


def registered_providers() -> list[tuple[str, ActiveAgentInventoryProvider]]:
    return list(_providers.items())


def clear_providers() -> None:
    _providers.clear()


def _parse_provider_payload(raw: Any) -> tuple[bool, str | None, list[UsageActiveAgent]]:
    data = raw.model_dump(by_alias=True) if hasattr(raw, "model_dump") else raw
    if not isinstance(data, dict):
        return False, "invalid_response", []
    status = data.get("status")
    if status == "unavailable":
        reason = data.get("reason")
        return False, reason if isinstance(reason, str) and reason.strip() else "provider_unavailable", []
    if status != "available":
        return False, "invalid_response", []
    raw_agents = data.get("agents")
    if not isinstance(raw_agents, list):
        return False, "invalid_response", []
    parsed: list[UsageActiveAgent] = []
    for item in raw_agents:
        if not isinstance(item, dict):
            return False, "invalid_response", []
        try:
            agent = UsageActiveAgent.model_validate(item)
        except ValidationError:
            return False, "invalid_response", []
        if not agent.name.strip() or not agent.presence.strip():
            return False, "invalid_response", []
        parsed.append(agent)
    return True, None, parsed


async def query_active_agents(provider: str, app_handle: Any) -> UsageActiveAgentsResult:
    """Query all registered active-agent inventory contributors for ``provider``."""
    contributors = registered_providers()
    if not contributors:
        return UsageActiveAgentsResult(status="unavailable", reason="no_provider", agents=[])

    seen: set[str] = set()
    merged: list[UsageActiveAgent] = []
    for plugin_id, contributor in contributors:
        try:
            raw = contributor(provider, app_handle)
            if inspect.isawaitable(raw):
                raw = await raw
        except Exception:  # noqa: BLE001 — isolate plugin failure, never collapse to empty available
            logger.warning("active-agent inventory contributor %s failed", plugin_id, exc_info=True)
            return UsageActiveAgentsResult(status="unavailable", reason="provider_error", agents=[])

        ok, reason, agents = _parse_provider_payload(raw)
        if not ok:
            return UsageActiveAgentsResult(
                status="unavailable",
                reason=reason or "provider_unavailable",
                agents=[],
            )
        for agent in agents:
            dedupe_key = agent.agent_id or agent.session_id or agent.name
            if dedupe_key:
                if dedupe_key in seen:
                    continue
                seen.add(dedupe_key)
            merged.append(agent)

    merged.sort(key=lambda item: (item.name.lower(), item.name, item.agent_id))
    return UsageActiveAgentsResult(status="available", reason=None, agents=merged)
