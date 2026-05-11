"""Runtime initializer boundary.

This module owns the shape of "make this session capable of running". It does
not hydrate UI; callers should paint from ui_cache first and initialize here in
the background when continuation is needed.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from .agent_wrapper import LensAgent
from .session_manifest import SessionManifest
from .session_runtime import SessionRuntime


logger = logging.getLogger(__name__)

ScaffoldFactory = Callable[[list[str]], list[Any]]


@dataclass(frozen=True)
class SessionInitializerSpec:
    session_dir: Path
    manifest: SessionManifest
    scaffold_factory: ScaffoldFactory
    instructions: str


class SessionInitializer:
    async def ensure_ready(self, runtime: SessionRuntime, spec: SessionInitializerSpec) -> LensAgent:
        if runtime.agent is not None:
            runtime.hydration_state = "ready"
            runtime.touch()
            return runtime.agent

        async with runtime.lock:
            if runtime.agent is not None:
                runtime.hydration_state = "ready"
                runtime.touch()
                return runtime.agent

            runtime.hydration_state = "hydrating"
            try:
                if (spec.session_dir / "meta.json").exists():
                    agent, _meta = LensAgent.restore_session(
                        spec.session_dir,
                        scaffold_factory=spec.scaffold_factory,
                        instructions_override=spec.instructions,
                    )
                else:
                    raise RuntimeError(
                        "fresh session initialization requires a provider-specific builder"
                    )
                runtime.attach_agent(agent)
                logger.info(
                    "[session-initializer] ready session=%s agent=%s history=%s",
                    spec.manifest.session_id,
                    spec.manifest.agent_id,
                    spec.manifest.history_id,
                )
                return agent
            except Exception:
                runtime.hydration_state = "failed"
                logger.exception(
                    "[session-initializer] failed session=%s",
                    spec.manifest.session_id,
                )
                raise
