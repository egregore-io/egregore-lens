"""Subscription usage command registration."""

from __future__ import annotations

import asyncio
from datetime import datetime as _dt
from typing import Any, Callable

try:
    from pytauri import AppHandle
except (ImportError, RuntimeError):
    class AppHandle:  # type: ignore[no-redef]
        pass

from ..schemas import UsageArgs, UsageBucket, UsageExtra, UsageResult


def _unavailable(provider: str | None, error: str | None = None) -> UsageResult:
    return UsageResult(available=False, provider=provider, error=error)


def register(
    commands: Any,
    *,
    logger: Any,
    get_current_session_id: Callable[[], str | None],
    profile_bundle_for_execution: Callable[[str | None], tuple[str, dict[str, Any]]],
    install_frontend_log_handler: Callable[[Any], None],
    claude_code: Any,
    codex: Any,
    gemini: Any,
) -> None:
    @commands.command()
    async def get_subscription_usage(
        body: UsageArgs,
        app_handle: AppHandle,
    ) -> UsageResult:
        """Subscription utilization for the requested OAuth provider."""
        install_frontend_log_handler(app_handle)
        provider_id = body.provider_id
        if not provider_id:
            _, active = profile_bundle_for_execution(get_current_session_id())
            provider_id = (active or {}).get("provider") or ""
        provider_root = provider_id.split(":", 1)[0] if provider_id else None

        if provider_root == "anthropic-oauth":
            if claude_code is None or not hasattr(claude_code, "fetch_usage"):
                return _unavailable(
                    "anthropic-oauth",
                    "egregore-claude-code extension not installed",
                )
            try:
                creds = claude_code.read_claude_code_credentials() or {}
                token = creds.get("accessToken") or creds.get("access_token")
                if not token:
                    return _unavailable("anthropic-oauth", "no Claude Code credentials")
                snapshot = await asyncio.to_thread(claude_code.fetch_usage, token)
            except Exception as e:
                logger.exception("[usage] fetch_usage failed")
                return _unavailable("anthropic-oauth", str(e))
            if snapshot is None:
                return _unavailable("anthropic-oauth", "upstream returned no data")
            return UsageResult(
                available=True,
                provider="anthropic-oauth",
                buckets=[
                    UsageBucket(
                        label=b.label,
                        utilization_pct=b.utilization_pct,
                        resets_at=b.resets_at,
                    )
                    for b in snapshot.buckets
                ],
                extra=UsageExtra(
                    is_enabled=snapshot.extra.is_enabled,
                    monthly_limit=snapshot.extra.monthly_limit,
                    used_credits=snapshot.extra.used_credits,
                    utilization_pct=snapshot.extra.utilization_pct,
                    currency=snapshot.extra.currency,
                ) if snapshot.extra is not None else None,
                fetched_at=_dt.utcnow().isoformat() + "Z",
            )

        if provider_root == "codex-oauth":
            if codex is None or not hasattr(codex, "fetch_usage"):
                return _unavailable("codex-oauth", "egregore-codex extension not installed")
            try:
                creds = codex.read_codex_credentials() or {}
                token = creds.get("access_token")
                account_id = creds.get("account_id")
                if not token or not account_id:
                    return _unavailable("codex-oauth", "no Codex credentials")
                snapshot = await asyncio.to_thread(codex.fetch_usage, token, account_id)
            except Exception as e:
                logger.exception("[usage] codex fetch_usage failed")
                return _unavailable("codex-oauth", str(e))
            if snapshot is None:
                return _unavailable("codex-oauth", "upstream returned no data")
            return UsageResult(
                available=True,
                provider="codex-oauth",
                plan=snapshot.plan,
                buckets=[
                    UsageBucket(
                        label=b.label,
                        utilization_pct=b.utilization_pct,
                        resets_at=b.resets_at,
                    )
                    for b in snapshot.buckets
                ],
                extra=UsageExtra(
                    is_enabled=snapshot.extra.is_enabled,
                    monthly_limit=snapshot.extra.monthly_limit,
                    used_credits=snapshot.extra.used_credits,
                    utilization_pct=snapshot.extra.utilization_pct,
                    currency=snapshot.extra.currency,
                ) if snapshot.extra is not None else None,
                fetched_at=_dt.utcnow().isoformat() + "Z",
            )

        if provider_root == "gemini-oauth":
            if gemini is None or not hasattr(gemini, "fetch_usage"):
                return _unavailable(
                    "gemini-oauth",
                    "egregore-gemini-cli extension not installed",
                )
            try:
                creds = gemini.read_gemini_credentials() or {}
                token = creds.get("access_token")
                if not token:
                    return _unavailable("gemini-oauth", "no Gemini credentials")
                project_id = await asyncio.to_thread(gemini.resolve_project_id)
                if not project_id:
                    return _unavailable("gemini-oauth", "no GCP project resolved")
                snapshot = await asyncio.to_thread(gemini.fetch_usage, token, project_id)
            except Exception as e:
                logger.exception("[usage] gemini fetch_usage failed")
                return _unavailable("gemini-oauth", str(e))
            if snapshot is None:
                return _unavailable("gemini-oauth", "upstream returned no data")
            return UsageResult(
                available=True,
                provider="gemini-oauth",
                plan=snapshot.plan,
                buckets=[
                    UsageBucket(
                        label=b.label,
                        utilization_pct=b.utilization_pct,
                        resets_at=b.resets_at,
                    )
                    for b in snapshot.buckets
                ],
                extra=None,
                fetched_at=_dt.utcnow().isoformat() + "Z",
            )

        return UsageResult(
            available=False,
            provider=provider_root,
        )
