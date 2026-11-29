"""Native subscription quota monitoring and the legacy session usage projection."""
from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING

from lens.appspace import resolve_lens_data_home
from lens.runtime.command import CommandService, dispatch, register_command
from lens.domains.usage.monitor import MIN_INTERVAL, UsageMonitor
from lens.schemas.usage import (
    UsageActiveAgentsResult, UsageAddProfile, UsageConnectKey, UsageDashboard, UsageEnabled,
    UsageLoginAttempt, UsageLoginStart, UsageLoginStatus, UsageNewAccount, UsageOAuthSlot,
    UsageRedeem, UsageRedemption, UsageRemoveProfile, UsageRemoveAccount, UsageThresholds, UsageVendor,
)
from lens.schemas import UsageArgs, UsageBucket, UsageResult

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


def _unavailable(provider: str | None, error: str | None = None) -> UsageResult:
    return UsageResult(available=False, provider=provider, error=error)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _utc_iso(timestamp: int) -> str:
    return datetime.fromtimestamp(timestamp, timezone.utc).isoformat().replace("+00:00", "Z")


def _native_subscription_usage(provider: str) -> UsageResult:
    native = "claude" if provider == "claude-code" else "codex"
    monitor = _monitor()
    # The same durable admission gate covers composer refreshes and dashboard polls.
    monitor.poll(native, 1)
    row = next((row for row in monitor.snapshot().accounts if row.provider == native and row.slot == 1), None)
    if row is None or not row.enabled or row.stale or row.auth_state != "ok" or row.observed_at is None:
        return _unavailable(provider)
    now = time.time()
    recent = now - row.observed_at <= MIN_INTERVAL
    buckets = [
        UsageBucket(label=win.label, utilization_pct=100 - win.percent_left,
                    resets_at=_utc_iso(win.resets_at) if win.resets_at is not None else None)
        for win in row.windows
        if win.percent_left is not None and (recent if win.resets_at is None else win.resets_at > now)
    ]
    if not buckets:
        return _unavailable(provider)
    return UsageResult(available=True, provider=provider, plan=row.plan, buckets=buckets,
                       fetched_at=_utc_iso(row.observed_at))


def _buckets_from_snapshot(snapshot: object) -> list[UsageBucket]:
    return [
        UsageBucket(
            label=str(getattr(bucket, "label", "")),
            utilization_pct=getattr(bucket, "utilization_pct", None),
            resets_at=getattr(bucket, "resets_at", None),
        )
        for bucket in getattr(snapshot, "buckets", []) or []
    ]


class UsageService(CommandService):
    """Subscription utilization commands.  wire namespace: ``usage``."""

    name = "usage"

    def _active_provider_id(self) -> str:
        """Resolve the active profile's provider from appspace state.

        Mirrors the OLD ``_profile_bundle_for_execution`` fallback for an empty
        ``provider_id``: read the active profile id from the shared store and ask
        ``ProfileStore`` for its provider. Returns ``""`` when nothing resolves.
        """
        from lens.domains.profiles.constants import DEFAULT_PROFILE_ID
        from lens.domains.profiles.store import ProfileStore

        active_id = str(self.store.get("active_profile_id") or DEFAULT_PROFILE_ID)
        try:
            bundle = ProfileStore().read_profile(active_id)
        except Exception:
            logger.debug("[usage] failed to read active profile %s", active_id, exc_info=True)
            return ""
        if isinstance(bundle, dict):
            return str(bundle.get("provider") or "")
        return ""

    @register_command
    async def get_subscription_usage(
        self,
        body: UsageArgs,
        app_handle: "AppHandle",
    ) -> UsageResult:
        """Project the requested provider into the session usage wire format."""
        provider_id = body.provider_id or self._active_provider_id()
        provider_root = provider_id.split(":", 1)[0] if provider_id else None

        if provider_root in ("claude-code", "codex"):
            return await asyncio.to_thread(_native_subscription_usage, provider_root)

        if provider_root == "gemini-cli":
            from lens import provider_catalog

            gemini = provider_catalog._gemini
            if gemini is None or not hasattr(gemini, "fetch_usage"):
                return _unavailable("gemini-cli", "egregore-gemini-cli extension not installed")
            try:
                creds = gemini.read_gemini_credentials() or {}
                token = creds.get("access_token")
                if not token:
                    return _unavailable("gemini-cli", "no Gemini credentials")
                project_id = await asyncio.to_thread(gemini.resolve_project_id)
                if not project_id:
                    return _unavailable("gemini-cli", "no GCP project resolved")
                snapshot = await asyncio.to_thread(gemini.fetch_usage, token, project_id)
            except Exception:
                return _unavailable("gemini-cli", "Usage check unavailable")
            if snapshot is None:
                return _unavailable("gemini-cli", "upstream returned no data")
            return UsageResult(
                available=True,
                provider="gemini-cli",
                plan=getattr(snapshot, "plan", None),
                buckets=_buckets_from_snapshot(snapshot),
                extra=None,
                fetched_at=_now_iso(),
            )

        # Non-OAuth (or unresolved) provider: no subscription surface to report.
        return _unavailable(provider_root)

    @register_command
    async def dashboard(self, app_handle: "AppHandle") -> UsageDashboard:
        return await asyncio.to_thread(lambda: _monitor().snapshot())

    @register_command
    async def refresh_dashboard(self, app_handle: "AppHandle") -> UsageDashboard:
        store = await asyncio.to_thread(_monitor)
        due = await asyncio.to_thread(store.due, int(time.time()))
        # Keep the oldest due slot first within each shared vendor cooldown.
        def poll_vendor(provider):
            for vendor, slot in due:
                if vendor == provider:
                    store.poll(provider, slot)
        await asyncio.gather(*(asyncio.to_thread(poll_vendor, provider) for provider in dict.fromkeys(p for p, _ in due)))
        for event in await asyncio.to_thread(store.claim_alerts, int(time.time())):
            try:
                receipt = await dispatch("nexus.notify_quota", event, app_handle)
                if receipt.delivered:
                    await asyncio.to_thread(store.acknowledge, event["event_id"])
            except Exception:
                # Optional Nexus installation, unavailable gateway or lost ack.
                # The durable event is eligible again after its retry deadline.
                continue
        return await asyncio.to_thread(store.snapshot)

    @register_command
    async def configure_monitor(self, body: UsageEnabled, app_handle: "AppHandle") -> UsageDashboard:
        return await asyncio.to_thread(_change_dashboard, UsageMonitor.set_enabled, body.provider, body.slot, body.enabled)

    @register_command
    async def configure_thresholds(self, body: UsageThresholds, app_handle: "AppHandle") -> UsageDashboard:
        return await asyncio.to_thread(_change_dashboard, UsageMonitor.set_thresholds, body.warn, body.alert)

    @register_command
    async def add_capture_profile(self, body: UsageAddProfile, app_handle: "AppHandle") -> UsageDashboard:
        return await asyncio.to_thread(_change_dashboard, UsageMonitor.add_profile, body.provider)

    @register_command
    async def remove_capture_profile(self, body: UsageRemoveProfile, app_handle: "AppHandle") -> UsageDashboard:
        return await asyncio.to_thread(_change_dashboard, UsageMonitor.remove_profile, body.provider, body.slot, legacy=True)


    @register_command
    async def add_account(self, body: UsageVendor, app_handle: "AppHandle") -> UsageNewAccount:
        def add():
            store = _monitor()
            slot = store.add_profile(body.provider)
            return UsageNewAccount(slot=slot, dashboard=store.snapshot())
        return await asyncio.to_thread(add)

    @register_command
    async def remove_account(self, body: UsageRemoveAccount, app_handle: "AppHandle") -> UsageDashboard:
        return await asyncio.to_thread(_change_dashboard, UsageMonitor.remove_profile, body.provider, body.slot,
                                       body.account_version, legacy="account_version" not in body.model_fields_set)

    @register_command
    async def connect_key(self, body: UsageConnectKey, app_handle: "AppHandle") -> UsageDashboard:
        from .credential_store import save_api_key
        def connect():
            store = _monitor()
            with store.active_account(body.provider, body.slot):
                save_api_key(body.provider, body.slot, body.api_key.get_secret_value())
            return store.snapshot()
        return await asyncio.to_thread(connect)

    @register_command
    async def begin_sign_in(self, body: UsageOAuthSlot, app_handle: "AppHandle") -> UsageLoginStart:
        from .oauth import MissingRegistration, start_login
        def begin():
            with _monitor().active_account(body.provider, body.slot):
                try:
                    return UsageLoginStart.model_validate(start_login(body.provider, body.slot))
                except MissingRegistration:
                    return UsageLoginStart(status="unconfigured")
        return await asyncio.to_thread(begin)

    @register_command
    async def complete_sign_in(self, body: UsageLoginAttempt, app_handle: "AppHandle") -> UsageLoginStatus:
        from .oauth import finish_login
        result = await asyncio.to_thread(finish_login, body.provider, body.slot, body.login_id)
        status = result["status"]
        if status in ("connected", "complete"):
            return UsageLoginStatus(status="complete")
        if status == "pending":
            return UsageLoginStatus(status="pending")
        normalized = "expired" if status == "expired" else "failed"
        step = result.get("step")
        detail = result.get("detail")
        error = result.get("error") or ("Sign-in timed out." if normalized == "expired" else "Sign-in could not be completed.")
        logger.warning("usage.complete_sign_in[%s:%d] status=%s step=%s detail=%s",
                       body.provider, body.slot, normalized, step, detail)
        return UsageLoginStatus(status=normalized, step=step, detail=detail, error=error)

    @register_command
    async def cancel_sign_in(self, body: UsageLoginAttempt, app_handle: "AppHandle") -> UsageLoginStatus:
        from .oauth import cancel_login
        result = await asyncio.to_thread(cancel_login, body.provider, body.slot, body.login_id)
        return UsageLoginStatus(status="cancelled", in_flight=bool(result.get("in_flight", False)))

    @register_command
    async def redeem_reset(self, body: UsageRedeem, app_handle: "AppHandle") -> UsageRedemption:
        def redeem():
            store = _monitor()
            outcome = store.redeem(body.slot, body.account_version, str(body.request_id)) if body.confirmed else "refused"
            return UsageRedemption(outcome=outcome, dashboard=store.snapshot())
        return await asyncio.to_thread(redeem)

    @register_command
    async def active_agents(self, body: UsageVendor, app_handle: "AppHandle") -> UsageActiveAgentsResult:
        try:
            result = await dispatch("nexus.list_active_agents", {"provider": body.provider}, app_handle)
            raw = result.model_dump(by_alias=True) if hasattr(result, "model_dump") else result
            return UsageActiveAgentsResult.model_validate(raw)
        except Exception:
            # Optional Nexus installation or unavailable gateway.
            return UsageActiveAgentsResult(agents=[])


@lru_cache(maxsize=4)
def _open_monitor(path: Path):
    return UsageMonitor(path)


def _monitor():
    return _open_monitor(resolve_lens_data_home() / "usage" / "subscriptions.sqlite3")


def _change_dashboard(method, *args, **kwargs):
    store = _monitor()
    method(store, *args, **kwargs)
    return store.snapshot()
