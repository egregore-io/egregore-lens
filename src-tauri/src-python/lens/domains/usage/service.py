"""Subscription usage domain.

Reports subscription utilization for OAuth-connected providers.

DEFERRED (runtime coupling — not built here):
  - get_subscription_usage: requires live provider extension objects
    (claude_code.fetch_usage, codex.fetch_usage, gemini.fetch_usage),
    get_current_session_id() → session_manager().current_session_id, and
    profile_bundle_for_execution() → bridge_parts/profiles._profile_bundle_for_execution.
    All three legs (anthropic-oauth, codex-oauth, gemini-oauth) have this
    coupling.  File: _src-tauri/src-python/lens/commands/usage.py, line 33.

The service class is registered so the ``usage.*`` namespace exists in
``_REGISTRY``; the single deferred command will be added once provider
injection is wired through the new runtime seam.
"""

from __future__ import annotations

from lens.runtime.command import CommandService


class UsageService(CommandService):
    """Subscription utilization commands.  wire namespace: ``usage``."""

    name = "usage"

    # No portable commands to register yet — the single command
    # (get_subscription_usage) is deferred pending runtime provider injection.
    # When added, it will follow the sig:
    #   async def get_subscription_usage(self, body: UsageArgs, app_handle: "AppHandle") -> UsageResult
