"""Provider-agnostic usage UI preferences and Gateway subscription projection (T-1310).

Direct vendor OAuth flows, direct vendor quota scrapers, direct Gemini credential reads,
and local account SQLite writes have been retired. Lens leaves any legacy
``subscriptions.sqlite3`` untouched on disk (performing only a one-time read-only
migration of ``warn``/``alert`` thresholds into ``usage-ui-prefs.json``) and keeps
``credential_store.py`` / ``provider_key.py`` intact until T-908 migration.
"""
from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from typing import TYPE_CHECKING

from lens.appspace import resolve_lens_data_home
from lens.domains.usage.prefs import load_ui_thresholds, save_ui_thresholds
from lens.runtime.command import CommandService, register_command
from lens.schemas import UsageArgs, UsageResult
from lens.schemas.usage import UsageDashboard, UsageThresholds

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


def _usage_dir() -> Path:
    return resolve_lens_data_home() / "usage"


def _unavailable(provider: str | None, error: str | None = None) -> UsageResult:
    return UsageResult(available=False, provider=provider, error=error)


class UsageService(CommandService):
    """Lightweight usage threshold preferences & legacy-safe projection. Wire namespace: ``usage``."""

    name = "usage"

    @register_command
    async def get_subscription_usage(
        self,
        body: UsageArgs,
        app_handle: "AppHandle",
    ) -> UsageResult:
        """Return unavailable for legacy direct-credential polling; live accounts live in Gateway."""
        provider_root = body.provider_id.split(":", 1)[0] if body.provider_id else None
        return _unavailable(provider_root)

    @register_command
    async def dashboard(self, app_handle: "AppHandle") -> UsageDashboard:
        """Return UI thresholds without reading or writing legacy subscriptions.sqlite3 accounts."""
        warn, alert = await asyncio.to_thread(load_ui_thresholds, _usage_dir())
        return UsageDashboard(accounts=[], warn=warn, alert=alert)

    @register_command
    async def refresh_dashboard(self, app_handle: "AppHandle") -> UsageDashboard:
        """No-op legacy refresh — live account usage refreshes via Gateway /api/v1/accounts."""
        warn, alert = await asyncio.to_thread(load_ui_thresholds, _usage_dir())
        return UsageDashboard(accounts=[], warn=warn, alert=alert)

    @register_command
    async def configure_thresholds(
        self,
        body: UsageThresholds,
        app_handle: "AppHandle",
    ) -> UsageDashboard:
        """Persist local Lens UI alert/warning thresholds in usage-ui-prefs.json."""
        warn, alert = await asyncio.to_thread(
            save_ui_thresholds, _usage_dir(), body.warn, body.alert
        )
        from lens.bus.core_events import publish_core

        publish_core(
            "lens.core/settings",
            "setting.changed",
            {"key": "usage.thresholds", "warn": warn, "alert": alert},
            by="lens.usage",
        )
        return UsageDashboard(accounts=[], warn=warn, alert=alert)
