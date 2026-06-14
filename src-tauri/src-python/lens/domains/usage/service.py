"""Subscription usage domain.

Reports subscription utilization for the OAuth-connected provider behind a
session/profile. The live provider extensions (``egregore_claude_code`` /
``egregore_codex`` / ``egregore_gemini_cli``) are consumed through
``lens.provider_catalog`` — the same bindings the model catalog reads — so no
provider call is re-derived here. When an extension or its OAuth credentials are
absent, a well-formed ``available=False`` result is returned (every required
field populated).
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from typing import TYPE_CHECKING

from lens.log_bridge import install_frontend_log_handler
from lens.runtime.command import CommandService, register_command
from lens.schemas import UsageArgs, UsageBucket, UsageExtra, UsageResult

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


def _unavailable(provider: str | None, error: str | None = None) -> UsageResult:
    return UsageResult(available=False, provider=provider, error=error)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _extra_from_snapshot(extra: object) -> UsageExtra | None:
    if extra is None:
        return None
    return UsageExtra(
        is_enabled=bool(getattr(extra, "is_enabled", False)),
        monthly_limit=getattr(extra, "monthly_limit", None),
        used_credits=getattr(extra, "used_credits", None),
        utilization_pct=getattr(extra, "utilization_pct", None),
        currency=getattr(extra, "currency", None),
    )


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
        """Subscription utilization for the requested OAuth provider.

        Consumes the live provider extension via ``lens.provider_catalog``; when
        the extension or its credentials are missing, returns a populated
        ``available=False`` result.  wire: usage.get_subscription_usage
        """
        install_frontend_log_handler(app_handle)
        from lens import provider_catalog

        provider_id = body.provider_id or self._active_provider_id()
        provider_root = provider_id.split(":", 1)[0] if provider_id else None

        if provider_root == "anthropic-oauth":
            claude_code = provider_catalog._cc
            if claude_code is None or not hasattr(claude_code, "fetch_usage"):
                return _unavailable("anthropic-oauth", "egregore-claude-code extension not installed")
            try:
                creds = claude_code.read_claude_code_credentials() or {}
                token = creds.get("accessToken") or creds.get("access_token")
                if not token:
                    return _unavailable("anthropic-oauth", "no Claude Code credentials")
                snapshot = await asyncio.to_thread(claude_code.fetch_usage, token)
            except Exception as exc:
                logger.exception("[usage] anthropic fetch_usage failed")
                return _unavailable("anthropic-oauth", str(exc))
            if snapshot is None:
                return _unavailable("anthropic-oauth", "upstream returned no data")
            return UsageResult(
                available=True,
                provider="anthropic-oauth",
                buckets=_buckets_from_snapshot(snapshot),
                extra=_extra_from_snapshot(getattr(snapshot, "extra", None)),
                fetched_at=_now_iso(),
            )

        if provider_root == "codex-oauth":
            codex = provider_catalog._codex
            if codex is None or not hasattr(codex, "fetch_usage"):
                return _unavailable("codex-oauth", "egregore-codex extension not installed")
            try:
                creds = codex.read_codex_credentials() or {}
                token = creds.get("access_token")
                account_id = creds.get("account_id")
                if not token or not account_id:
                    return _unavailable("codex-oauth", "no Codex credentials")
                snapshot = await asyncio.to_thread(codex.fetch_usage, token, account_id)
            except Exception as exc:
                logger.exception("[usage] codex fetch_usage failed")
                return _unavailable("codex-oauth", str(exc))
            if snapshot is None:
                return _unavailable("codex-oauth", "upstream returned no data")
            return UsageResult(
                available=True,
                provider="codex-oauth",
                plan=getattr(snapshot, "plan", None),
                buckets=_buckets_from_snapshot(snapshot),
                extra=_extra_from_snapshot(getattr(snapshot, "extra", None)),
                fetched_at=_now_iso(),
            )

        if provider_root == "gemini-oauth":
            gemini = provider_catalog._gemini
            if gemini is None or not hasattr(gemini, "fetch_usage"):
                return _unavailable("gemini-oauth", "egregore-gemini-cli extension not installed")
            try:
                creds = gemini.read_gemini_credentials() or {}
                token = creds.get("access_token")
                if not token:
                    return _unavailable("gemini-oauth", "no Gemini credentials")
                project_id = await asyncio.to_thread(gemini.resolve_project_id)
                if not project_id:
                    return _unavailable("gemini-oauth", "no GCP project resolved")
                snapshot = await asyncio.to_thread(gemini.fetch_usage, token, project_id)
            except Exception as exc:
                logger.exception("[usage] gemini fetch_usage failed")
                return _unavailable("gemini-oauth", str(exc))
            if snapshot is None:
                return _unavailable("gemini-oauth", "upstream returned no data")
            return UsageResult(
                available=True,
                provider="gemini-oauth",
                plan=getattr(snapshot, "plan", None),
                buckets=_buckets_from_snapshot(snapshot),
                extra=None,
                fetched_at=_now_iso(),
            )

        # Non-OAuth (or unresolved) provider: no subscription surface to report.
        return _unavailable(provider_root)
