"""PyTauri command service for Lens unified proxy & ticket analytics (`analytics.*`)."""

from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, Sequence, TypeVar

from lens.domains.analytics.engine import (
    _resolve_cache_db_path,
    compute_agent_usage,
    compute_analytics_summary,
    compute_request_log,
    compute_ticket_usage,
)
from lens.domains.analytics.pricing import (
    BUILTIN_MODEL_PRICES,
    analytics_config_path,
    load_analytics_config,
    save_analytics_config,
)
from lens.domains.analytics.schemas import (
    AnalyticsAgentUsageArgs,
    AnalyticsAgentUsageResult,
    AnalyticsConfigResult,
    AnalyticsRequestLogArgs,
    AnalyticsRequestLogResult,
    AnalyticsSetConfigArgs,
    AnalyticsSummaryArgs,
    AnalyticsSummaryResult,
    AnalyticsTicketUsageArgs,
    AnalyticsTicketUsageResult,
)
from lens.runtime.command import CommandService, register_command
from lens.stores.blocking import run_blocking

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)
_T = TypeVar("_T")


def _drain_task_exception(task: "asyncio.Task[Any]") -> None:
    if task.cancelled():
        return
    try:
        task.exception()
    except Exception:
        pass


class AnalyticsService(CommandService):
    """Unified body-free analytics service over Nexus proxy usage, PACT, and Action Board."""

    name = "analytics"

    def __init__(
        self,
        *,
        logs_db_path: Path | None = None,
        pact_db_path: Path | None = None,
        board_db_path: Path | None = None,
        config_path: Path | None = None,
        rollup_db_path: Path | None = None,
        cache_db_path: Path | None = None,
        codex_homes: Sequence[Path] | None = None,
        gateway_db_path: Path | None = None,
        nexus_db_path: Path | None = None,
    ) -> None:
        self._logs_db_path = logs_db_path
        self._pact_db_path = pact_db_path
        self._board_db_path = board_db_path
        self._config_path = config_path
        self._rollup_db_path = rollup_db_path
        self._cache_db_path = cache_db_path
        self._codex_homes = tuple(codex_homes) if codex_homes is not None else None
        self._gateway_db_path = gateway_db_path
        self._nexus_db_path = nexus_db_path
        self._inflight: dict[str, asyncio.Task[Any]] = {}
        super().__init__()

    def _effective_cache_db_path(self) -> Path | None:
        return _resolve_cache_db_path(
            cache_db_path=self._cache_db_path,
            rollup_db_path=self._rollup_db_path,
            logs_db_path=self._logs_db_path,
            config_path=self._config_path,
        )

    async def _coalesced_blocking(
        self,
        key: str,
        fn: Callable[..., _T],
        *args: Any,
        **kwargs: Any,
    ) -> _T:
        """Deduplicate simultaneous identical analytics queries in flight."""
        existing = self._inflight.get(key)
        if existing is not None and not existing.done():
            return await asyncio.shield(existing)

        async def _runner() -> _T:
            try:
                return await run_blocking(fn, *args, **kwargs)
            finally:
                if self._inflight.get(key) is task:
                    self._inflight.pop(key, None)

        task: asyncio.Task[_T] = asyncio.create_task(_runner())
        task.add_done_callback(_drain_task_exception)
        self._inflight[key] = task
        return await asyncio.shield(task)

    @register_command
    async def summary(
        self,
        body: AnalyticsSummaryArgs,
        app_handle: "AppHandle | None" = None,
    ) -> AnalyticsSummaryResult:
        """wire: analytics.summary"""
        del app_handle
        cache_key = "summary:" + json.dumps(
            body.model_dump(by_alias=True), sort_keys=True, separators=(",", ":")
        )
        eff_cache_path = self._effective_cache_db_path()
        result = await self._coalesced_blocking(
            cache_key,
            compute_analytics_summary,
            window=body.window,
            timezone=body.timezone,
            project_id=body.project_id,
            agent_id=body.agent_id,
            role=body.role,
            model=body.model,
            ticket_ref=body.ticket_ref,
            logs_db_path=self._logs_db_path,
            pact_db_path=self._pact_db_path,
            board_db_path=self._board_db_path,
            config_path=self._config_path,
            rollup_db_path=self._rollup_db_path,
            cache_db_path=eff_cache_path,
            codex_homes=self._codex_homes,
            gateway_db_path=self._gateway_db_path,
            nexus_db_path=self._nexus_db_path,
        )
        for alert in result.alerts:
            logger.warning(
                "analytics.budget.%s: %s (scope=%s:%s spent=%.4f limit=%.2f)",
                alert.severity,
                alert.label,
                alert.scope_kind,
                alert.scope_id or "*",
                alert.spent_usd,
                alert.limit_usd,
            )
        return result

    @register_command
    async def agent_usage(
        self,
        body: AnalyticsAgentUsageArgs,
        app_handle: "AppHandle | None" = None,
    ) -> AnalyticsAgentUsageResult:
        """wire: analytics.agent_usage"""
        del app_handle
        cache_key = "agent_usage:" + json.dumps(
            body.model_dump(by_alias=True), sort_keys=True, separators=(",", ":")
        )
        eff_cache_path = self._effective_cache_db_path()
        return await self._coalesced_blocking(
            cache_key,
            compute_agent_usage,
            agent_id=body.agent_id,
            agent_name=body.agent_name,
            window=body.window,
            timezone=body.timezone,
            logs_db_path=self._logs_db_path,
            pact_db_path=self._pact_db_path,
            board_db_path=self._board_db_path,
            config_path=self._config_path,
            rollup_db_path=self._rollup_db_path,
            cache_db_path=eff_cache_path,
            codex_homes=self._codex_homes,
            gateway_db_path=self._gateway_db_path,
            nexus_db_path=self._nexus_db_path,
        )

    @register_command
    async def ticket_usage(
        self,
        body: AnalyticsTicketUsageArgs,
        app_handle: "AppHandle | None" = None,
    ) -> AnalyticsTicketUsageResult:
        """wire: analytics.ticket_usage"""
        del app_handle
        cache_key = "ticket_usage:" + json.dumps(
            body.model_dump(by_alias=True), sort_keys=True, separators=(",", ":")
        )
        eff_cache_path = self._effective_cache_db_path()
        return await self._coalesced_blocking(
            cache_key,
            compute_ticket_usage,
            ticket_ref=body.ticket_ref,
            ticket_id=body.ticket_id,
            timezone=body.timezone,
            logs_db_path=self._logs_db_path,
            pact_db_path=self._pact_db_path,
            board_db_path=self._board_db_path,
            config_path=self._config_path,
            cache_db_path=eff_cache_path,
            codex_homes=self._codex_homes,
            gateway_db_path=self._gateway_db_path,
            nexus_db_path=self._nexus_db_path,
        )

    @register_command
    async def request_log(
        self,
        body: AnalyticsRequestLogArgs,
        app_handle: "AppHandle | None" = None,
    ) -> AnalyticsRequestLogResult:
        """wire: analytics.request_log"""
        del app_handle
        cache_key = "request_log:" + json.dumps(
            body.model_dump(by_alias=True), sort_keys=True, separators=(",", ":")
        )
        eff_cache_path = self._effective_cache_db_path()
        return await self._coalesced_blocking(
            cache_key,
            compute_request_log,
            window=body.window,
            timezone=body.timezone,
            project_id=body.project_id,
            agent_id=body.agent_id,
            role=body.role,
            model=body.model,
            ticket_ref=body.ticket_ref,
            status_class=body.status_class,
            limit=body.limit,
            offset=body.offset,
            logs_db_path=self._logs_db_path,
            pact_db_path=self._pact_db_path,
            board_db_path=self._board_db_path,
            config_path=self._config_path,
            cache_db_path=eff_cache_path,
            codex_homes=self._codex_homes,
            gateway_db_path=self._gateway_db_path,
            nexus_db_path=self._nexus_db_path,
        )

    @register_command
    async def get_config(
        self,
        app_handle: "AppHandle | None" = None,
    ) -> AnalyticsConfigResult:
        """wire: analytics.get_config"""
        del app_handle
        path = self._config_path if self._config_path is not None else analytics_config_path()
        config = await run_blocking(load_analytics_config, path)
        return AnalyticsConfigResult(
            config=config,
            configPath=str(path),
            builtinModelPrices=dict(BUILTIN_MODEL_PRICES),
        )

    @register_command
    async def set_config(
        self,
        body: AnalyticsSetConfigArgs,
        app_handle: "AppHandle | None" = None,
    ) -> AnalyticsConfigResult:
        """wire: analytics.set_config"""
        del app_handle
        path = self._config_path if self._config_path is not None else analytics_config_path()
        saved = await run_blocking(save_analytics_config, body.config, path)
        return AnalyticsConfigResult(
            config=saved,
            configPath=str(path),
            builtinModelPrices=dict(BUILTIN_MODEL_PRICES),
        )
