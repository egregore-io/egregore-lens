"""``Settings`` sub-object — read/apply the live agent's mutable settings.

Composition sub-object: reaches shared state via ``self._lens`` (``_agent`` + ``runtime``).
Ported from ``direct_agent.get_settings``/``update_settings``. **No ``overseer_concurrency``**
— overseers don't exist yet (do-not-port).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from lens.runtime.egregore_adapter.agent import LensAgent


class Settings:
    def __init__(self, lens: "LensAgent") -> None:
        self._lens = lens

    def get(self) -> dict[str, Any]:
        """Canonical Lens settings view (port of ``direct_agent.get_settings``:1306).

        ``agent.config`` is the egregore-v2 facade over the session config record.
        """
        lens = self._lens
        cfg = lens._agent.config
        return {
            "provider": cfg.provider,
            "scaffolds": lens.scaffold_types,
            "instructions": lens.runtime["instructions"],
            "max_tool_executions": cfg.max_tool_executions,
            "max_tool_hops": cfg.max_tool_hops,
            "tool_retention": cfg.tool_retention,
            "token_budget": getattr(cfg, "token_budget", None),
            "reasoning": cfg.reasoning,
            "reasoning_effort": getattr(cfg, "reasoning_effort", "auto"),
            "api_call_delay": cfg.api_call_delay,
            "auxiliaries": dict(lens.runtime["auxiliaries"]),
            # Ships False; gates the tool_task_wait control escalation.
            "tool_wait_escalation": bool(getattr(cfg, "tool_wait_escalation", False)),
            # NOTE: `overseer_concurrency` dropped — overseers don't exist yet (do-not-port).
        }

    def update(self, updates: dict[str, Any]) -> dict[str, Any]:
        """Apply mutable settings (port of ``direct_agent.update_settings``:1327).

        TODO(6a): needs ``_compose_scaffold_runtime_instructions`` +
        ``DEFAULT_INSTRUCTIONS`` / ``LENS_DEFAULT_MAX_TOOL_HOPS`` — lands with the
        ``agent_factory`` helper-web port. Returns ``self.get()`` once implemented.
        """
        raise NotImplementedError("Settings.update — port with the agent_factory helper web (6a)")
