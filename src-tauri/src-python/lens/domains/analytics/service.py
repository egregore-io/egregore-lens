"""PyTauri command service for Lens unified proxy & ticket analytics (`analytics.*`)."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import TYPE_CHECKING

from lens.domains.analytics.engine import (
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
    ) -> None:
        self._logs_db_path = logs_db_path
        self._pact_db_path = pact_db_path
        self._board_db_path = board_db_path
        self._config_path = config_path
        super().__init__()

    @register_command
    async def summary(
        self,
        body: AnalyticsSummaryArgs,
        app_handle: "AppHandle | None" = None,
    ) -> AnalyticsSummaryResult:
        """wire: analytics.summary"""
        del app_handle
        result = await run_blocking(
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
        return await run_blocking(
            compute_agent_usage,
            agent_id=body.agent_id,
            agent_name=body.agent_name,
            window=body.window,
            timezone=body.timezone,
            logs_db_path=self._logs_db_path,
            pact_db_path=self._pact_db_path,
            board_db_path=self._board_db_path,
            config_path=self._config_path,
        )

    @register_command
    async def ticket_usage(
        self,
        body: AnalyticsTicketUsageArgs,
        app_handle: "AppHandle | None" = None,
    ) -> AnalyticsTicketUsageResult:
        """wire: analytics.ticket_usage"""
        del app_handle
        return await run_blocking(
            compute_ticket_usage,
            ticket_ref=body.ticket_ref,
            ticket_id=body.ticket_id,
            timezone=body.timezone,
            logs_db_path=self._logs_db_path,
            pact_db_path=self._pact_db_path,
            board_db_path=self._board_db_path,
            config_path=self._config_path,
        )

    @register_command
    async def request_log(
        self,
        body: AnalyticsRequestLogArgs,
        app_handle: "AppHandle | None" = None,
    ) -> AnalyticsRequestLogResult:
        """wire: analytics.request_log"""
        del app_handle
        return await run_blocking(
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
