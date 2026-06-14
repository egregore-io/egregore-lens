"""``LensAgent`` — the composition root over a direct ``egregore.Agent``.

Phase 6a structure decision (Owner): **composition, not mixins.** The wrapper owns
the cohesive instance state — ``self._agent`` (the egregore agent) + ``self.runtime``
(the shared-state dict: provider / scaffolds / instructions / auxiliaries / counters)
— and delegates concerns to **sub-objects**, each its own module, each reaching the
shared state via ``self._lens``:

    lens.settings   → settings.Settings    (get/update agent settings)
    lens.turns      → turns.Turns          (the send/turn loop over RunTranslator)
    lens.snapshots  → snapshots.Snapshots  (context/usage/rewind projections)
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
    from lens.runtime.egregore_adapter.snapshots import Snapshots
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
        self._snapshots: "Snapshots | None" = None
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
    def snapshots(self) -> "Snapshots":
        if self._snapshots is None:
            from lens.runtime.egregore_adapter.snapshots import Snapshots

            self._snapshots = Snapshots(self)
        return self._snapshots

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
        # TODO(6a): use scaffold_runtime.public_scaffold_ids once ported; this inline
        # "public = type not underscore-prefixed" matches its current behaviour.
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
