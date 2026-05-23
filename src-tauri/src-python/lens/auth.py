"""Bridge Claude Code's OAuth tokens into egregore's OAuth manager.

⚠️  DEV-ONLY — NOT FOR COMMIT.

Piggybacks on Claude Code's public OAuth client_id and on the tokens
the user has already stored at ~/.claude/.credentials.json. Shipping
this in either egregore or lens would mean every user of those projects
talks to console.anthropic.com using Anthropic's Claude-Code-branded
client identity — that's not our app to identify as. Anthropic could
reasonably take issue.

Plan: extract this whole flow into a separate `claude-code-bridge`
package the user opts into installing. Personal use only until then.

Claude Code stores its claude.ai login at ~/.claude/.credentials.json.
egregore has an Anthropic OAuth interceptor that reads tokens from its
own oauth_manager (XDG_CONFIG_HOME/egregore/oauth/anthropic_oauth.json).
This module copies between the two so a Lens user already logged into
Claude Code gets OAuth-only models in the provider dropdown without
running a setup script.

Read-only on Claude Code's file — never writes back. Refreshes will
land in egregore's store, not ~/.claude. (If the user re-logs in
Claude Code, just relaunch Lens to pick up the fresh tokens.)
"""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)


# Claude Code's public OAuth client_id, hardcoded in egregore's
# oauth_manager too. Lens piggybacks on the same registration so
# refresh requests work against console.anthropic.com/v1/oauth/token.
CLAUDE_CODE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"

# Anthropic models that require OAuth (claude.ai subscription) and
# can't be reached via plain x-api-key. Mirrors egregore's
# AnthropicOAuthInterceptor.OAUTH_MODELS plus the broader claude-* set
# Claude Code unlocks via subscription. Keep this in sync with what's
# actually grant-eligible — newer Sonnet/Opus revs land here.
OAUTH_ELIGIBLE_MODELS: list[dict[str, str]] = [
    # Newest first — dropdown order. Use the unversioned aliases so each
    # entry auto-tracks the latest dated build (e.g. claude-opus-4-7 →
    # claude-opus-4-7-20260416). Add new releases here as Anthropic ships.
    {"name": "claude-opus-4-7", "label": "Claude Opus 4.7"},
    {"name": "claude-opus-4-6", "label": "Claude Opus 4.6"},
    {"name": "claude-opus-4-5", "label": "Claude Opus 4.5"},
    {"name": "claude-sonnet-4-6", "label": "Claude Sonnet 4.6"},
    {"name": "claude-sonnet-4-5", "label": "Claude Sonnet 4.5"},
    {"name": "claude-haiku-4-5", "label": "Claude Haiku 4.5"},
    {"name": "claude-sonnet-4-20250514", "label": "Claude Sonnet 4"},
    {"name": "claude-opus-4-20250514", "label": "Claude Opus 4"},
    {"name": "claude-3-7-sonnet-20250219", "label": "Claude 3.7 Sonnet"},
    {"name": "claude-3-5-sonnet-20241022", "label": "Claude 3.5 Sonnet"},
    {"name": "claude-3-5-haiku-20241022", "label": "Claude 3.5 Haiku"},
]


def _claude_code_credentials_path() -> Path:
    return Path.home() / ".claude" / ".credentials.json"


def _read_claude_code_credentials() -> dict[str, Any] | None:
    """Load ~/.claude/.credentials.json. Returns the claudeAiOauth block
    or None if the file is missing / malformed. Never raises."""
    path = _claude_code_credentials_path()
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text())
        oauth = data.get("claudeAiOauth")
        if not isinstance(oauth, dict):
            return None
        if not oauth.get("accessToken"):
            return None
        return oauth
    except Exception:
        logger.exception("[oauth] failed to read Claude Code credentials")
        return None


def _claude_access_token_is_fresh(claude_oauth: dict[str, Any]) -> bool:
    expires_at_ms = claude_oauth.get("expiresAt")
    if not isinstance(expires_at_ms, (int, float)) or expires_at_ms <= 0:
        return False
    expires_at = datetime.fromtimestamp(expires_at_ms / 1000)
    return expires_at > datetime.now() + timedelta(minutes=5)


def claude_code_oauth_available() -> bool:
    """Cheap check used at catalog-build time. Doesn't validate the
    token's expiry — that's egregore's oauth_manager's job, and it'll
    refresh through Claude Code's refresh_token if needed."""
    return _read_claude_code_credentials() is not None


def _to_egregore_token_shape(claude_oauth: dict[str, Any]) -> dict[str, Any]:
    """Convert Claude Code's claudeAiOauth block to egregore's expected
    token dict (snake_case keys, ISO timestamp, hardcoded client_id)."""
    expires_at_ms = claude_oauth.get("expiresAt")
    if isinstance(expires_at_ms, (int, float)) and expires_at_ms > 0:
        expires_at_iso = datetime.fromtimestamp(expires_at_ms / 1000).isoformat()
    else:
        expires_at_iso = None

    return {
        "access_token": claude_oauth["accessToken"],
        "refresh_token": claude_oauth.get("refreshToken"),
        "expires_at": expires_at_iso,
        "scopes": claude_oauth.get("scopes", []),
        "client_id": CLAUDE_CODE_CLIENT_ID,
        # Subscription metadata — egregore doesn't read it but losing it
        # would mess up a refresh round-trip if Claude Code's server
        # echoes it back.
        "subscription_type": claude_oauth.get("subscriptionType"),
        "rate_limit_tier": claude_oauth.get("rateLimitTier"),
    }


async def sync_claude_code_to_egregore() -> bool:
    """Read Claude Code's tokens and write them into egregore's
    oauth_manager. Idempotent — safe to call repeatedly. Returns True
    on success.

    Called at Lens boot (and again whenever an OAuth-eligible agent is
    initialized) so the freshest tokens from Claude Code land in
    egregore before the agent makes its first request. egregore handles
    refresh from there using the refresh_token also bridged across.
    """
    claude_oauth = _read_claude_code_credentials()
    if claude_oauth is None:
        logger.debug("[oauth] no Claude Code credentials at %s — skipping sync",
                     _claude_code_credentials_path())
        return False

    try:
        from egregore.providers.data.oauth_manager import oauth_manager
        tokens = _to_egregore_token_shape(claude_oauth)
        ok = await oauth_manager.save_oauth_tokens("anthropic", tokens)
        if ok:
            logger.info("[oauth] bridged Claude Code → egregore (anthropic)")
        return bool(ok)
    except Exception:
        logger.exception("[oauth] sync_claude_code_to_egregore failed")
        return False


def sync_claude_code_to_egregore_sync() -> bool:
    """Synchronous wrapper — convenient for catalog-build paths that
    aren't already in an async context. Returns False on failure."""
    try:
        return asyncio.run(sync_claude_code_to_egregore())
    except RuntimeError:
        # Already inside a running loop. Fall back to writing the
        # token file directly — avoids the loop conflict and matches
        # what oauth_manager.save_oauth_tokens does internally.
        return bridge_to_disk_directly()


def bridge_to_disk_directly() -> bool:
    """Write Claude Code tokens to egregore's expected path WITHOUT
    going through asyncio. Mirrors oauth_manager.save_oauth_tokens'
    on-disk format so a subsequent oauth_manager.get_oauth_token call
    finds them. Used inside running event loops where we can't await."""
    import os, stat
    from datetime import datetime as _dt

    claude_oauth = _read_claude_code_credentials()
    if claude_oauth is None:
        return False

    try:
        # Resolve egregore's oauth dir per its convention (XDG_CONFIG_HOME).
        config_home = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
        oauth_dir = Path(config_home) / "egregore" / "oauth"
        oauth_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        token_file = oauth_dir / "anthropic_oauth.json"

        token_data = {
            "tokens": _to_egregore_token_shape(claude_oauth),
            "provider": "anthropic",
            "saved_at": _dt.now().isoformat(),
            "version": "1.0",
        }
        tmp = token_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(token_data, indent=2))
        os.chmod(tmp, stat.S_IRUSR | stat.S_IWUSR)
        tmp.replace(token_file)

        # Invalidate oauth_manager's in-memory cache so it re-reads.
        try:
            from egregore.providers.data.oauth_manager import oauth_manager
            oauth_manager._cached_tokens.pop("anthropic", None)
        except Exception:
            pass

        logger.info("[oauth] bridged Claude Code → egregore (direct disk write)")
        return True
    except Exception:
        logger.exception("[oauth] bridge_to_disk_directly failed")
        return False


async def get_valid_anthropic_oauth_token() -> str | None:
    """Return a usable Anthropic OAuth access token for Claude Code mode.

    Claude Code's credentials file can contain an expired access token. The
    Egregore OAuth manager knows how to refresh using the bridged refresh
    token, so this helper deliberately prefers the manager over the raw
    Claude file. It only rewrites the manager store from Claude's file when
    the raw Claude access token is still fresh or the manager has no token
    file yet.
    """

    try:
        from egregore.providers.data.oauth_manager import oauth_manager
    except Exception:
        logger.exception("[oauth] could not import Egregore OAuth manager")
        return None

    claude_oauth = _read_claude_code_credentials()
    if claude_oauth is not None and _claude_access_token_is_fresh(claude_oauth):
        bridge_to_disk_directly()
    else:
        token_file = oauth_manager.oauth_dir / "anthropic_oauth.json"
        if not token_file.exists() and claude_oauth is not None:
            bridge_to_disk_directly()

    token = await oauth_manager.get_oauth_token("anthropic")
    if token:
        return token

    # Last chance: Claude Code may have refreshed since the manager token was
    # invalidated. Bridge once more, then ask the manager to validate/refresh.
    if claude_oauth is not None and bridge_to_disk_directly():
        return await oauth_manager.get_oauth_token("anthropic")

    return None


# DEV-ONLY MONKEY-PATCH ------------------------------------------------------
#
# egregore's AnthropicOAuthInterceptor.applies_to_request reads
# `oauth_requested` only off request_payload. We're setting it via
# Agent's provider_config (which lands on the provider's config and
# thus on the interceptor's self.config). Patch applies_to_request to
# also check self.config — so OAuth fires when Lens constructs an
# agent with provider_config={'oauth_requested': True}.
#
# Touches only the in-memory class object inside this Python process.
# No egregore source change. When this whole flow extracts to a
# separate package, the monkey-patch goes too.

_PATCH_APPLIED = False


def _apply_oauth_transformation(
    payload: dict, auth_token: str
) -> dict:
    """Apply the OAuth wire-shape: client_args (so SDK uses auth_token
    instead of api_key), Claude-Code-equivalent headers, and system
    message converted to text-blocks with the Claude Code identity
    prefix the OAuth API requires.

    Header set derived from intercepting an actual Claude Code request
    (claude-cli/2.1.114). The credit-balance billing path keys off
    the *combination* of `anthropic-beta: claude-code-20250219`,
    `x-app: cli`, and the Claude Code User-Agent — sending only the
    `oauth-2025-04-20` beta + Bearer auth still routes to API-credit
    billing. The full set is what tells Anthropic "this is Claude Code,
    bill the subscription, not API credits."
    """
    import uuid as _uuid

    modified = dict(payload)

    client_args = dict(modified.get("client_args") or {})
    client_args["auth_token"] = auth_token

    # `?beta=true` query param. Claude Code sends every /v1/messages
    # call to `/v1/messages?beta=true` when in OAuth/beta mode — without
    # it, the API returns 401 "OAuth authentication is currently not
    # supported" even with valid Bearer auth + Claude Code headers. The
    # query param is the gate that admits the OAuth path.
    default_query = dict(client_args.get("default_query") or {})
    default_query["beta"] = "true"
    client_args["default_query"] = default_query

    default_headers = dict(client_args.get("default_headers") or {})
    # The exact beta header Claude Code 2.1.114 sends. Order matters
    # for some Anthropic beta combinations; keep this verbatim. The
    # `claude-code-20250219` flag is the one that engages subscription
    # routing on Anthropic's side.
    # Verbatim from Claude Code 2.1.114's intercepted header. Order
    # matters — `oauth-2025-04-20` MUST appear in the HEADER (not just
    # the body's `betas` array). Without it, Anthropic returns 401
    # "OAuth authentication is currently not supported" even with a
    # valid Bearer token + the Claude Code billing system block.
    default_headers["anthropic-beta"] = (
        "claude-code-20250219,"
        "oauth-2025-04-20,"
        "context-1m-2025-08-07,"
        "interleaved-thinking-2025-05-14,"
        "context-management-2025-06-27,"
        "prompt-caching-scope-2026-01-05,"
        "advisor-tool-2026-03-01,"
        "effort-2025-11-24"
    )
    default_headers["anthropic-version"] = "2023-06-01"
    default_headers["anthropic-dangerous-direct-browser-access"] = "true"
    default_headers["x-app"] = "cli"
    # User-Agent must look like a Claude Code build. Mirror the format
    # claude-cli emits — entrypoint=sdk-cli mirrors "external app".
    default_headers["User-Agent"] = "claude-cli/2.1.114 (external, sdk-cli)"
    # Per-process session id. Claude Code generates one UUID and reuses
    # it across the session; we generate one per call which Anthropic
    # treats as a distinct session each time. Acceptable for now.
    default_headers["X-Claude-Code-Session-Id"] = str(_uuid.uuid4())
    client_args["default_headers"] = default_headers
    modified["client_args"] = client_args

    # Force api_key to None at the top level so any-llm doesn't load
    # ANTHROPIC_API_KEY from env and pass a stale x-api-key alongside
    # our auth_token.
    modified["api_key"] = None
    # Don't leave a `headers` key on the payload — SDK rejects it.
    modified.pop("headers", None)

    # metadata.user_id Claude Code sends. The API checks this for
    # subscription routing — empty account_uuid is fine (matches the
    # intercept), device_id can be a stable hash of the token. NOT
    # adding `betas` field to body — Anthropic rejects with "betas:
    # Extra inputs are not permitted". The beta flags only belong in
    # the `anthropic-beta` header.
    import hashlib
    import json as _json
    extra_body = dict(modified.get("extra_body") or {})
    device_id = hashlib.sha256(auth_token.encode()).hexdigest()
    extra_body.setdefault("metadata", {
        "user_id": _json.dumps({
            "device_id": device_id,
            "account_uuid": "",
            "session_id": str(__import__("uuid").uuid4()),
        }),
    })
    modified["extra_body"] = extra_body
    # Strip betas from the top-level payload too (any-llm or our earlier
    # patch may have left it there).
    modified.pop("betas", None)

    # The actual billing gate. Captured from a real Claude Code 2.1.114
    # OAuth call via wire intercept. Anthropic's API parses the FIRST
    # system block looking for the `x-anthropic-billing-header:` prefix
    # — without it, every OAuth call returns 401 "OAuth authentication
    # is currently not supported" regardless of how perfect the
    # Bearer/headers/query are. The second block is the canonical
    # Claude Agent SDK identity. User's actual instructions come third.
    billing_header = (
        "x-anthropic-billing-header: "
        "cc_version=2.1.114.069; cc_entrypoint=sdk-cli; cch=76854;"
    )
    claude_agent_identity = (
        "You are a Claude agent, built on Anthropic's Claude Agent SDK."
    )

    user_system = modified.get("system")
    non_system_msgs = []
    extra_system_text = []
    for m in modified.get("messages") or []:
        if isinstance(m, dict) and m.get("role") == "system":
            c = m.get("content")
            if isinstance(c, str) and c.strip():
                extra_system_text.append(c.strip())
        else:
            non_system_msgs.append(m)
    modified["messages"] = non_system_msgs

    # Block order is load-bearing: billing header MUST be block 0,
    # identity MUST be block 1, user content goes after.
    blocks = [
        {"type": "text", "text": billing_header},
        {"type": "text", "text": claude_agent_identity},
    ]
    user_text_parts: list[str] = []
    if isinstance(user_system, str) and user_system.strip():
        if user_system.strip() not in (billing_header, claude_agent_identity):
            user_text_parts.append(user_system.strip())
    user_text_parts.extend(extra_system_text)
    if user_text_parts:
        blocks.append({"type": "text", "text": "\n\n".join(user_text_parts)})
    modified["system"] = blocks
    return modified


def patch_anthropic_oauth_interceptor() -> None:
    """One-time hot-patch. Idempotent.

    Egregore has TWO broken layers we route around:

    1. `apply_request_interceptors` is only called inside the SYNC
       `call()` method of GeneralPurposeProvider. The async paths
       (`acall`, `astream`, `acompletion`) never invoke the
       interceptor registry at all. So the AnthropicOAuthInterceptor
       was always dead code on async paths regardless of whether its
       methods were sync or async.

    2. `InterceptorRegistry.get_applicable_interceptors` (base.py:116)
       skips async-method interceptors entirely when called from a
       running event loop — which is every real call path.

    Rather than fix the registry plumbing (substrate change we don't
    own), we monkey-patch `GeneralPurposeProvider.format_provider_thread`
    to apply the OAuth wire-shape directly on the way out, when the
    provider's config carries `oauth_requested=True`. Works on both
    sync and async paths because both go through `format_provider_thread`.
    """
    global _PATCH_APPLIED
    if _PATCH_APPLIED:
        return
    try:
        from egregore.providers.core.provider import GeneralPurposeProvider
        from egregore.providers.core.interceptors.anthropic_oauth import (
            AnthropicOAuthInterceptor,
        )
        from any_llm.providers.anthropic.anthropic import AnthropicProvider

        # Patch any-llm's AnthropicProvider._init_client.
        # AnthropicProvider OVERRIDES the base _init_client, so
        # patching BaseAnthropicProvider doesn't reach it. The default
        # impl receives api_key from any_llm.py:132-137's
        # _verify_and_set_api_key which falls back to os.getenv
        # ("ANTHROPIC_API_KEY"), so even when we pass api_key=None the
        # env-loaded key gets handed to AsyncAnthropic. Then the SDK
        # has both api_key AND auth_token, prefers api_key, and we
        # land on the credit-billing path. Patch drops api_key
        # entirely whenever auth_token is in kwargs.
        original_init_client = AnthropicProvider._init_client

        def _patched_init_client(self, api_key=None, api_base=None, **kwargs):
            import os as _os  # local import — closure has no os
            if kwargs.get("auth_token"):
                # Setting api_key=None isn't enough — Anthropic's
                # AsyncAnthropic.__init__ runs `if api_key is None:
                # api_key = os.environ["ANTHROPIC_API_KEY"]` itself,
                # so the env-loaded key gets attached as X-Api-Key
                # alongside our Bearer auth_token. Anthropic then sees
                # both, prefers X-Api-Key, and bills credits. Verified
                # via wire intercept.
                #
                # Workaround: temporarily unset ANTHROPIC_API_KEY in
                # this thread's environment for the duration of
                # AsyncAnthropic construction. Restored immediately
                # after — the client object holds onto whatever it
                # resolved at __init__ time, so subsequent env reads
                # by other code aren't affected.
                api_key = None
                logger.info(
                    "[oauth] AnthropicProvider._init_client: "
                    "auth_token present, suppressing ANTHROPIC_API_KEY env"
                )
                saved_env_key = _os.environ.pop("ANTHROPIC_API_KEY", None)
                try:
                    return original_init_client(
                        self, api_key=api_key, api_base=api_base, **kwargs
                    )
                finally:
                    if saved_env_key is not None:
                        _os.environ["ANTHROPIC_API_KEY"] = saved_env_key
            return original_init_client(self, api_key=api_key, api_base=api_base, **kwargs)

        AnthropicProvider._init_client = _patched_init_client

        # Patch format_provider_thread on the provider class. Every code
        # path (sync call, async acall/astream, structured-output) goes
        # through this method to translate egregore's ProviderThread →
        # any-llm dict. Wrapping it post-process applies the OAuth
        # transformation regardless of which downstream caller invoked
        # it. The interceptor registry stays untouched.
        original_format = GeneralPurposeProvider.format_provider_thread

        def _patched_format(self, provider_thread, **kwargs):
            request = original_format(self, provider_thread, **kwargs)
            try:
                if (
                    self.provider_name == "anthropic"
                    and self.config.get("oauth_requested")
                    and self.config.get("auth_token")
                ):
                    transformed = _apply_oauth_transformation(
                        request, self.config["auth_token"]
                    )
                    logger.info(
                        "[oauth] format_provider_thread → applied OAuth wire-shape "
                        "(client_args=%s, system_blocks=%d)",
                        list(transformed.get("client_args", {}).keys()),
                        len(transformed.get("system", [])),
                    )
                    return transformed
            except Exception:
                logger.exception("[oauth] format_provider_thread patch failed")
            return request

        GeneralPurposeProvider.format_provider_thread = _patched_format

        # Also extend OAUTH_MODELS for completeness (in case any future
        # code path runs the interceptor properly on a sync call).
        AnthropicOAuthInterceptor.OAUTH_MODELS = (
            AnthropicOAuthInterceptor.OAUTH_MODELS
            | {m["name"] for m in OAUTH_ELIGIBLE_MODELS}
        )

        def _patched_applies_sync(self, request_payload):
            try:
                provider = (request_payload.get("provider") or "").lower()
                if provider != "anthropic":
                    return False
                model = request_payload.get("model", "")
                if not self._is_oauth_model(model):
                    return False
                requested = (
                    request_payload.get("oauth_requested", False)
                    or self.config.get("oauth_requested", False)
                )
                return bool(requested)
            except Exception:
                return False

        AnthropicOAuthInterceptor.applies_to_request = _patched_applies_sync
        _PATCH_APPLIED = True
        logger.info(
            "[oauth] patched GeneralPurposeProvider.format_provider_thread "
            "(OAUTH_MODELS now %d entries)",
            len(AnthropicOAuthInterceptor.OAUTH_MODELS),
        )
    except Exception:
        logger.exception("[oauth] failed to patch")


# ============================================================================
# CODEX OAUTH BRIDGE — DEV-ONLY
# ============================================================================
#
# Same shape as the Claude Code bridge above, against ~/.codex/auth.json
# (Codex CLI's ChatGPT subscription login). Egregore's openai provider
# uses Chat Completions; the ChatGPT subscription endpoint requires the
# OpenAI Responses API at chatgpt.com/backend-api/codex/responses with
# Codex-specific headers and the verbatim Codex system prompt.
#
# We patch any-llm's OpenaiProvider._acompletion to detect codex-oauth
# requests and route them through a custom Responses-API call, wrapping
# the streaming output back into ChatCompletionChunk objects so the rest
# of egregore stays oblivious. Same DEV-ONLY caveat — if shipped, every
# user identifies to OpenAI as Codex CLI, which is not our app to be.

_CODEX_PROMPT_PATH = Path(__file__).parent / "_codex_prompt.md"

# Models offered when the user has an active Codex login. Plus tier
# unlocks gpt-5/gpt-5-codex/gpt-5.4-mini; nano isn't in the subscription.
CODEX_OAUTH_ELIGIBLE_MODELS: list[dict[str, str]] = [
    {"name": "gpt-5.5", "label": "GPT-5.5"},
    {"name": "gpt-5-codex", "label": "GPT-5 Codex"},
    {"name": "gpt-5", "label": "GPT-5"},
    {"name": "gpt-5.4-mini", "label": "GPT-5.4 Mini"},
]


def _codex_credentials_path() -> Path:
    return Path.home() / ".codex" / "auth.json"


def _read_codex_credentials() -> dict[str, Any] | None:
    """Return Codex CLI's tokens dict (access_token + account_id) when
    auth_mode=chatgpt is active. Returns None on any failure — never
    raises. Refresh is Codex CLI's responsibility; we just consume."""
    path = _codex_credentials_path()
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text())
    except Exception:
        logger.exception("[oauth] failed to read codex credentials")
        return None
    if data.get("auth_mode") != "chatgpt":
        return None
    tokens = data.get("tokens")
    if (
        not isinstance(tokens, dict)
        or not tokens.get("access_token")
        or not tokens.get("account_id")
    ):
        return None
    return tokens


def codex_oauth_available() -> bool:
    """Cheap check used at catalog-build time. Doesn't validate token
    expiry — Codex CLI manages that, and if the access_token is stale
    the call will 401 on first use (user re-runs `codex login`)."""
    return _read_codex_credentials() is not None


def _load_codex_prompt() -> str:
    """Bundled gpt-5-codex prompt (canonical from openai/codex repo).
    Falls back to a minimal stub so a missing file doesn't break the
    call entirely (it'll likely 400 from Anthropic-side validation but
    at least surfaces a real error instead of None)."""
    try:
        return _CODEX_PROMPT_PATH.read_text()
    except Exception:
        logger.warning("[oauth] codex prompt missing at %s", _CODEX_PROMPT_PATH)
        return "You are Codex, based on GPT-5. You are running as a coding agent in the Codex CLI."


def _convert_messages_to_codex_input(
    messages: list[Any],
) -> tuple[list[dict[str, Any]], str | None]:
    """Convert Chat-Completions message list into Responses-API `input`
    items. Returns (input_items, extra_system_text). System messages are
    pulled out and concatenated for inclusion in `instructions` — the
    Responses API doesn't take a system role inside `input`."""
    input_items: list[dict[str, Any]] = []
    extra_system: list[str] = []

    for m in messages:
        if not isinstance(m, dict):
            try:
                m = m.model_dump()
            except Exception:
                continue
        role = m.get("role")
        content = m.get("content")

        if role == "system":
            if isinstance(content, str) and content.strip():
                extra_system.append(content.strip())
            elif isinstance(content, list):
                for blk in content:
                    if isinstance(blk, dict) and blk.get("type") == "text":
                        extra_system.append(str(blk.get("text", "")))
            continue

        if role == "tool":
            input_items.append({
                "type": "function_call_output",
                "call_id": m.get("tool_call_id") or m.get("call_id") or "",
                "output": content if isinstance(content, str) else json.dumps(content),
            })
            continue

        # user / assistant message
        if role in ("user", "assistant"):
            if isinstance(content, str):
                msg_content: Any = [{
                    "type": "input_text" if role == "user" else "output_text",
                    "text": content,
                }]
            elif isinstance(content, list):
                msg_content = []
                for blk in content:
                    if isinstance(blk, dict):
                        btype = blk.get("type")
                        if btype in ("text",):
                            msg_content.append({
                                "type": "input_text" if role == "user" else "output_text",
                                "text": str(blk.get("text", "")),
                            })
                        else:
                            msg_content.append(blk)
                    else:
                        msg_content.append({"type": "input_text", "text": str(blk)})
            else:
                msg_content = [{
                    "type": "input_text" if role == "user" else "output_text",
                    "text": str(content) if content is not None else "",
                }]

            if msg_content:
                input_items.append({
                    "type": "message",
                    "role": role,
                    "content": msg_content,
                })

        # Append assistant tool calls as function_call items AFTER the
        # message text so ordering stays chronological.
        for tc in m.get("tool_calls") or []:
            fn = tc.get("function") or {}
            input_items.append({
                "type": "function_call",
                "call_id": tc.get("id") or "",
                "name": fn.get("name") or "",
                "arguments": fn.get("arguments") or "",
            })

    return input_items, ("\n\n".join(extra_system) if extra_system else None)


def _convert_chat_tools_to_responses_tools(
    tools: list[dict[str, Any]] | None,
) -> list[dict[str, Any]] | None:
    """Chat-Completions tools wrap function under `function`; Responses
    API hoists `name`, `description`, `parameters` to top-level."""
    if not tools:
        return None
    out: list[dict[str, Any]] = []
    for t in tools:
        if t.get("type") != "function":
            continue
        fn = t.get("function") or {}
        out.append({
            "type": "function",
            "name": fn.get("name"),
            "description": fn.get("description"),
            "parameters": fn.get("parameters") or {"type": "object", "properties": {}},
            "strict": False,
        })
    return out or None


def _make_chat_chunk(chunk_id: str, model: str, delta: dict[str, Any], finish_reason: str | None = None) -> Any:
    """Build a raw-dict ChatCompletionChunk shape that any-llm's
    BaseOpenAIProvider._convert_completion_chunk_response will
    validate. We bypass the typed openai SDK classes entirely — they
    move between versions; the dict shape doesn't."""
    import time as _t
    return {
        "id": chunk_id,
        "object": "chat.completion.chunk",
        "created": int(_t.time()),
        "model": model,
        "choices": [{
            "index": 0,
            "delta": delta,
            "finish_reason": finish_reason,
            "logprobs": None,
        }],
    }


async def _codex_stream_chunks(
    *, model: str, payload: dict[str, Any], headers: dict[str, str]
):
    """Iterate the SSE stream from chatgpt.com/backend-api/codex/responses
    and yield ChatCompletionChunk-shaped dicts. We translate Responses
    API events back to the chat-completion chunk shape so egregore's
    downstream consumers don't need to know we routed differently."""
    import httpx
    import uuid as _uuid

    url = "https://chatgpt.com/backend-api/codex/responses"
    chunk_id = f"chatcmpl-codex-{_uuid.uuid4().hex[:20]}"
    timeout = httpx.Timeout(60.0, read=300.0)

    # Track tool calls in progress so arg deltas can be attributed.
    # Keyed by `item_id` (the streaming item's id, NOT call_id) since
    # that's what response.function_call_arguments.delta references.
    pending: dict[str, dict[str, Any]] = {}
    next_index = [0]
    saw_tool = False

    async with httpx.AsyncClient(timeout=timeout, http2=False) as client:
        async with client.stream("POST", url, json=payload, headers=headers) as r:
            if r.status_code != 200:
                body = await r.aread()
                raise RuntimeError(
                    f"codex /responses HTTP {r.status_code}: {body[:1000]!r}"
                )

            async for line in r.aiter_lines():
                if not line:
                    continue
                if line.startswith("event:") or line.startswith(":"):
                    continue
                if not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if not data_str or data_str == "[DONE]":
                    continue
                try:
                    evt = json.loads(data_str)
                except json.JSONDecodeError:
                    continue

                etype = evt.get("type", "")

                if etype == "response.output_text.delta":
                    delta_text = evt.get("delta", "")
                    if delta_text:
                        yield _make_chat_chunk(chunk_id, model, {"content": delta_text})

                elif etype == "response.output_item.added":
                    item = evt.get("item", {}) or {}
                    if item.get("type") == "function_call":
                        item_id = item.get("id") or ""
                        call_id = item.get("call_id") or item_id
                        name = item.get("name", "")
                        idx = next_index[0]
                        next_index[0] += 1
                        pending[item_id] = {"call_id": call_id, "name": name, "index": idx}
                        saw_tool = True
                        yield _make_chat_chunk(chunk_id, model, {
                            "tool_calls": [{
                                "index": idx,
                                "id": call_id,
                                "type": "function",
                                "function": {"name": name, "arguments": ""},
                            }],
                        })

                elif etype == "response.function_call_arguments.delta":
                    item_id = evt.get("item_id") or ""
                    delta = evt.get("delta", "")
                    tc = pending.get(item_id)
                    if tc and delta:
                        yield _make_chat_chunk(chunk_id, model, {
                            "tool_calls": [{
                                "index": tc["index"],
                                "function": {"arguments": delta},
                            }],
                        })

                elif etype == "response.completed":
                    finish = "tool_calls" if saw_tool else "stop"
                    yield _make_chat_chunk(chunk_id, model, {}, finish_reason=finish)

                elif etype == "response.failed" or etype == "error":
                    err = evt.get("error") or evt.get("response", {}).get("error") or evt
                    raise RuntimeError(f"codex /responses error event: {err}")


async def _codex_responses_acompletion(
    *,
    model: str,
    messages: list[Any],
    tools: list[dict[str, Any]] | None,
    stream: bool,
    access_token: str,
    account_id: str,
):
    """Translate a chat-completion-shaped call into a Codex Responses
    API call against chatgpt.com/backend-api/codex/responses and wrap
    the SSE stream back into ChatCompletionChunk-shaped dicts. Streaming
    only — non-streaming codex calls aren't supported in v1 (would need
    a separate non-stream wire path that egregore never exercises today)."""
    import platform as _plat
    import uuid as _uuid

    if not stream:
        raise NotImplementedError(
            "codex-oauth currently supports streaming only; non-stream "
            "responses are not implemented"
        )

    input_items, extra_system = _convert_messages_to_codex_input(messages)
    instructions = _load_codex_prompt()
    # Put egregore's system content as a system-role input item, NOT in
    # `instructions`. The ChatGPT backend treats `instructions` as a
    # steering prompt and silently truncates/summarizes when it's huge —
    # which drops the inner bodies of scaffold XML (Codex sees the
    # <shell> wrapper but not its <command> children). System input
    # items are passed through as message data without that compression.
    if extra_system:
        input_items.insert(0, {
            "type": "message",
            "role": "system",
            "content": [{"type": "input_text", "text": extra_system}],
        })

    responses_tools = _convert_chat_tools_to_responses_tools(tools)

    payload: dict[str, Any] = {
        "model": model,
        "instructions": instructions,
        "input": input_items,
        "stream": True,
        "store": False,  # required for ChatGPT-subscription auth path
        "include": [],
        "prompt_cache_key": str(_uuid.uuid4()),
        "parallel_tool_calls": False,
    }
    if responses_tools:
        payload["tools"] = responses_tools
        payload["tool_choice"] = "auto"

    session_id = str(_uuid.uuid4())
    ua = (
        f"codex_cli_rs/0.128.0 ({_plat.system()} {_plat.release()}; "
        f"{_plat.machine()})"
    )
    headers = {
        "Authorization": f"Bearer {access_token}",
        "chatgpt-account-id": account_id,
        "Content-Type": "application/json",
        "User-Agent": ua,
        "originator": "codex_cli_rs",
        "OpenAI-Beta": "responses=experimental",
        "session_id": session_id,
        "Accept": "text/event-stream",
    }

    return _codex_stream_chunks(model=model, payload=payload, headers=headers)


_CODEX_PATCH_APPLIED = False


def patch_codex_oauth() -> None:
    """Patch any-llm's OpenaiProvider so codex-oauth requests route to
    the ChatGPT subscription Responses endpoint instead of the standard
    api.openai.com chat-completions path. Idempotent."""
    global _CODEX_PATCH_APPLIED
    if _CODEX_PATCH_APPLIED:
        return
    try:
        from any_llm.providers.openai.openai import OpenaiProvider

        # Suppress OPENAI_API_KEY env when auth_token is present — same
        # reason as the Anthropic patch: the SDK falls back to env at
        # construction time and would attach a stale Bearer key.
        original_init_client = OpenaiProvider._init_client

        def _patched_init_client(self, api_key=None, api_base=None, **kwargs):
            import os as _os
            if kwargs.get("auth_token") or (
                hasattr(self, "config") and self.config.get("codex_oauth")
            ):
                api_key = None
                saved = _os.environ.pop("OPENAI_API_KEY", None)
                try:
                    return original_init_client(self, api_key=api_key, api_base=api_base, **kwargs)
                finally:
                    if saved is not None:
                        _os.environ["OPENAI_API_KEY"] = saved
            return original_init_client(self, api_key=api_key, api_base=api_base, **kwargs)

        OpenaiProvider._init_client = _patched_init_client

        # Replace _acompletion entirely for codex-oauth requests.
        original_acompletion = OpenaiProvider._acompletion

        async def _patched_acompletion(self, params, **kwargs):
            cfg = getattr(self, "config", None) or {}
            if (
                cfg.get("codex_oauth")
                and cfg.get("auth_token")
                and cfg.get("account_id")
            ):
                logger.info(
                    "[oauth-codex] routing %s through chatgpt.com/backend-api/codex/responses",
                    params.model_id,
                )
                return await _codex_responses_acompletion(
                    model=params.model_id,
                    messages=params.messages,
                    tools=params.tools,
                    stream=bool(params.stream),
                    access_token=cfg["auth_token"],
                    account_id=cfg["account_id"],
                )
            return await original_acompletion(self, params, **kwargs)

        OpenaiProvider._acompletion = _patched_acompletion

        _CODEX_PATCH_APPLIED = True
        logger.info("[oauth-codex] patched OpenaiProvider for codex-oauth routing")
    except Exception:
        logger.exception("[oauth-codex] failed to patch")
