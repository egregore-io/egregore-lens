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
            # runtime["provider"] is lens's authoritative live value (kept in sync on
            # provider switch); egregore's model surface is the agent-side authority.
            "provider": lens.runtime["provider"],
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
        """Apply mutable settings to the live agent (port of ``direct_agent.update_settings``:1327).

        Only ``LensAgent.SETTINGS_FIELDS`` keys are applied; the rest are ignored.
        ``instructions`` recomposes the scaffold-runtime block; ``auxiliaries`` is a
        runtime-dict field; everything else goes to ``agent.config.set``.
        """
        from lens.runtime.egregore_adapter.agent_factory import (
            DEFAULT_INSTRUCTIONS,
            LENS_DEFAULT_MAX_TOOL_HOPS,
            _compose_scaffold_runtime_instructions,
        )

        lens = self._lens
        for key, value in updates.items():
            if key not in lens.SETTINGS_FIELDS:
                continue
            if key == "provider":
                # Live model/provider switch — the running agent consumes it on its
                # next request (no rebuild). Mirrors Agent.__init__'s configure call:
                # the combined "provider:model" string as the first positional.
                if value:
                    lens._agent.configure_model_surface(str(value))
                    lens.runtime["provider"] = str(value)
            elif key == "instructions":
                lens.runtime["instructions"] = value or DEFAULT_INSTRUCTIONS
                lens._agent.config.set(
                    "instructions",
                    _compose_scaffold_runtime_instructions(
                        lens.runtime["instructions"], lens.runtime["scaffolds"]
                    ),
                )
            elif key == "max_tool_hops" and value in (None, "", "default"):
                lens._agent.config.set(key, LENS_DEFAULT_MAX_TOOL_HOPS)
            elif key == "auxiliaries":
                lens.runtime["auxiliaries"] = dict(value or {}) if isinstance(value, dict) else {}
            else:
                lens._agent.config.set(key, value)
        return self.get()
