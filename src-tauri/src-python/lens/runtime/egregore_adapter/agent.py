"""``LensAgent`` — the composition root over a direct ``egregore.Agent``.

Phase 6a structure decision (Owner): **composition, not mixins.** The wrapper owns
the cohesive instance state — ``self._agent`` (the egregore agent) + ``self.runtime``
(the shared-state dict: provider / scaffolds / instructions / auxiliaries / counters)
— and delegates concerns to **sub-objects**, each its own module, each reaching the
shared state via ``self._lens``:

    lens.settings   → settings.Settings    (get/update agent settings)
    lens.turns      → turns.Turns          (the send/turn loop over RunTranslator)
    lens.scaffolds  → scaffolds.Scaffolds  (scaffold state read + invoke)

Construction (build / restore / save_session + the hydration cache) lives in
``agent_factory.py`` — it builds the egregore agent + runtime dict, then hands both
to ``LensAgent``. Egregore is imported lazily and only inside ``egregore_adapter``.
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from lens.runtime.egregore_adapter.scaffolds import Scaffolds
    from lens.runtime.egregore_adapter.settings import Settings
    from lens.runtime.egregore_adapter.turns import Turns


class LensAgent:
    """Composition root: shared state (``_agent`` + ``runtime``) + lazy sub-objects."""

    #: The settings keys ``Settings.update`` will apply (the rest are read-only/derived).
    SETTINGS_FIELDS: tuple[str, ...] = (
        "provider",
        "instructions",
        "max_tool_executions",
        "max_tool_hops",
        "tool_retention",
        "token_budget",
        "reasoning",
        "reasoning_effort",
        "api_call_delay",
        "auxiliaries",
        "tool_wait_escalation",
        # NOTE: `overseer_concurrency` dropped — overseers don't exist yet (do-not-port).
    )

    def __init__(self, agent: Any, runtime: dict[str, Any]) -> None:
        # ``agent`` is a built ``egregore.Agent``; ``runtime`` is the shared-state dict
        # (see agent_factory.build_agent, which owns construction).
        self._agent = agent
        self.runtime = runtime
        self._settings: "Settings | None" = None
        self._turns: "Turns | None" = None
        self._scaffolds: "Scaffolds | None" = None

    # -- sub-objects (lazy; composition, not mixins) --------------------------
    @property
    def settings(self) -> "Settings":
        if self._settings is None:
            from lens.runtime.egregore_adapter.settings import Settings

            self._settings = Settings(self)
        return self._settings

    @property
    def turns(self) -> "Turns":
        if self._turns is None:
            from lens.runtime.egregore_adapter.turns import Turns

            self._turns = Turns(self)
        return self._turns

    @property
    def scaffolds(self) -> "Scaffolds":
        if self._scaffolds is None:
            from lens.runtime.egregore_adapter.scaffolds import Scaffolds

            self._scaffolds = Scaffolds(self)
        return self._scaffolds

    # -- cheap passthrough state ----------------------------------------------
    @property
    def agent_id(self) -> str:
        return str(self._agent.agent_id)

    @property
    def provider(self) -> str:
        return str(self.runtime["provider"])

    @property
    def scaffold_types(self) -> list[str]:
        # Public scaffold ids = a scaffold type not underscore-prefixed. egregore
        # exposes no public_scaffold_ids helper to consume; this is the rule itself.
        out: list[str] = []
        for scaffold in self.runtime["scaffolds"]:
            kind = getattr(scaffold, "type", type(scaffold).__name__)
            if isinstance(kind, str) and not kind.startswith("_"):
                out.append(kind)
        return out

    @property
    def provider_request_count(self) -> int:
        return int(self.runtime["provider_request_count"] or 0)

    @property
    def outbound_ai_request_count(self) -> int:
        return int(self.runtime["outbound_ai_request_count"] or 0)

    # -- workspace + counters (ported from direct_agent) ----------------------
    def set_workspace_cwd(self, cwd: str) -> None:
        try:
            abs_cwd = str(Path(cwd).expanduser().resolve())
        except Exception:
            abs_cwd = str(cwd)
        self._agent.state.store["cwd"] = abs_cwd
        for scaffold in self.runtime["scaffolds"]:
            if getattr(scaffold, "type", None) != "shell":
                continue
            state = getattr(scaffold, "state", None)
            if state is not None:
                for attr in ("current_directory", "cwd"):
                    if hasattr(state, attr):
                        setattr(state, attr, abs_cwd)

    def provider_request_count_for_turn(self, turn_id: str | None) -> int:
        if not turn_id:
            return 0
        return int(self.runtime["provider_request_counts_by_turn"].get(turn_id, 0))

    def outbound_ai_request_count_for_turn(self, turn_id: str | None) -> int:
        if not turn_id:
            return 0
        return int(self.runtime["outbound_ai_request_counts_by_turn"].get(turn_id, 0))

    def provider_request_counters(self) -> dict[str, Any]:
        return {
            "provider_request_count": self.provider_request_count,
            "provider_request_counts_by_turn": dict(self.runtime["provider_request_counts_by_turn"]),
            "outbound_ai_request_count": self.outbound_ai_request_count,
            "outbound_ai_request_counts_by_turn": dict(self.runtime["outbound_ai_request_counts_by_turn"]),
            "outbound_ai_request_log": list(self.runtime["outbound_ai_request_log"]),
        }

    def restore_provider_request_counters(self, meta: dict[str, Any]) -> None:
        self.runtime["provider_request_count"] = int(meta.get("provider_request_count") or 0)
        self.runtime["provider_request_counts_by_turn"] = dict(meta.get("provider_request_counts_by_turn") or {})
        self.runtime["outbound_ai_request_count"] = int(meta.get("outbound_ai_request_count") or 0)
        self.runtime["outbound_ai_request_counts_by_turn"] = dict(meta.get("outbound_ai_request_counts_by_turn") or {})
        self.runtime["outbound_ai_request_log"] = list(meta.get("outbound_ai_request_log") or [])

    def token_usage_counters(self) -> dict[str, Any]:
        return {
            "total_input_tokens": int(self.runtime.get("total_input_tokens") or 0),
            "total_output_tokens": int(self.runtime.get("total_output_tokens") or 0),
            "total_tokens": int(self.runtime.get("total_tokens") or 0),
            "last_input_tokens": int(self.runtime.get("last_input_tokens") or 0),
            "last_output_tokens": int(self.runtime.get("last_output_tokens") or 0),
            "last_total_tokens": int(self.runtime.get("last_total_tokens") or 0),
            "token_usage_by_turn": dict(self.runtime.get("token_usage_by_turn") or {}),
            "token_usage_log": list(self.runtime.get("token_usage_log") or []),
        }

    def restore_token_usage_counters(self, meta: dict[str, Any]) -> None:
        self.runtime["total_input_tokens"] = int(meta.get("total_input_tokens") or 0)
        self.runtime["total_output_tokens"] = int(meta.get("total_output_tokens") or 0)
        self.runtime["total_tokens"] = int(meta.get("total_tokens") or 0)
        self.runtime["last_input_tokens"] = int(meta.get("last_input_tokens") or 0)
        self.runtime["last_output_tokens"] = int(meta.get("last_output_tokens") or 0)
        self.runtime["last_total_tokens"] = int(meta.get("last_total_tokens") or 0)
        self.runtime["token_usage_by_turn"] = dict(meta.get("token_usage_by_turn") or {})
        self.runtime["token_usage_log"] = list(meta.get("token_usage_log") or [])
