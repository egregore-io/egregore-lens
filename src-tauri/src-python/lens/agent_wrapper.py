"""Thin wrapper around an Egregore Agent that exposes async send + snapshot.

Kept dependency-light so it can be swapped or stubbed without touching the
server. The server only sees this wrapper — never the framework directly.
"""

from __future__ import annotations

import json
import asyncio
import logging
import math
import time
import uuid
import functools
import contextvars
from dataclasses import asdict, is_dataclass
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable
from urllib.parse import urlparse

from egregore import Agent

from .context_serializer import serialize_context

logger = logging.getLogger(__name__)

DEFAULT_INSTRUCTIONS = "You are a helpful assistant running inside a desktop app."

# `None` means "use Egregore's uncapped tool loop". Lens should not secretly
# turn an unset profile value into a finite cap; explicit profile/settings
# values are the only place a cap should come from.
LENS_DEFAULT_MAX_TOOL_HOPS: int | None = None

# Retry only failures that happen before the turn has produced visible model or
# tool output. Once a turn has emitted content, retrying the same user message
# risks duplicating work in PACT, so persistent errors surface to the UI.
LENS_SEND_MAX_ATTEMPTS = 3
LENS_SEND_RETRY_BASE_DELAY_SECONDS = 0.75


def _is_retryable_send_error(error: BaseException) -> bool:
    message = str(error).lower()
    if not message:
        return False

    non_retryable_needles = (
        "agent not initialized",
        "call init_agent first",
        "a turn is already in flight",
        "expected idle",
        "unknown send mode",
        "not supported",
        "invalid configuration",
        "authentication",
        "unauthorized",
        "forbidden",
        "missing a required argument",
        "parameter validation failed",
    )
    if any(needle in message for needle in non_retryable_needles):
        return False

    retryable_needles = (
        "timeout",
        "timed out",
        "temporarily unavailable",
        "try again",
        "connection",
        "connection reset",
        "connection aborted",
        "connection refused",
        "network",
        "econnreset",
        "rate limit",
        "429",
        "503",
        "502",
        "504",
        "service unavailable",
        "server error",
        "internal server error",
        "streaming error",
        "provider error",
        "provider unavailable",
    )
    return any(needle in message for needle in retryable_needles)


def _resolve_auxiliary_profiles(
    auxiliaries: dict[str, Any] | None,
) -> tuple[list[Any], dict[str, Any]]:
    """Resolve Egregore auxiliary profile refs into mounted runtimes.

    Lens stores only the kind-keyed profile map in chat/profile state, e.g.
    {"overseer": "overseer-default"}. Egregore owns the profile records and
    runtime construction.
    """
    refs = auxiliaries if isinstance(auxiliaries, dict) else {}
    if not refs:
        return [], {}

    from egregore import profiles

    mounted = profiles.resolve_auxiliaries(refs)
    settings: dict[str, Any] = {}
    overseer_ref = refs.get("overseer")
    if overseer_ref:
        overseer_profile = profiles.auxiliary_profile.get(overseer_ref)
        wake_policy = dict(getattr(overseer_profile, "wake_policy", {}) or {})
        mapping = {
            "first_wake": "overseer_first_wake",
            "cadence": "overseer_cadence",
            "token_threshold": "overseer_token_threshold",
            "max_tool_failures": "overseer_max_tool_failures",
            "consecutive_tool_failures": "overseer_consecutive_tool_failures",
        }
        for source_key, config_key in mapping.items():
            value = wake_policy.get(source_key)
            if value is not None:
                settings[config_key] = value
        context_mode = getattr(overseer_profile, "context_mode", None)
        if context_mode:
            settings["overseer_context_mode"] = context_mode
        overseer_mode = getattr(overseer_profile, "overseer_mode", None)
        if overseer_mode:
            settings["overseer_mode"] = overseer_mode
    return mounted, settings

_ACTIVE_OUTBOUND_COUNTER: contextvars.ContextVar[Callable[..., None] | None] = (
    contextvars.ContextVar("lens_active_outbound_ai_counter", default=None)
)
_HTTP_COUNTER_INSTALLED = False
_AI_PROVIDER_HOSTS = {
    "api.anthropic.com",
    "console.anthropic.com",
    "api.openai.com",
    "chatgpt.com",
    "cloudcode-pa.googleapis.com",
    "generativelanguage.googleapis.com",
}
_AI_PROVIDER_PATH_HINTS = (
    "/v1/messages",
    "/v1/chat/completions",
    "/v1/responses",
    "/backend-api/codex/responses",
    "/v1internal:streamgeneratecontent",
    "/streamgeneratecontent",
    "/generatemessage",
    "/generatecontent",
)


def _looks_like_ai_provider_request(url: Any) -> bool:
    try:
        parsed = urlparse(str(url))
    except Exception:
        return False
    host = (parsed.hostname or "").lower()
    if host not in _AI_PROVIDER_HOSTS:
        return False
    path = parsed.path.lower()
    if host == "console.anthropic.com":
        # OAuth refresh/usage calls also hit Anthropic-owned hosts. Those are
        # not model inference and should not be counted as usage-eating turns.
        return path.endswith("/v1/messages") or "/v1/messages" in path
    return any(hint in path for hint in _AI_PROVIDER_PATH_HINTS)


def _request_json_payload(request: Any) -> Any:
    try:
        content = getattr(request, "content", None)
    except Exception:
        content = None
    if not content:
        return None
    try:
        if isinstance(content, bytes):
            text = content.decode("utf-8", errors="replace")
        else:
            text = str(content)
        return json.loads(text)
    except Exception:
        return None


def _provider_visible_chars(value: Any) -> int:
    def _json_len(target: Any) -> int:
        try:
            return len(json.dumps(target, ensure_ascii=False, separators=(",", ":")))
        except Exception:
            return len(str(target))

    if value is None:
        return 0
    if isinstance(value, str):
        return len(value)
    if isinstance(value, (int, float, bool)):
        return len(str(value))
    if isinstance(value, list):
        return sum(_provider_visible_chars(item) for item in value)
    if isinstance(value, dict):
        # Count text-bearing fields as prompt surface. For tool schemas and
        # other non-text records, fall back to compact JSON length so the
        # egress estimate does not disappear just because the provider shape is
        # not chat-completions-like.
        if isinstance(value.get("text"), str):
            return len(value["text"])
        if isinstance(value.get("input_text"), str):
            return len(value["input_text"])

        total = 0
        for key in (
            "instructions",
            "system",
            "system_instruction",
            "content",
            "contents",
            "parts",
            "messages",
            "input",
            "output",
            "tools",
            "tool_calls",
            "tool_call",
            "tool_call_id",
            "tool_choice",
            "function_call",
            "function",
            "name",
            "arguments",
            "parameters",
            "input_schema",
            "json_schema",
        ):
            child = value.get(key)
            if child is not None:
                if key in {
                    "tools",
                    "tool_calls",
                    "tool_call",
                    "tool_call_id",
                    "tool_choice",
                    "function_call",
                    "function",
                    "name",
                    "arguments",
                    "parameters",
                    "input_schema",
                    "json_schema",
                }:
                    total += _json_len(child)
                else:
                    total += _provider_visible_chars(child)
        if total:
            return total
        return _json_len(value)
    return len(str(value))


def _provider_message_count(payload: Any) -> int:
    if not isinstance(payload, dict):
        return 0
    for key in ("messages", "contents", "input"):
        value = payload.get(key)
        if isinstance(value, list):
            return len(value)
    nested = payload.get("request")
    if isinstance(nested, dict):
        return _provider_message_count(nested)
    return 0


def _request_message_role(value: Any) -> str:
    if isinstance(value, dict):
        role = value.get("role") or value.get("author") or value.get("speaker")
        if isinstance(role, str) and role.strip():
            return role
    return "message"


def _request_message_payload(value: Any) -> Any:
    if not isinstance(value, dict):
        return value
    payload: dict[str, Any] = {}
    for key in (
        "content",
        "contents",
        "parts",
        "text",
        "input",
        "output",
        "tool_calls",
        "tool_call_id",
        "name",
        "function_call",
    ):
        if key in value and value.get(key) is not None:
            payload[key] = value[key]
    if payload:
        return payload
    return value


def _request_part_count(value: Any) -> int:
    if value is None:
        return 0
    if isinstance(value, str):
        return 1 if value.strip() else 0
    if isinstance(value, list):
        return max(1, len(value))
    if isinstance(value, dict):
        parts = value.get("parts") or value.get("content") or value.get("contents")
        if isinstance(parts, list):
            return max(1, len(parts))
    return 1


def _provider_message_metrics(payload: Any) -> list[dict[str, Any]]:
    if not isinstance(payload, dict):
        return []

    metrics: list[dict[str, Any]] = []

    def add_message(
        *,
        index: int,
        label: str,
        source: str,
        role: str,
        value: Any,
    ) -> None:
        chars = _provider_visible_chars(value)
        metrics.append(
            {
                "index": index,
                "label": label,
                "source": source,
                "role": role,
                "chars": chars,
                "tokens": max(1, math.ceil(chars / 4)) if chars else 0,
                "parts": _request_part_count(value),
            }
        )

    system = (
        payload.get("system")
        or payload.get("system_instruction")
        or payload.get("systemInstruction")
    )
    if system is not None:
        add_message(
            index=-1,
            label="system",
            source="system",
            role="system",
            value=system,
        )

    messages = payload.get("messages")
    if isinstance(messages, list):
        for index, message in enumerate(messages):
            add_message(
                index=index,
                label=f"#{index}",
                source="messages",
                role=_request_message_role(message),
                value=_request_message_payload(message),
            )
        return metrics

    contents = payload.get("contents")
    if isinstance(contents, list):
        for index, content in enumerate(contents):
            add_message(
                index=index,
                label=f"content {index}",
                source="contents",
                role=_request_message_role(content),
                value=_request_message_payload(content),
            )
        return metrics

    nested = payload.get("request")
    if isinstance(nested, dict):
        nested_metrics = _provider_message_metrics(nested)
        if nested_metrics:
            return metrics + nested_metrics

    inputs = payload.get("input")
    if isinstance(inputs, list):
        for index, item in enumerate(inputs):
            add_message(
                index=index,
                label=f"input {index}",
                source="messages",
                role=_request_message_role(item),
                value=_request_message_payload(item),
            )
    elif inputs is not None:
        add_message(
            index=0,
            label="input",
            source="messages",
            role="input",
            value=inputs,
        )

    return metrics


def _outbound_request_metrics(request: Any) -> dict[str, Any]:
    metrics: dict[str, Any] = {}
    try:
        content = getattr(request, "content", None)
    except Exception:
        content = None
    if content:
        if isinstance(content, bytes):
            metrics["request_body_bytes"] = len(content)
            try:
                metrics["request_body_chars"] = len(content.decode("utf-8", errors="replace"))
            except Exception:
                metrics["request_body_chars"] = len(content)
        else:
            body_text = str(content)
            metrics["request_body_chars"] = len(body_text)
            metrics["request_body_bytes"] = len(body_text.encode("utf-8", errors="replace"))

    payload = _request_json_payload(request)
    if payload is not None:
        visible_chars = _provider_visible_chars(payload)
        metrics["request_visible_chars"] = visible_chars
        metrics["request_tokens_estimate"] = max(1, math.ceil(visible_chars / 4)) if visible_chars else 0
        metrics["request_message_count"] = _provider_message_count(payload)
        message_metrics = _provider_message_metrics(payload)
        if message_metrics:
            metrics["request_message_metrics"] = message_metrics
        if isinstance(payload, dict):
            model = payload.get("model") or payload.get("model_name")
            if isinstance(model, str):
                metrics["model"] = model
            provider = payload.get("provider")
            if isinstance(provider, str):
                metrics["provider"] = provider
    return metrics


def _install_outbound_ai_http_counter() -> None:
    """Patch httpx send methods once so Lens can count real outbound calls.

    Provider-method counts can miss SDK retries or custom OAuth paths. httpx
    send is the boundary that actually leaves the process for the providers we
    route through today.
    """

    global _HTTP_COUNTER_INSTALLED
    if _HTTP_COUNTER_INSTALLED:
        return
    try:
        import httpx
    except Exception:
        logger.debug("[outbound-ai-requests] httpx unavailable; counter disabled", exc_info=True)
        return

    original_async_send = httpx.AsyncClient.send
    original_sync_send = httpx.Client.send

    @functools.wraps(original_async_send)
    async def counted_async_send(self, request, *args, **kwargs):
        counter = _ACTIVE_OUTBOUND_COUNTER.get()
        if counter is not None and _looks_like_ai_provider_request(getattr(request, "url", "")):
            try:
                counter(
                    str(getattr(request, "method", "GET")),
                    str(getattr(request, "url", "")),
                    _outbound_request_metrics(request),
                )
            except Exception:
                logger.debug("[outbound-ai-requests] async counter failed", exc_info=True)
        return await original_async_send(self, request, *args, **kwargs)

    @functools.wraps(original_sync_send)
    def counted_sync_send(self, request, *args, **kwargs):
        counter = _ACTIVE_OUTBOUND_COUNTER.get()
        if counter is not None and _looks_like_ai_provider_request(getattr(request, "url", "")):
            try:
                counter(
                    str(getattr(request, "method", "GET")),
                    str(getattr(request, "url", "")),
                    _outbound_request_metrics(request),
                )
            except Exception:
                logger.debug("[outbound-ai-requests] sync counter failed", exc_info=True)
        return original_sync_send(self, request, *args, **kwargs)

    httpx.AsyncClient.send = counted_async_send
    httpx.Client.send = counted_sync_send
    _HTTP_COUNTER_INSTALLED = True


def _snapshot_rank(path: Path) -> tuple[int, float]:
    parts = path.stem.split("_")
    cycle = -1
    if len(parts) > 1:
        try:
            cycle = int(parts[1])
        except ValueError:
            cycle = -1
    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0
    return (cycle, mtime)


def _latest_agent_snapshot(history: Any) -> Path | None:
    agent_id = getattr(history, "agent_id", None)
    snapshot_folder = getattr(history, "snapshot_folder", None)
    if not agent_id or not snapshot_folder:
        return None
    agent_dir = Path(snapshot_folder) / str(agent_id)
    if not agent_dir.exists():
        return None
    snapshots = [p for p in agent_dir.glob("snapshot_*.json") if p.is_file()]
    if not snapshots:
        return None
    return max(snapshots, key=_snapshot_rank)


def _checkpoint_path(history: Any) -> Path | None:
    agent_id = getattr(history, "agent_id", None)
    loader = getattr(history, "loader", None)
    if not agent_id or loader is None:
        return None
    checkpoint_fn = getattr(loader, "_checkpoint_path", None)
    if callable(checkpoint_fn):
        try:
            return Path(checkpoint_fn(agent_id))
        except Exception:
            logger.debug("[hydrate] checkpoint path lookup failed", exc_info=True)
    storage_path = getattr(loader, "storage_path", None)
    if storage_path:
        return Path(storage_path) / f"checkpoint_{agent_id}.json"
    return None


def _saved_history_snapshot_count(history_path: str | None) -> int | None:
    """Return the snapshot count recorded in a saved history file."""
    if not history_path:
        return None
    path = Path(history_path)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text())
    except Exception:
        logger.debug("[hydrate] could not inspect history snapshot count: %s", path, exc_info=True)
        return None
    snapshots = data.get("snapshots")
    if isinstance(snapshots, list):
        return len(snapshots)
    metadata = data.get("metadata")
    if isinstance(metadata, dict):
        total = metadata.get("total_snapshots")
        if isinstance(total, int):
            return total
    return None


def _normalize_pact_tree(pact_tree: Any) -> dict[str, Any] | None:
    """Return Egregore's native-normalized PACT DOM shape for Context Explorer.

    The normalized form is a node table plus blob refs, not a recursive tree.
    This is the first step toward storing one structural PACT per session and
    revisions as mutations instead of repeatedly persisting huge full-tree JSON
    snapshots.
    """
    if pact_tree is None:
        return None
    try:
        from egregore.core.context_management.pact.normalizer import (
            normalize_pact_tree,
        )
    except Exception:
        logger.debug("[pact-normalize] Egregore native normalizer unavailable", exc_info=True)
        return None
    try:
        normalized = normalize_pact_tree(pact_tree, blob_inline_limit=1024)
        return normalized if isinstance(normalized, dict) else None
    except Exception:
        logger.exception("[pact-normalize] failed")
        return None


def _path_mtime(path: Path | None) -> float:
    if path is None:
        return 0.0
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def _cached_chat_messages_path(session_dir: Path) -> Path:
    return session_dir.parent.parent / "cache" / "messages" / f"{session_dir.name}.json"


def _session_current_cycle_path(history: Any, session_id: str) -> Path | None:
    loader = getattr(history, "loader", None)
    if loader is None:
        return None
    current_cycle_path = getattr(loader, "current_cycle_path", None)
    if callable(current_cycle_path):
        try:
            return Path(current_cycle_path(session_id))
        except Exception:
            logger.debug("[hydrate] current-cycle path lookup failed", exc_info=True)
    storage_path = getattr(loader, "storage_path", None)
    if storage_path:
        return Path(storage_path) / f"current_cycle_{session_id}.json"
    return None


def _current_cycle_belongs_to_session(path: Path, session_id: str) -> bool:
    try:
        raw = json.loads(path.read_text())
    except Exception:
        logger.exception("[hydrate] failed to inspect current-cycle artifact: %s", path)
        return False
    if not isinstance(raw, dict):
        return False
    paths = raw.get("paths") if isinstance(raw.get("paths"), dict) else {}
    return session_id in {
        str(raw.get("history_id") or ""),
        str(raw.get("agent_id") or ""),
        str(paths.get("fast_lane_key") or ""),
    }


def _load_session_current_cycle(history: Any, session_dir: Path) -> bool:
    """Restore the session-keyed current-cycle artifact when available.

    The immutable history path in Lens metadata can lag behind the latest
    current-cycle write. Loading by explicit stale history path makes Egregore
    reject the current-cycle artifact as a mismatch, so Lens resumes the
    current-cycle file by the stable session id after checking it belongs to
    this session.
    """
    path = _session_current_cycle_path(history, session_dir.name)
    if path is None or not path.exists():
        return False
    if not _current_cycle_belongs_to_session(path, session_dir.name):
        logger.warning(
            "[hydrate] current-cycle artifact %s does not belong to session %s",
            path,
            session_dir.name,
        )
        return False
    load_current_cycle_path = getattr(history, "load_current_cycle_path", None)
    if not callable(load_current_cycle_path):
        return False
    try:
        ok = bool(load_current_cycle_path(path, None))
        logger.info("[hydrate] current-cycle fast path %s returned %s", path, ok)
        return ok
    except Exception:
        logger.exception("[hydrate] current-cycle fast path raised: %s", path)
        return False


def _snapshot_is_metadata_only(snapshot_path: Path | None) -> bool:
    if snapshot_path is None or not snapshot_path.exists():
        return False
    try:
        raw = json.loads(snapshot_path.read_text())
    except Exception:
        logger.exception("[hydrate] failed to inspect latest snapshot: %s", snapshot_path)
        return False
    if not isinstance(raw, dict):
        return False
    return (
        raw.get("snapshot_kind") == "compact_metadata"
        or raw.get("storage_schema") == "egregore.snapshot.compact.v1"
    )


def _snapshot_requires_cached_chat_replay(snapshot_path: Path | None) -> bool:
    """Return True for compact PACT-only snapshots.

    Those snapshots are excellent for scaffold/context state but do not carry
    enough conversational text to rebuild the chat by themselves. They are only
    safe as a fast path when Lens has a compact message cache to replay.
    """
    if snapshot_path is None or not snapshot_path.exists():
        return False
    try:
        raw = json.loads(snapshot_path.read_text())
    except Exception:
        logger.exception("[hydrate] failed to inspect latest snapshot: %s", snapshot_path)
        return False
    if not isinstance(raw, dict):
        return False
    return bool(raw.get("pact_tree")) and not bool(raw.get("full_context"))


def _replay_cached_chat_messages(wrapper: "LensAgent", session_dir: Path) -> int:
    """Restore user/assistant text from Lens's UI cache.

    The latest PACT snapshot is the right source for scaffold state, but
    replaying its whole tree through ContextSnapshot.replay_into can be very
    expensive for tool-heavy turns. Lens already writes a compact per-session
    chat cache containing exactly the user-facing thread; use that to rebuild
    the provider message history quickly.
    """

    cache_path = _cached_chat_messages_path(session_dir)
    if not cache_path.exists():
        return 0
    try:
        raw = json.loads(cache_path.read_text())
    except Exception:
        logger.exception("[hydrate] cached chat read failed: %s", cache_path)
        return 0
    if not isinstance(raw, list):
        return 0

    ctx_controller = getattr(wrapper._agent, "context", None)
    ctx = getattr(ctx_controller, "_context", ctx_controller)
    if ctx is None:
        return 0

    count = 0
    original_hooks = getattr(ctx, "_hooks", None)
    had_hooks_attr = hasattr(ctx, "_hooks")
    try:
        # add_user/add_assistant normally fire context-change hooks. On a
        # restored chat this is pure replay, not new user activity; running
        # the hook pipeline once per cached message made old sessions appear
        # frozen before the backend finished mounting.
        if had_hooks_attr:
            ctx._hooks = None
        for item in raw:
            if not isinstance(item, dict):
                continue
            role = item.get("role")
            text = item.get("content") or ""
            if not isinstance(text, str) or not text:
                continue
            try:
                if role == "user" and hasattr(ctx, "add_user"):
                    ctx.add_user(text)
                    count += 1
                elif role == "assistant" and hasattr(ctx, "add_assistant"):
                    ctx.add_assistant(text)
                    count += 1
            except Exception:
                logger.exception("[hydrate] cached chat replay failed for role=%r", role)
    finally:
        if had_hooks_attr:
            ctx._hooks = original_hooks

    if count:
        logger.info("[hydrate] replayed %d cached chat messages from %s", count, cache_path)
    return count


class LensAgent:
    """Wraps an Agent + emits structured events the server can fan out."""

    def __init__(
        self,
        provider: str,
        scaffolds: list | None = None,
        instructions: str = DEFAULT_INSTRUCTIONS,
        agent_id: str | None = None,
        auxiliaries: dict[str, Any] | None = None,
    ) -> None:
        if not provider:
            raise ValueError("provider is required (e.g. 'openai:gpt-4o', 'anthropic:claude-3-5-sonnet-20241022')")
        self._provider = provider
        self._scaffolds = scaffolds or []
        self._auxiliary_profile_refs = dict(auxiliaries or {})
        # Hold the raw user-supplied instructions so save_session can persist
        # them as-is. _compose_instructions augments them with the
        # scaffold-mental-model preamble at agent boot, but on restore we
        # re-compose from the raw string (scaffolds may differ).
        self._raw_instructions = instructions

        # DEV-ONLY (see lens/auth.py): "anthropic-oauth:..." pseudo-provider
        # routes through Claude Code's OAuth tokens. Strip the suffix so
        # egregore sees the real provider name; remember the flag so we can
        # pass oauth_requested=True on each call.
        self._oauth_requested = provider.startswith("anthropic-oauth:")
        # Parallel for Codex CLI's ChatGPT login. Routes through
        # chatgpt.com/backend-api/codex/responses (Responses API, not
        # Chat Completions) via the egregore-codex extension's patches.
        self._codex_oauth_requested = provider.startswith("codex-oauth:")
        # Parallel for Gemini CLI's Google login. Routes through
        # cloudcode-pa.googleapis.com/v1internal:streamGenerateContent
        # via the egregore-gemini-cli extension's patches.
        self._gemini_oauth_requested = provider.startswith("gemini-oauth:")
        if self._oauth_requested:
            real_provider = provider.replace("anthropic-oauth:", "anthropic:", 1)
        elif self._codex_oauth_requested:
            real_provider = provider.replace("codex-oauth:", "openai:", 1)
        elif self._gemini_oauth_requested:
            real_provider = provider.replace("gemini-oauth:", "gemini:", 1)
        else:
            real_provider = provider

        # Refresh egregore's OAuth tokens from Claude Code's file before
        # the agent boots. Claude Code may have refreshed since the last
        # bridge; this picks up the latest. No-op if not OAuth or the
        # creds file is missing.
        oauth_access_token: str | None = None
        codex_access_token: str | None = None
        codex_account_id: str | None = None
        if self._oauth_requested:
            try:
                from . import auth as _cc_auth
                _cc_auth.bridge_to_disk_directly()
                # Read the just-written token so we can hand it to the
                # Anthropic SDK as `auth_token` (NOT `api_key`). Without
                # this, the SDK is constructed in apiKey mode regardless
                # of which headers the interceptor swaps post-hoc, and
                # the Anthropic API treats the call as API-credit-billable
                # — returns 400 "Your credit balance is too low" even when
                # the user has an active Claude Max subscription. Claude
                # Code does the same thing (clientConfig.authToken vs
                # clientConfig.apiKey) — it's the canonical fix.
                claude_oauth = _cc_auth._read_claude_code_credentials()
                if claude_oauth:
                    oauth_access_token = claude_oauth.get("accessToken")
            except Exception:
                logger.exception("[oauth] token bridge at agent boot failed")
        elif self._codex_oauth_requested:
            try:
                from . import auth as _cc_auth
                tokens = _cc_auth._read_codex_credentials()
                if tokens:
                    codex_access_token = tokens.get("access_token")
                    codex_account_id = tokens.get("account_id")
            except Exception:
                logger.exception("[oauth-codex] token read at agent boot failed")

        gemini_access_token: str | None = None
        gemini_project_id: str | None = None
        if self._gemini_oauth_requested:
            try:
                import egregore_gemini_cli as _gem
                creds = _gem.read_gemini_credentials() or {}
                gemini_access_token = creds.get("access_token")
                gemini_project_id = _gem.resolve_project_id()
            except Exception:
                logger.exception("[oauth-gemini] token read at agent boot failed")

        full_instructions = self._compose_instructions(instructions, self._scaffolds)
        auxiliary_instances, auxiliary_settings = _resolve_auxiliary_profiles(
            self._auxiliary_profile_refs
        )
        agent_kwargs: dict[str, Any] = {
            "provider": real_provider,
            "scaffolds": self._scaffolds,
            "auxiliaries": auxiliary_instances,
            "instructions": full_instructions,
            "max_tool_hops": LENS_DEFAULT_MAX_TOOL_HOPS,
            **auxiliary_settings,
        }
        if self._oauth_requested and oauth_access_token:
            # provider_config flows into GeneralPurposeProvider's __init__
            # which forwards the kwargs to any-llm's BaseAnthropicProvider
            # which passes them straight to AsyncAnthropic(**kwargs). The
            # SDK accepts `auth_token` as a sibling of `api_key` —
            # passing it (and explicitly nulling api_key) flips the
            # client into Bearer/subscription mode end-to-end. The
            # interceptor still adds the `anthropic-beta:
            # oauth-2025-04-20` header on top, which the API requires.
            agent_kwargs["provider_config"] = {
                "oauth_requested": True,
                "auth_token": oauth_access_token,
                "api_key": None,
            }
            # Also set api_key=None at the AgentConfig level so egregore
            # doesn't fall back to the env-var ANTHROPIC_API_KEY (which
            # would also engage credit billing).
            agent_kwargs["api_key"] = None
            logger.info(
                "[oauth] LensAgent booting in OAuth mode (provider=%s, model=%s, token_len=%d)",
                real_provider, real_provider.split(":", 1)[-1], len(oauth_access_token),
            )
        elif self._codex_oauth_requested and codex_access_token and codex_account_id:
            # The codex_oauth flag flows to OpenaiProvider.config; the
            # patched _acompletion sees it and routes to chatgpt.com/
            # backend-api/codex/responses instead of the regular
            # api.openai.com chat-completions path. account_id goes
            # into the chatgpt-account-id header on every request.
            agent_kwargs["provider_config"] = {
                "codex_oauth": True,
                "auth_token": codex_access_token,
                "account_id": codex_account_id,
                "api_key": None,
            }
            agent_kwargs["api_key"] = None
            logger.info(
                "[oauth-codex] LensAgent booting in Codex OAuth mode (model=%s, token_len=%d)",
                real_provider.split(":", 1)[-1], len(codex_access_token),
            )
        elif self._gemini_oauth_requested and gemini_access_token:
            # gemini_oauth flag flows to GeneralPurposeProvider.config;
            # the patched acall/astream see it and route to
            # cloudcode-pa.googleapis.com/v1internal:streamGenerateContent.
            # project_id is required by the Code Assist envelope.
            agent_kwargs["provider_config"] = {
                "gemini_oauth": True,
                "auth_token": gemini_access_token,
                "project_id": gemini_project_id or "",
                "api_key": None,
            }
            agent_kwargs["api_key"] = None
            logger.info(
                "[oauth-gemini] LensAgent booting in Gemini OAuth mode "
                "(model=%s, token_len=%d, project=%s)",
                real_provider.split(":", 1)[-1],
                len(gemini_access_token),
                gemini_project_id or "<unresolved>",
            )
        elif self._oauth_requested:
            logger.warning(
                "[oauth] OAuth requested but no token available "
                "(~/.claude/.credentials.json missing or unreadable). "
                "Falling back to api_key path — call WILL hit credit billing."
            )
        elif self._codex_oauth_requested:
            logger.warning(
                "[oauth-codex] OAuth requested but no Codex token available "
                "(~/.codex/auth.json missing or auth_mode != chatgpt). "
                "Falling back to api_key path — call WILL hit credit billing."
            )
        elif self._gemini_oauth_requested:
            logger.warning(
                "[oauth-gemini] OAuth requested but no Gemini token available "
                "(~/.gemini/oauth_creds.json missing or unreadable). "
                "Falling back to api_key path."
            )
        else:
            logger.info("[oauth] LensAgent booting in regular api_key mode (provider=%s)", real_provider)
        if agent_id is not None:
            agent_kwargs["agent_id"] = agent_id
        self._agent = Agent(**agent_kwargs)
        self._provider_request_count = 0
        self._provider_request_counts_by_turn: dict[str, int] = {}
        self._outbound_ai_request_count = 0
        self._outbound_ai_request_counts_by_turn: dict[str, int] = {}
        self._outbound_ai_request_log: list[dict[str, Any]] = []
        self._active_provider_turn_id: str | None = None
        self._install_provider_request_counter()
        _install_outbound_ai_http_counter()

        # Per-call event sinks. send() sets these for the duration of a
        # turn so hooks can stream events to the UI; cleared in finally so
        # registered hooks become no-ops between turns.
        self._tool_event_cb: Callable[[dict], None] | None = None
        self._snapshot_cb: Callable[[dict], None] | None = None
        self._overseer_event_cb: Callable[[dict], None] | None = None
        self._overseer_step_choice_cb: Callable[[dict], Awaitable[str | None]] | None = None
        self._install_overseer_event_bridge()
        self._register_tool_hooks()

    def _install_overseer_event_bridge(self) -> None:
        """Emit Lens-visible events around Egregore's overseer wake path.

        Egregore owns the actual wake policy. Lens only wraps the public
        wake_overseer method so the UI can confirm that the auxiliary woke,
        skipped, completed, or failed during a running turn.
        """

        original = getattr(self._agent, "wake_overseer", None)
        if not callable(original):
            logger.debug("[overseer-ui] agent has no wake_overseer method")
            return
        if getattr(self._agent, "_lens_overseer_event_bridge_installed", False):
            return

        async def lens_wake_overseer(kind: str, reason: str, *args, **kwargs):
            started = time.perf_counter()
            cb = self._overseer_event_cb
            choice_cb = self._overseer_step_choice_cb
            trigger_id = f"aux-step:{uuid.uuid4().hex}"
            base_payload = {
                "trigger_id": trigger_id,
                "phase": "start",
                "kind": kind,
                "reason": reason,
                "branch_id": kwargs.get("branch_id"),
                "run_id": kwargs.get("run_id"),
                "event_ids": list(kwargs.get("event_ids") or []),
                "hop": kwargs.get("hop"),
                "tool_count": kwargs.get("tool_count"),
                "timestamp_ms": int(time.time() * 1000),
            }
            if cb is not None:
                try:
                    cb(dict(base_payload))
                except Exception:
                    logger.exception("[overseer-ui] start event emit failed")
            logger.info(
                "[overseer-ui] wake start kind=%s reason=%s branch=%s",
                kind,
                reason,
                kwargs.get("branch_id"),
            )
            if choice_cb is not None:
                try:
                    choice = (await choice_cb(dict(base_payload))) or "sandbox"
                except asyncio.TimeoutError:
                    choice = "sandbox"
                    logger.warning("[overseer-ui] step choice timed out; using sandbox")
                except Exception:
                    choice = "sandbox"
                    logger.exception("[overseer-ui] step choice failed; using sandbox")
                if choice == "simulation":
                    duration_ms = int((time.perf_counter() - started) * 1000)
                    if cb is not None:
                        try:
                            cb(
                                {
                                    **base_payload,
                                    "phase": "skip",
                                    "reason": "simulation selected",
                                    "duration_ms": duration_ms,
                                    "result": {"simulated": True},
                                    "timestamp_ms": int(time.time() * 1000),
                                }
                            )
                        except Exception:
                            logger.exception("[overseer-ui] simulation skip event emit failed")
                    logger.info("[overseer-ui] wake simulated kind=%s", kind)
                    return None
            try:
                result = await original(kind, reason, *args, **kwargs)
            except Exception as exc:
                duration_ms = int((time.perf_counter() - started) * 1000)
                if cb is not None:
                    try:
                        cb(
                            {
                                **base_payload,
                                "phase": "error",
                                "error": str(exc),
                                "duration_ms": duration_ms,
                                "timestamp_ms": int(time.time() * 1000),
                            }
                        )
                    except Exception:
                        logger.exception("[overseer-ui] error event emit failed")
                logger.exception("[overseer-ui] wake error kind=%s", kind)
                raise

            duration_ms = int((time.perf_counter() - started) * 1000)
            summary = _summarize_overseer_result(result)
            phase = "skip" if result is None else "end"
            if cb is not None:
                try:
                    cb(
                        {
                            **base_payload,
                            "phase": phase,
                            "duration_ms": duration_ms,
                            "result": summary,
                            "timestamp_ms": int(time.time() * 1000),
                        }
                    )
                except Exception:
                    logger.exception("[overseer-ui] completion event emit failed")
            logger.info(
                "[overseer-ui] wake %s kind=%s duration_ms=%d summary=%s",
                phase,
                kind,
                duration_ms,
                summary,
            )
            return result

        setattr(self._agent, "wake_overseer", lens_wake_overseer)
        try:
            setattr(self._agent, "_lens_overseer_event_bridge_installed", True)
        except Exception:
            pass

    def _install_provider_request_counter(self) -> None:
        """Count each actual provider method invocation as it starts.

        Egregore's own provider_calls_count increments after a response. Lens
        needs a raw-request counter that moves at send time so a stuck or
        duplicate provider call is visible while the turn is still running.
        """
        provider = getattr(self._agent, "_provider", None)
        if provider is None or getattr(provider, "_lens_request_counter_installed", False):
            return

        for name in ("call", "acall", "stream", "astream"):
            method = getattr(provider, name, None)
            if not callable(method):
                continue

            if name == "acall":
                @functools.wraps(method)
                async def async_counted(*args, __method=method, __name=name, **kwargs):
                    self._record_provider_request_start(__name)
                    return await __method(*args, **kwargs)

                setattr(provider, name, async_counted)
            elif name == "astream":
                @functools.wraps(method)
                async def async_stream_counted(*args, __method=method, __name=name, **kwargs):
                    self._record_provider_request_start(__name)
                    async for chunk in __method(*args, **kwargs):
                        yield chunk

                setattr(provider, name, async_stream_counted)
            else:
                @functools.wraps(method)
                def counted(*args, __method=method, __name=name, **kwargs):
                    self._record_provider_request_start(__name)
                    return __method(*args, **kwargs)

                setattr(provider, name, counted)

        try:
            setattr(provider, "_lens_request_counter_installed", True)
        except Exception:
            pass

    def _record_provider_request_start(self, method_name: str) -> None:
        self._provider_request_count += 1
        turn_id = self._active_provider_turn_id
        if turn_id:
            self._provider_request_counts_by_turn[turn_id] = (
                self._provider_request_counts_by_turn.get(turn_id, 0) + 1
            )
        logger.info(
            "[provider-requests] start count=%d turn=%s turn_count=%d method=%s",
            self._provider_request_count,
            (turn_id or "-")[:8],
            self._provider_request_counts_by_turn.get(turn_id, 0) if turn_id else 0,
            method_name,
        )

    def _record_outbound_ai_request_start(
        self,
        method: str,
        url: str,
        metrics: dict[str, Any] | None = None,
    ) -> None:
        self._outbound_ai_request_count += 1
        turn_id = self._active_provider_turn_id
        if turn_id:
            self._outbound_ai_request_counts_by_turn[turn_id] = (
                self._outbound_ai_request_counts_by_turn.get(turn_id, 0) + 1
            )
        try:
            parsed = urlparse(url)
            host = parsed.hostname or ""
            path = parsed.path
        except Exception:
            host = ""
            path = url
        record = {
            "at": int(time.time() * 1000),
            "turn_id": turn_id,
            "method": method,
            "host": host,
            "path": path,
            "count": self._outbound_ai_request_count,
            "turn_count": self._outbound_ai_request_counts_by_turn.get(turn_id, 0)
            if turn_id
            else 0,
        }
        if metrics:
            record.update(metrics)
        self._outbound_ai_request_log.append(record)
        if len(self._outbound_ai_request_log) > 200:
            self._outbound_ai_request_log = self._outbound_ai_request_log[-200:]
        logger.warning(
            "[outbound-ai-requests] start count=%d turn=%s turn_count=%d %s %s%s",
            self._outbound_ai_request_count,
            (turn_id or "-")[:8],
            record["turn_count"],
            method,
            host,
            path,
        )

    @property
    def provider_request_count(self) -> int:
        return self._provider_request_count

    def provider_request_count_for_turn(self, turn_id: str | None) -> int:
        if not turn_id:
            return 0
        return self._provider_request_counts_by_turn.get(turn_id, 0)

    @property
    def outbound_ai_request_count(self) -> int:
        return self._outbound_ai_request_count

    def outbound_ai_request_count_for_turn(self, turn_id: str | None) -> int:
        if not turn_id:
            return 0
        return self._outbound_ai_request_counts_by_turn.get(turn_id, 0)

    def provider_request_counters(self) -> dict[str, Any]:
        return {
            "provider_request_count": self._provider_request_count,
            "provider_request_counts_by_turn": dict(self._provider_request_counts_by_turn),
            "outbound_ai_request_count": self._outbound_ai_request_count,
            "outbound_ai_request_counts_by_turn": dict(self._outbound_ai_request_counts_by_turn),
            "outbound_ai_request_log": list(self._outbound_ai_request_log),
        }

    def restore_provider_request_counters(self, meta: dict[str, Any]) -> None:
        try:
            self._provider_request_count = int(meta.get("provider_request_count") or 0)
        except Exception:
            self._provider_request_count = 0
        raw_turn_counts = meta.get("provider_request_counts_by_turn") or {}
        if isinstance(raw_turn_counts, dict):
            self._provider_request_counts_by_turn = {
                str(k): int(v or 0)
                for k, v in raw_turn_counts.items()
                if k
            }
        try:
            self._outbound_ai_request_count = int(meta.get("outbound_ai_request_count") or 0)
        except Exception:
            self._outbound_ai_request_count = 0
        raw_outbound_turn_counts = meta.get("outbound_ai_request_counts_by_turn") or {}
        if isinstance(raw_outbound_turn_counts, dict):
            self._outbound_ai_request_counts_by_turn = {
                str(k): int(v or 0)
                for k, v in raw_outbound_turn_counts.items()
                if k
            }
        raw_log = meta.get("outbound_ai_request_log") or []
        if isinstance(raw_log, list):
            self._outbound_ai_request_log = [
                item for item in raw_log[-200:] if isinstance(item, dict)
            ]

    def _register_tool_hooks(self) -> None:
        """Forward egregore's tool lifecycle to the per-call event sink so
        the UI can render an inline 'running tool …' chip during a turn."""
        @self._agent.hooks.tool.pre_call
        def _on_tool_pre(ctx):
            cb = self._tool_event_cb
            if cb is None:
                return
            try:
                cb({
                    "phase": "start",
                    "name": getattr(ctx, "tool_name", "?"),
                    "params": _safe_jsonable(getattr(ctx, "tool_params", {}) or {}),
                })
            except Exception:
                logger.exception("tool pre_call event emit failed")

        @self._agent.hooks.tool.post_call
        def _on_tool_post(ctx):
            cb = self._tool_event_cb
            if cb is not None:
                try:
                    raw_result = getattr(ctx, "tool_result", None)
                    cb({
                        "phase": "end",
                        "name": getattr(ctx, "tool_name", "?"),
                        "params": _safe_jsonable(getattr(ctx, "tool_params", {}) or {}),
                        # Show the LLM's view of the result, not the raw
                        # Pydantic model dump. For XMLComponent results
                        # (ScaffoldResult, ToolResult), this is the
                        # rendered XML — the same string the model sees in
                        # the next prompt. Falls back to the JSON dump for
                        # results that don't render to a string.
                        "result": _render_result_for_ui(raw_result),
                        "duration_ms": _to_ms(getattr(ctx, "execution_time", None)),
                        "ok": not getattr(ctx, "validation_rejected", False),
                    })
                except Exception:
                    logger.exception("tool post_call event emit failed")
            # Push a fresh snapshot so scaffold panels update mid-turn
            # rather than waiting for send() to return at end of turn.
            snap_cb = self._snapshot_cb
            if snap_cb is not None:
                try:
                    snap_cb(self.snapshot())
                except Exception:
                    logger.exception("post-tool snapshot push failed")

        @self._agent.hooks.tool.on_error
        def _on_tool_error(ctx):
            cb = self._tool_event_cb
            if cb is None:
                return
            try:
                cb({
                    "phase": "error",
                    "name": getattr(ctx, "tool_name", "?"),
                    "error": str(getattr(ctx, "error", None) or "tool error"),
                })
            except Exception:
                logger.exception("tool on_error event emit failed")

    @staticmethod
    def _compose_instructions(base: str, scaffolds: list) -> str:
        """Augment the base system instruction with a description of each
        mounted scaffold and the operations the agent can call. Without this
        the LLM sees raw scaffold XML in the system block but has no
        explanation of *what those things are* or *how to use them*.
        """
        if not scaffolds:
            return base

        from egregore.core.context_scaffolds.decorators import get_scaffold_operations

        sections = [base.rstrip(), "", "## How scaffolds work in this runtime"]
        sections.append(
            "Scaffolds are stateful workspace components rendered as XML "
            "blocks in the system message above (e.g. `<shell …>`, "
            "`<file_manager …>`, `<internal_notes …>`). Three things to "
            "internalize about them — they are unlike scaffolding in other "
            "agent frameworks:"
        )
        sections.append("")
        sections.append(
            "1. **The XML you see is live.** It is re-rendered with current "
            "state at the start of every turn. There is no caching, no "
            "staleness, no need to refresh. After any tool call mutates a "
            "scaffold, the next turn shows the updated state automatically."
        )
        sections.append(
            "2. **You and the user share these scaffolds.** Mutations by you "
            "are visible to the user immediately; mutations by the user are "
            "visible to you on the next turn. This is a co-occupied workspace, "
            "not a private context."
        )
        sections.append(
            "3. **Viewport-control operations don't fetch new data.** "
            "Operations like `shell_show_recent`, `shell_scroll_up`, "
            "`shell_scroll_down`, `shell_clear_history` only change *which "
            "slice* of the scaffold's history is rendered next turn. They "
            "do not refresh state — state is already current. Reach for "
            "them only when you genuinely want a different historical "
            "window included in your context, not when you suspect data "
            "is stale (it isn't)."
        )
        sections.append("")
        sections.append("## Available scaffolds")
        sections.append("")

        for s in scaffolds:
            type_name = getattr(s, "type", type(s).__name__)
            cls_doc = (s.__class__.__doc__ or "").strip()
            short_doc = cls_doc.split("\n\n", 1)[0].replace("\n    ", " ").strip()
            sections.append(f"### `{type_name}`")
            if short_doc:
                sections.append(short_doc)

            try:
                ops = get_scaffold_operations(s)
            except Exception:
                ops = {}

            if ops:
                sections.append("")
                sections.append("Operations:")
                for op_name, meta in ops.items():
                    desc = (meta.description or "").strip().split("\n", 1)[0]
                    params = ", ".join(meta.parameters.keys()) if meta.parameters else ""
                    tool_name = f"{type_name}_{op_name}"
                    sig = f"`{tool_name}({params})`"
                    sections.append(f"- {sig} — {desc}" if desc else f"- {sig}")
            sections.append("")

        return "\n".join(sections).rstrip() + "\n"

    @property
    def agent_id(self) -> str:
        return self._agent.agent_id

    @property
    def provider(self) -> str:
        return self._provider

    @property
    def scaffold_types(self) -> list[str]:
        return [getattr(s, "type", type(s).__name__) for s in self._scaffolds]

    def get_scaffold(self, scaffold_type: str):
        """Look up a mounted scaffold by its `type` (e.g. 'shell')."""
        for s in self._scaffolds:
            if getattr(s, "type", None) == scaffold_type:
                return s
        return None

    async def invoke_scaffold(self, scaffold_type: str, operation: str, params: dict) -> dict:
        """Call a scaffold's @operation method directly, bypassing the agent.

        This is the user → scaffold → LLM direction: the user mutates scaffold
        state from the UI, the LLM sees it on the next turn (because the
        scaffold renders into the prompt).
        """
        scaffold = self.get_scaffold(scaffold_type)
        if scaffold is None:
            raise ValueError(f"Scaffold {scaffold_type!r} is not mounted")
        if scaffold_type == "internal_notes" and operation == "update_note":
            note_id = str(params.get("id") or "").strip()
            content = str(params.get("content") or "").strip()
            if not note_id:
                raise ValueError("internal_notes.update_note requires id")
            if not content:
                raise ValueError("internal_notes.update_note requires content")

            notes = list(getattr(scaffold.state, "notes", []) or [])
            for note in notes:
                if getattr(note, "id", None) == note_id:
                    note.content = content
                    note.operation_type = "edit"
                    scaffold.state.notes = notes
                    return {
                        "ok": True,
                        "result": {
                            "success": True,
                            "message": f"Updated note {note_id}",
                        },
                    }
            return {
                "ok": True,
                "result": {
                    "success": False,
                    "message": f"No note with id {note_id!r}",
                },
            }
        method = getattr(scaffold, operation, None)
        if method is None or not callable(method):
            raise ValueError(f"{scaffold_type!r} has no operation {operation!r}")

        import inspect as _inspect
        result = method(**params)
        if _inspect.iscoroutine(result):
            result = await result

        # StateOperatorResult is a Pydantic model — serialize cleanly
        if hasattr(result, "model_dump"):
            return {"ok": True, "result": result.model_dump(mode="json")}
        return {"ok": True, "result": str(result) if result is not None else None}

    def rewind_snapshots(self) -> list[dict[str, Any]]:
        """Return user-addressable history snapshots for Lens rewind UI."""
        history = self._agent.history
        try:
            flush = getattr(history, "flush", None)
            if callable(flush):
                flush(timeout=5.0)
        except Exception:
            logger.debug("[rewind] pending snapshot flush skipped", exc_info=True)
        out: list[dict[str, Any]] = []
        for index, snapshot in enumerate(getattr(history, "snapshots", []) or []):
            out.append({
                "index": index,
                "id": getattr(snapshot, "id", ""),
                "message_cycle": getattr(snapshot, "message_cycle", 0),
                "trigger": getattr(snapshot, "trigger", ""),
                "turn_id": getattr(snapshot, "turn_id", ""),
                "timestamp": getattr(snapshot, "timestamp", None).isoformat()
                if getattr(snapshot, "timestamp", None) is not None
                else None,
                "provider_name": getattr(snapshot, "provider_name", None),
            })
        return out

    def message_turn_first_seen_index(self) -> dict[str, dict[str, Any]]:
        """Index when each message_turn first appears across history cycles.

        PACT depth is present-oriented (`d0` is now), but forks and chat
        hydration need birth-oriented lookup. The cheap invariant is: iterate
        persisted cycle snapshots in order, inspect message turns only, and
        record the first cycle/snapshot/position where a turn id appears.
        Later snapshots can repeat the same turn; the first-seen entry stays
        stable and becomes the reconstruction/fork anchor.
        """
        history = self._agent.history
        try:
            flush = getattr(history, "flush", None)
            if callable(flush):
                flush(timeout=5.0)
        except Exception:
            logger.debug("[first-seen] pending snapshot flush skipped", exc_info=True)

        index: dict[str, dict[str, Any]] = {}
        for snapshot_index, snapshot in enumerate(getattr(history, "snapshots", []) or []):
            cycle = getattr(snapshot, "message_cycle", snapshot_index)
            snapshot_id = getattr(snapshot, "id", None)
            timestamp = getattr(snapshot, "timestamp", None)
            timestamp_iso = timestamp.isoformat() if hasattr(timestamp, "isoformat") else None
            for position, turn in enumerate(self._message_turns_from_snapshot(snapshot)):
                turn_id = str(turn.get("id") or "")
                if not turn_id or turn_id in index:
                    continue
                index[turn_id] = {
                    "message_turn_id": turn_id,
                    "role": turn.get("role") if turn.get("role") in {"user", "assistant"} else None,
                    "depth": turn.get("depth"),
                    "cycle": cycle,
                    "first_seen_cycle": cycle,
                    "first_seen_snapshot": snapshot_id,
                    "first_seen_snapshot_index": snapshot_index,
                    "first_seen_position": position,
                    "timestamp": timestamp_iso,
                    "parent_id": turn.get("parent_id"),
                }
        return index

    def ensure_rewind_history(self, session_dir: Path) -> bool:
        """Ensure the agent has the full persisted snapshot stack loaded.

        Normal UI hydration can use a latest-snapshot/checkpoint fast path,
        which is great for rendering chat but not enough for branch/edit:
        rewinding needs all historical snapshot boundaries addressable.
        """
        meta_path = session_dir / "meta.json"
        if not meta_path.exists():
            return False
        try:
            meta = json.loads(meta_path.read_text())
        except Exception:
            logger.exception("[rewind] failed to read session meta: %s", meta_path)
            return False

        history_path = meta.get("history_path")
        saved_count = _saved_history_snapshot_count(history_path)
        history = self._agent.history
        current_count = len(getattr(history, "snapshots", []) or [])
        if saved_count is not None and current_count >= saved_count:
            return True
        if not history_path or not Path(history_path).exists():
            logger.warning(
                "[rewind] cannot load full history for %s; history_path missing: %r",
                session_dir.name,
                history_path,
            )
            return current_count > 0

        logger.info(
            "[rewind] loading full history for %s (current=%s saved=%s path=%s)",
            session_dir.name,
            current_count,
            saved_count,
            history_path,
        )
        load_full = getattr(history, "load_full_history", None)
        if callable(load_full):
            ok = load_full(history_path)
        else:
            ok = history.load_history(history_path)
        logger.info(
            "[rewind] full history load for %s returned %s (snapshots=%s)",
            session_dir.name,
            ok,
            len(getattr(history, "snapshots", []) or []),
        )
        return bool(ok)

    def resolve_rewind_target_for_message(
        self,
        message_id: str,
        *,
        mode: str = "before",
    ) -> dict[str, Any]:
        """Resolve a message turn id to the best rewind snapshot target.

        Message turn ids are structural PACT ids, so the same id appears
        in every later snapshot until it falls out of context. The useful
        boundary is the first snapshot where the id appears: that is the
        earliest point where the message entered the saved context. `before`
        returns the immediately preceding snapshot so editing can replace
        the message; `at` returns that first containing snapshot.
        """
        history = self._agent.history
        snapshots = list(getattr(history, "snapshots", []) or [])
        normalized_mode = "at" if mode == "at" else "before"
        target_id = str(message_id or "").strip()
        if not target_id:
            return {
                "target": None,
                "mode": normalized_mode,
                "message_id": target_id,
                "reason": "missing_message_id",
            }

        resolve_node = getattr(history, "resolve_rewind_target_for_node", None)
        if callable(resolve_node):
            resolved = resolve_node(target_id, mode=normalized_mode, node_type="message_turn")
            if resolved.get("target") is not None or resolved.get("reason") != "node_id_not_found":
                birth = resolved.get("birth") or {}
                first_index = resolved.get("first_snapshot_index")
                first_ids: list[str] = []
                if isinstance(first_index, int) and 0 <= first_index < len(snapshots):
                    first_ids = self._message_turn_ids_from_snapshot(snapshots[first_index])
                return {
                    "target": resolved.get("target"),
                    "target_index": resolved.get("target_index"),
                    "mode": normalized_mode,
                    "message_id": target_id,
                    "first_snapshot_id": resolved.get("first_snapshot_id"),
                    "first_snapshot_index": first_index,
                    "first_snapshot_message_cycle": resolved.get("first_snapshot_message_cycle"),
                    "message_is_latest_in_first_snapshot": bool(first_ids and first_ids[-1] == target_id),
                    "message_turn_ids": first_ids,
                    "snapshot_count": resolved.get("snapshot_count") or len(snapshots),
                    "reason": resolved.get("reason"),
                    "node_birth": birth,
                }

        first_seen = self.message_turn_first_seen_index().get(target_id)
        first_index = (
            int(first_seen["first_seen_snapshot_index"])
            if first_seen and isinstance(first_seen.get("first_seen_snapshot_index"), int)
            else None
        )
        first_ids = (
            self._message_turn_ids_from_snapshot(snapshots[first_index])
            if first_index is not None and 0 <= first_index < len(snapshots)
            else []
        )

        if first_index is None:
            return {
                "target": None,
                "mode": normalized_mode,
                "reason": "message_id_not_found",
                "message_id": target_id,
                "snapshot_count": len(snapshots),
            }

        containing_snapshot = snapshots[first_index]
        if normalized_mode == "before":
            target_index = first_index - 1
        else:
            target_index = first_index

        target_snapshot = snapshots[target_index] if target_index >= 0 else None
        return {
            "target": getattr(target_snapshot, "id", None) if target_snapshot is not None else None,
            "target_index": target_index if target_snapshot is not None else None,
            "mode": normalized_mode,
            "message_id": target_id,
            "first_snapshot_id": getattr(containing_snapshot, "id", None),
            "first_snapshot_index": first_index,
            "first_snapshot_message_cycle": getattr(containing_snapshot, "message_cycle", None),
            "message_is_latest_in_first_snapshot": bool(first_ids and first_ids[-1] == target_id),
            "message_turn_ids": first_ids,
            "snapshot_count": len(snapshots),
            "node_birth": first_seen,
        }

    @staticmethod
    def _message_turns_from_snapshot(snapshot: Any) -> list[dict[str, Any]]:
        tree = getattr(snapshot, "pact_tree", None)
        if not isinstance(tree, dict):
            return []

        ah_node = LensAgent._find_active_message_turn(tree)
        historical = LensAgent._historical_message_turns(tree)
        ordered = sorted(historical, key=LensAgent._message_turn_order_key)
        if isinstance(ah_node, dict):
            ordered.append(ah_node)
        return [node for node in ordered if isinstance(node, dict)]

    @staticmethod
    def _message_turn_depth(node: Any) -> int:
        if isinstance(node, dict):
            raw = node.get("pact_depth") or node.get("depth") or 0
        else:
            raw = getattr(node, "pact_depth", None)
            if raw is None:
                raw = getattr(node, "depth", 0)
        try:
            return int(raw or 0)
        except Exception:
            return 0

    @staticmethod
    def _message_turn_created_ns(node: Any) -> int:
        if isinstance(node, dict):
            raw = node.get("created_at_ns") or 0
        else:
            raw = getattr(node, "created_at_ns", 0)
        try:
            return int(raw or 0)
        except Exception:
            return 0

    @staticmethod
    def _message_turn_order_key(node: Any) -> tuple[int, int, int]:
        """Chronological display order for PACT depth-addressed turns.

        PACT depth is present-oriented: `d0` is the current turn and positive
        depths grow older (`dN ... d2 d1 d0`). Chat hydration must therefore
        render positive depths descending, with `d0` last.
        """

        depth = LensAgent._message_turn_depth(node)
        created = LensAgent._message_turn_created_ns(node)
        if depth > 0:
            return (0, -depth, created)
        if depth == 0:
            return (1, 0, created)
        return (2, depth, created)

    @staticmethod
    def _find_active_message_turn(node: dict[str, Any]) -> dict[str, Any] | None:
        if node.get("nodeType") == "^ah":
            return node
        for child in node.get("children", []) or []:
            if not isinstance(child, dict):
                continue
            found = LensAgent._find_active_message_turn(child)
            if found is not None:
                return found
        return None

    @staticmethod
    def _historical_message_turns(node: dict[str, Any]) -> list[dict[str, Any]]:
        turns: list[dict[str, Any]] = []
        for child in node.get("children", []) or []:
            if not isinstance(child, dict):
                continue
            node_type = child.get("nodeType")
            if node_type == "^ah":
                continue
            if node_type == "message_turn":
                turns.append(child)
                continue
            turns.extend(LensAgent._historical_message_turns(child))
        return turns

    @staticmethod
    def _message_turn_ids_from_snapshot(snapshot: Any) -> list[str]:
        return [
            str(node.get("id"))
            for node in LensAgent._message_turns_from_snapshot(snapshot)
            if node.get("id")
        ]

    def rewind_to(
        self,
        target: int | str,
        *,
        context_only: bool | str = True,
        freeze_components: str | list[str] | None = None,
        materialize_components: str | list[str] | None = None,
        reason: str | None = None,
        actor: str = "user",
        fork_session_id: str | None = None,
    ) -> dict[str, Any]:
        """Fork this agent to a previous snapshot and adopt the fork identity.

        Egregore's core rewind mutates the live Agent into a forked session.
        Lens also needs the fork to become a distinct Lens session, so after
        core returns the fork id we move the Agent/ContextHistory identity to
        that id. The parent Lens session stays restorable from its previous
        saved meta/history.
        """
        history = self._agent.history
        logger.info(
            "[branch] LensAgent.rewind_to target=%r requested_fork=%s history=%s parent=%s",
            target,
            fork_session_id,
            getattr(history, "id", None),
            getattr(history, "parent_id", None),
        )
        record = history.rewind_to(
            target,
            context_only=context_only,
            freeze_components=freeze_components,
            materialize_components=materialize_components,
            reason=reason,
            actor=actor,
            fork_session_id=fork_session_id,
        )
        if not record:
            raise RuntimeError(f"rewind failed for target {target!r}")

        fork_session_id = record.get("fork_session_id")
        if isinstance(fork_session_id, str) and fork_session_id:
            self._adopt_rewind_fork_identity(fork_session_id, history)
            logger.info(
                "[branch] LensAgent adopted fork identity fork=%s parent=%s",
                fork_session_id,
                getattr(self._agent.history, "parent_id", None),
            )
        return record

    def _adopt_rewind_fork_identity(self, fork_session_id: str, old_history: Any) -> None:
        """Make the fork a first-class Agent/History identity for Lens."""
        try:
            from egregore.core.context_management.history.context_history import ContextHistory

            new_history = ContextHistory(
                folder=getattr(old_history, "folder_name", "default"),
                max_retries=getattr(old_history, "max_retries", 3),
                enable_logging=getattr(old_history, "enable_logging", True),
                id=fork_session_id,
                parent_id=getattr(old_history, "parent_id", None),
                agent_id=fork_session_id,
                agent=self._agent,
            )
            new_history.snapshots = list(getattr(old_history, "snapshots", []) or [])
            new_history._snapshots_by_id = {
                getattr(snapshot, "id", ""): snapshot
                for snapshot in new_history.snapshots
                if getattr(snapshot, "id", None)
            }
            if hasattr(old_history, "_node_birth_index"):
                new_history._node_birth_index = dict(getattr(old_history, "_node_birth_index", {}) or {})
            new_history.execution_groups = dict(getattr(old_history, "execution_groups", {}) or {})
            new_history.groups_by_snapshot = dict(getattr(old_history, "groups_by_snapshot", {}) or {})
            new_history.groups_by_turn = dict(getattr(old_history, "groups_by_turn", {}) or {})

            self._agent.agent_id = fork_session_id
            self._agent.session_id = fork_session_id
            self._agent._context_history = new_history
            try:
                self._agent.tool_executor.set_context_history(new_history)
            except Exception:
                logger.debug("[rewind] tool executor history rebinding failed", exc_info=True)

            ctx = getattr(self._agent.context, "_context", self._agent.context)
            if ctx is not None:
                try:
                    ctx._agent_id = fork_session_id
                except Exception:
                    pass
                set_history = getattr(ctx, "_set_context_history", None)
                if callable(set_history):
                    set_history(new_history)
                manager = getattr(ctx, "context_manager", None)
                if manager is not None:
                    setattr(manager, "context_history", new_history)
        except Exception:
            logger.exception("[rewind] failed to adopt fork identity %s", fork_session_id)
            raise

    def chat_messages(self) -> list[dict[str, Any]]:
        """Walk the agent's context depth array and emit the message
        stream in chat-friendly shape: [{id, role, content, timestamp}].

        Used by the frontend after a session restore to repopulate the
        chat pane. We walk the *context* (not the thread) because context
        is what the substrate restore actually rebuilds — restored agents
        come back with messages in the depth array via add_user/
        add_assistant replay; the ProviderThread isn't replayed (it's
        runtime-only state that the LLM call populates, not part of the
        persisted snapshot).
        """
        out: list[dict[str, Any]] = []
        try:
            ctx = getattr(self._agent.context, "_context", self._agent.context)
            content = getattr(ctx, "content", None)
            if content is None:
                logger.warning("[chat_messages] ctx.content is None")
                return out

            # Depth components are present-oriented: -1 (system), 0
            # (active/current), 1, 2, … (older as depth grows). Render
            # message turns as dN ... d2 d1 d0.
            turns: list[Any] = []
            ah_turn: Any = None
            seen_types: dict[str, int] = {}
            for c in content:
                t = getattr(c, "type", type(c).__name__)
                seen_types[t] = seen_types.get(t, 0) + 1
                if getattr(c, "type", None) != "message_turn":
                    continue
                if getattr(c, "depth", None) == 0:
                    ah_turn = c
                else:
                    turns.append(c)
            logger.debug("[chat_messages] walked ctx.content: types=%s, found %d historical + %s active",
                         seen_types, len(turns), "1" if ah_turn else "0")
            ordered = sorted(turns, key=LensAgent._message_turn_order_key)
            if ah_turn is not None:
                ordered.append(ah_turn)

            for i, turn in enumerate(ordered):
                role = (getattr(turn, "role", None) or "").lower()
                if role not in ("user", "assistant"):
                    logger.debug("[chat_messages] skip turn[%d] role=%r", i, role)
                    continue
                text = self._extract_turn_text(turn)
                if not text:
                    logger.warning("[chat_messages] turn[%d] role=%s extracted EMPTY text — content type=%s",
                                   i, role, type(getattr(turn, "content", None)).__name__)
                    continue
                # Use the message_turn's PACT id so the frontend can
                # dedup across snapshot pushes. Fallback to position-
                # based id only when no PACT id available (shouldn't
                # happen in practice).
                turn_id = str(getattr(turn, "id", None) or f"turn-{i}")
                out.append({
                    "id": turn_id,
                    "role": role,
                    "content": text,
                    "timestamp": int(time.time() * 1000),
                })
            logger.debug("[chat_messages] returning %d messages (skipped %d turns)",
                         len(out), len(ordered) - len(out))
        except Exception:
            logger.exception("chat_messages failed")
        return out

    # Component types that are NOT plain conversational text. Tool calls
    # carry serialized JSON args (egregore stores `content = json.dumps(
    # parameters)` for selector-search, so a naive walker grabs the JSON
    # as text). Tool/scaffold results carry execution output. Including
    # them in chat repopulation makes restored sessions show garbled
    # streams of `{"command": "..."}` and `<shell>...</shell>` blobs.
    #
    # Both pairs need to be listed because egregore has scaffold-specific
    # subclasses (ScaffoldCall extends ToolCall, ScaffoldResult extends
    # ToolResult) with different `.type` ClassVars. Almost every tool-use
    # in a Lens session goes through a scaffold, so missing scaffold_call
    # would let nearly all tool traffic leak into the chat panel.
    _NON_TEXT_COMPONENT_TYPES: set[str] = {
        "tool_call",
        "scaffold_call",
        "tool_result",
        "scaffold_result",
    }

    @staticmethod
    def _extract_turn_text(turn: Any) -> str:
        """Walk a message_turn → message_container → text_content leaf
        and return the text body. Mirrors the helper egregore uses on
        the restore side, but in-memory (not dict-based).

        SKIPS scaffold subtrees AND tool_call/tool_result components.
        - Scaffolds (Shell with position="active", any non-system mount)
          render XML into the same message_turn as the user/assistant text;
          without filtering, the XML envelope leaks into the chat UI as
          if the user typed it. Detected via `metadata.aux['scaffold']`.
        - Tool calls carry the serialized JSON args; tool results carry
          execution output. Both share the message_turn but neither is
          conversational text. Detected via component `.type` against the
          known set so the chat repopulation only surfaces actual prose.
        """
        def _is_scaffold(node) -> bool:
            md = getattr(node, "metadata", None)
            if md is None:
                return False
            aux = getattr(md, "aux", None)
            if not isinstance(aux, dict):
                return False
            return aux.get("scaffold") == "true"

        def _is_tool_traffic(node) -> bool:
            t = getattr(node, "type", None)
            return isinstance(t, str) and t in LensAgent._NON_TEXT_COMPONENT_TYPES

        def _skip(node) -> bool:
            return _is_scaffold(node) or _is_tool_traffic(node)

        content = getattr(turn, "content", None)
        if content is None:
            return ""
        for sub in content:
            if _skip(sub):
                continue
            sub_content = getattr(sub, "content", None)
            if isinstance(sub_content, str):
                return sub_content
            if hasattr(sub_content, "__iter__"):
                for leaf in sub_content:
                    if _skip(leaf):
                        continue
                    t = getattr(leaf, "content", None)
                    if isinstance(t, str) and t:
                        return t
        return ""

    def _context_debug_snapshot(self, ctx: Any) -> dict[str, Any] | None:
        started = time.perf_counter()
        pact_tree = self._safe_context_pact(ctx)
        pact_ms = int(round((time.perf_counter() - started) * 1000))

        normalize_started = time.perf_counter()
        normalized_pact = _normalize_pact_tree(pact_tree)
        normalize_ms = int(round((time.perf_counter() - normalize_started) * 1000))

        total_ms = int(round((time.perf_counter() - started) * 1000))
        if total_ms > 100:
            logger.warning(
                "[context-debug] built PACT debug payload in %dms "
                "(pact=%dms normalize=%dms)",
                total_ms,
                pact_ms,
                normalize_ms,
            )

        return {
            "pact": pact_tree,
            "normalized_pact": normalized_pact,
            "provider_request": self._last_wire_request(),
            "provider_request_log": list(self._outbound_ai_request_log),
        }

    def snapshot(
        self,
        *,
        include_context_debug: bool = False,
        fast_usage: bool = False,
        include_file_tree: bool = True,
    ) -> dict[str, Any]:
        """Serialize context tree + token usage + provider for the inspector."""
        snapshot_started_at = time.perf_counter()
        ctx = getattr(self._agent.context, "_context", self._agent.context)
        serialize_started_at = time.perf_counter()
        snap = serialize_context(ctx, include_file_tree=include_file_tree)
        serialize_ms = int((time.perf_counter() - serialize_started_at) * 1000)

        # Active-position scaffolds (e.g. Shell) live as agent-bound objects
        # only — they are deliberately NOT mounted in the PACT tree (would
        # cause double-rendering). Surface them here so their panels still
        # appear in the inspector.
        from .context_serializer import _serialize_scaffold, _is_scaffold
        active_scaffold_started_at = time.perf_counter()
        seen_ids = {s.get("id") for s in snap.get("scaffolds", [])}
        for sc in self._scaffolds:
            if not _is_scaffold(sc):
                continue
            if getattr(sc, "_mount_position", None) != "active":
                continue
            sid = getattr(sc, "id", None)
            if sid in seen_ids:
                continue
            try:
                snap.setdefault("scaffolds", []).append(
                    _serialize_scaffold(sc, include_file_tree=include_file_tree)
                )
            except Exception:
                logger.exception("Failed to serialize active scaffold %s", sid)
        active_scaffold_ms = int((time.perf_counter() - active_scaffold_started_at) * 1000)

        usage_started_at = time.perf_counter()
        snap["usage"] = self._usage_summary(include_loaded=not fast_usage)
        usage_ms = int((time.perf_counter() - usage_started_at) * 1000)
        snap["provider"] = self._provider
        if include_context_debug:
            try:
                snap["context_debug"] = self._context_debug_snapshot(ctx)
            except Exception:
                logger.exception("[snapshot] context explorer debug snapshot failed")

        # Full chat-shaped message thread. Frontend reads this each
        # snapshot and reconciles its chat history against it — so the
        # UI sees mid-turn assistant messages (between tool calls) live
        # without needing per-message hooks/events. Snapshots already
        # push at every safe checkpoint; this rides the same channel.
        chat_started_at = time.perf_counter()
        try:
            snap["messages"] = self.chat_messages()
        except Exception:
            logger.exception("[snapshot] chat_messages failed; messages omitted")
            snap["messages"] = []
        chat_ms = int((time.perf_counter() - chat_started_at) * 1000)
        total_ms = int((time.perf_counter() - snapshot_started_at) * 1000)
        if total_ms > 100:
            logger.info(
                "[boot-timing] snapshot total=%dms serialize=%dms active_scaffolds=%dms usage=%dms chat=%dms",
                total_ms,
                serialize_ms,
                active_scaffold_ms,
                usage_ms,
                chat_ms,
            )
        return snap

    def context_explorer_snapshot(self, selector: int | str = "current") -> dict[str, Any]:
        """Return a Context Explorer snapshot for the live or historical PACT tree."""
        normalized = str(selector or "current")
        if normalized in {"current", "live", "now"}:
            snap = self.snapshot(include_context_debug=False)
            ctx = getattr(self._agent.context, "_context", self._agent.context)
            snap["context_debug"] = self._context_debug_snapshot(ctx)
            snap["message_turn_first_seen"] = self.message_turn_first_seen_index()
            return snap

        history = self._agent.history
        try:
            flush = getattr(history, "flush", None)
            if callable(flush):
                flush(timeout=5.0)
        except Exception:
            logger.debug("[context-explorer] pending snapshot flush skipped", exc_info=True)

        snapshots = list(getattr(history, "snapshots", []) or [])
        if not snapshots:
            return self.context_explorer_snapshot("current")

        if normalized == "latest":
            index = len(snapshots) - 1
            historical = snapshots[index]
        else:
            index, historical = self._resolve_history_snapshot(normalized, snapshots)

        pact_tree = _safe_jsonable(getattr(historical, "pact_tree", None), max_depth=18)
        messages = self._messages_from_pact_snapshot(historical)
        provider = getattr(historical, "provider_name", None) or self._provider
        return {
            "episode": getattr(historical, "message_cycle", index),
            "scaffolds": [],
            "history": [],
            "active": None,
            "provider": provider,
            "messages": messages,
            "message_turn_first_seen": self.message_turn_first_seen_index(),
            "usage": self._usage_summary(),
            "context_debug": {
                "pact": pact_tree,
                "normalized_pact": _normalize_pact_tree(pact_tree),
                "provider_request": None,
                "provider_request_log": [],
                "snapshot": {
                    "index": index,
                    "id": getattr(historical, "id", None),
                    "message_cycle": getattr(historical, "message_cycle", None),
                    "trigger": getattr(historical, "trigger", None),
                    "turn_id": getattr(historical, "turn_id", None),
                    "timestamp": getattr(getattr(historical, "timestamp", None), "isoformat", lambda: None)(),
                    "provider_name": getattr(historical, "provider_name", None),
                },
            },
        }

    def _resolve_history_snapshot(
        self,
        selector: str,
        snapshots: list[Any],
    ) -> tuple[int, Any]:
        try:
            index = int(selector)
        except Exception:
            index = -1
        if 0 <= index < len(snapshots):
            return index, snapshots[index]
        for index, snapshot in enumerate(snapshots):
            if getattr(snapshot, "id", None) == selector:
                return index, snapshot
        raise KeyError(f"context snapshot not found: {selector}")

    def _safe_context_pact(self, ctx: Any) -> Any:
        try:
            to_pact = getattr(ctx, "to_pact", None)
            if callable(to_pact):
                return _safe_jsonable(to_pact(), max_depth=18)
        except Exception:
            logger.exception("[context-explorer] failed to render current PACT")
        return None

    def _last_wire_request(self) -> Any:
        provider = getattr(self._agent, "_provider", None)
        getter = getattr(provider, "last_wire_request", None)
        if not callable(getter):
            return None
        try:
            return getter()
        except Exception:
            logger.exception("[context-explorer] failed to read last wire request")
            return None

    def _messages_from_pact_snapshot(self, snapshot: Any) -> list[dict[str, Any]]:
        pact_tree = getattr(snapshot, "pact_tree", None)
        if not isinstance(pact_tree, dict):
            return []
        turns = self._extract_pact_turns(pact_tree)
        messages: list[dict[str, Any]] = []
        timestamp = getattr(snapshot, "timestamp", None)
        created_at = (
            int(timestamp.timestamp() * 1000)
            if hasattr(timestamp, "timestamp")
            else int(time.time() * 1000)
        )
        for index, turn in enumerate(turns):
            text = self._extract_pact_turn_text(turn)
            if not text:
                continue
            messages.append({
                "id": turn.get("id") or f"{getattr(snapshot, 'id', 'snapshot')}-{index}",
                "role": turn.get("role") if turn.get("role") in {"user", "assistant"} else "user",
                "content": text,
                "timestamp": created_at + index,
            })
        return messages

    def _extract_pact_turns(self, node: dict[str, Any]) -> list[dict[str, Any]]:
        class _Snapshot:
            pact_tree = node

        return self._message_turns_from_snapshot(_Snapshot())

    def _extract_pact_turn_text(self, node: dict[str, Any]) -> str | None:
        if node.get("nodeType") == "text_content":
            org = node.get("org") if isinstance(node.get("org"), dict) else {}
            text = org.get("text") or node.get("content")
            return text if isinstance(text, str) and text else None
        for child in node.get("children", []) or []:
            if isinstance(child, dict):
                found = self._extract_pact_turn_text(child)
                if found:
                    return found
        return None

    def _usage_summary(self, *, include_loaded: bool = True) -> dict[str, Any]:
        """Per-turn + cumulative token counts derived from thread messages.

        Egregore's `agent.usage` sums tokens across *every history snapshot*,
        which double-counts: each snapshot holds the full context up to that
        turn, so the total grows roughly quadratically with conversation
        length. We bypass it and walk the thread directly — every message
        carries the API-reported usage from the call that produced it, so
        summing per-message gives honest cumulative spend, and the last
        ProviderResponse gives last-turn spend.
        """
        out = {
            "input": 0, "output": 0, "total": 0,
            "last_input": 0, "last_output": 0,
            "loaded": 0,
            "provider_requests": self._provider_request_count,
            "outbound_ai_requests": self._outbound_ai_request_count,
        }

        try:
            if not include_loaded:
                store = getattr(getattr(self._agent, "state", None), "store", {}) or {}
                input_by_cycle = store.get("pending_input_tokens") or {}
                output_by_cycle = store.get("pending_output_tokens") or {}
                if isinstance(input_by_cycle, dict):
                    out["input"] = sum(int(v or 0) for v in input_by_cycle.values())
                if isinstance(output_by_cycle, dict):
                    out["output"] = sum(int(v or 0) for v in output_by_cycle.values())
                out["total"] = out["input"] + out["output"]
                out["loaded"] = out["total"]
                return out

            current = self._agent.thread.current  # ProviderThread snapshot
            messages = getattr(current, "messages", []) or []

            last_response_usage = None
            for msg in messages:
                u = getattr(msg, "usage", None)
                if u is None:
                    continue
                out["input"] += int(getattr(u, "input_tokens", 0) or 0)
                out["output"] += int(getattr(u, "output_tokens", 0) or 0)
                # Track the most-recent provider response's usage as "last turn"
                if type(msg).__name__ == "ProviderResponse":
                    last_response_usage = u

            out["total"] = out["input"] + out["output"]

            if last_response_usage is not None:
                out["last_input"] = int(getattr(last_response_usage, "input_tokens", 0) or 0)
                out["last_output"] = int(getattr(last_response_usage, "output_tokens", 0) or 0)

            # Currently-loaded estimate — what's actually in the post-retention
            # thread right now (after tool-call nuking, scaffold collapsing,
            # render-time pruning). Cumulative numbers above grow forever; this
            # one shrinks when context is compacted. Heuristic: chars/4.
            out["loaded"] = self._estimate_loaded_chars(messages) // 4
        except Exception:
            logger.exception("usage summary failed")

        return out

    @staticmethod
    def _estimate_loaded_chars(messages: list) -> int:
        """Sum char length of all message-part text in the live thread.
        Cheap chars/4 → tokens approximation lives at the call site."""
        total = 0
        for msg in messages:
            for part in getattr(msg, "content", []) or []:
                # ContentBlock subclasses (TextContent, ClientToolResponse, etc.)
                # all carry a `content: str` field.
                text = getattr(part, "content", None)
                if isinstance(text, str):
                    total += len(text)
                # ProviderToolCall has no content field — count name + params
                tool_name = getattr(part, "tool_name", None)
                if isinstance(tool_name, str):
                    total += len(tool_name)
                params = getattr(part, "parameters", None)
                if isinstance(params, dict):
                    try:
                        total += len(json.dumps(params))
                    except Exception:
                        pass
        return total

    def _emit_pending_assistant_text(self) -> None:
        """Push any not-yet-emitted text from each provider response in
        the live context out via the on_token callback. Called from the
        tool.pre_call hook (so mid-turn replies surface live before the
        tool fires) and at the end of acall/call (to flush the final reply).

        Why this exists: acall/call modes don't stream tokens. Without
        emitting at these checkpoints, the UI sees nothing from the model
        until the entire turn completes — so mid-turn assistant text
        ("Let me check that file…") never renders.

        Per-response char counter ensures we only emit the *new* delta
        each time, not the full text repeatedly across hops.
        """
        cb = self._token_cb
        if cb is None:
            return
        try:
            ctx = getattr(self._agent.context, "_context", self._agent.context)
            content = getattr(ctx, "content", None)
            if content is None:
                return
            # Walk the active turn (d0) for ProviderResponse components.
            # Multi-hop turns have multiple at d0; we want each one's
            # latest text content.
            from egregore.core.messaging import ProviderResponse  # type: ignore
            for depth_node in content:
                inner = getattr(depth_node, "content", None)
                if inner is None or isinstance(inner, str):
                    continue
                for child in inner:
                    if not isinstance(child, ProviderResponse):
                        continue
                    rid = str(getattr(child, "id", id(child)))
                    text = _extract_text(child) or ""
                    already = self._emitted_response_chars.get(rid, 0)
                    if len(text) > already:
                        delta = text[already:]
                        self._emitted_response_chars[rid] = len(text)
                        try:
                            cb(delta)
                        except Exception:
                            logger.exception("on_token emit failed")
        except Exception:
            logger.exception("_emit_pending_assistant_text walk failed")

    async def _refresh_oauth_provider_token(self) -> None:
        """Refresh live OAuth provider config before a send.

        The agent may have been mounted with a Claude Code access token that
        later expired. Updating the provider's config in place lets existing
        restored sessions keep running without a full agent rebuild.
        """
        if not self._oauth_requested:
            return

        from . import auth as _cc_auth

        token = await _cc_auth.get_valid_anthropic_oauth_token()
        if not token:
            raise RuntimeError(
                "Claude Code OAuth token is expired and could not be refreshed. "
                "Open Claude Code and sign in again, then retry in Lens."
            )

        provider = getattr(self._agent, "_provider", None)
        provider_config = getattr(provider, "config", None)
        if isinstance(provider_config, dict):
            provider_config["oauth_requested"] = True
            provider_config["auth_token"] = token
            provider_config["api_key"] = None

        agent_config = getattr(self._agent, "_agent_config", None)
        agent_provider_config = getattr(agent_config, "provider_config", None)
        if isinstance(agent_provider_config, dict):
            agent_provider_config["oauth_requested"] = True
            agent_provider_config["auth_token"] = token
            agent_provider_config["api_key"] = None

    async def send(
        self,
        content: str,
        mode: str = "call",
        turn_id: str | None = None,
        on_token: Callable[[str], None] | None = None,
        on_tool_event: Callable[[dict], None] | None = None,
        on_snapshot: Callable[[dict], None] | None = None,
        on_overseer_event: Callable[[dict], None] | None = None,
        on_overseer_step_choice: Callable[[dict], Awaitable[str | None]] | None = None,
    ) -> str:
        """Send a user message and return the assistant's final reply.

        Lens uses Egregore's typed events API as the single turn protocol.
        UI labels are intentionally small:
          - "call"   -> agent.events(..., mode="acall")
          - "stream" -> agent.events(..., mode="acall")
        Older values ("acall", "astream", "events") are accepted as aliases so
        saved sessions/profiles keep working while the UI converges.

        Provider token streaming is not yet equivalent to the full task loop:
        some streamed provider responses return plain text with no tool-use
        chunks, so there is nothing for the orchestrator to execute. Until that
        path is reliable, Lens routes the stream UI through the tool-safe loop.

        Mid-turn steering (Send Now / queue) routes through
        `Context.queue_injection(text, priority)` — the YIELD hook
        between hops drains the queue and the agent sees injected
        user messages in its next prompt. See
        internal/plans/tool-loop-yield-and-injection.md.
        """
        # Tool/snapshot UI is now driven from agent.events(...). The older
        # hook bridge remains registered for compatibility, but leaving these
        # per-turn callbacks unset prevents duplicate tool chips.
        self._tool_event_cb = None
        self._snapshot_cb = None
        self._overseer_event_cb = on_overseer_event
        self._overseer_step_choice_cb = on_overseer_step_choice
        previous_turn_id = self._active_provider_turn_id
        self._active_provider_turn_id = turn_id
        outbound_token = _ACTIVE_OUTBOUND_COUNTER.set(
            self._record_outbound_ai_request_start
        )
        try:
            await self._refresh_oauth_provider_token()

            event_mode = _normalise_lens_send_mode(mode)
            parts: list[str] = []
            for attempt in range(1, LENS_SEND_MAX_ATTEMPTS + 1):
                attempt_parts: list[str] = []
                attempt_had_visible_output = False
                try:
                    agent_error: str | None = None
                    stream = self._agent.events(content, mode=event_mode, verbose=True)
                    if not hasattr(stream, "__aiter__"):
                        raise TypeError(
                            f"agent.events(...) returned non-async-iterable {type(stream).__name__}"
                        )

                    async for ev in stream:
                        before_chars = sum(len(part) for part in attempt_parts)
                        updates_visible_state = _event_updates_visible_state(ev)
                        _absorb_agent_event(
                            ev,
                            attempt_parts,
                            on_token=on_token,
                            on_tool_event=on_tool_event,
                        )
                        after_chars = sum(len(part) for part in attempt_parts)
                        if updates_visible_state or after_chars > before_chars:
                            attempt_had_visible_output = True
                        if on_snapshot is not None and updates_visible_state:
                            try:
                                on_snapshot(self.snapshot())
                            except Exception:
                                logger.exception("event snapshot push failed")
                        err = _event_error_message(ev)
                        if err:
                            agent_error = err
                            break

                    if agent_error:
                        raise RuntimeError(agent_error)
                    parts.extend(attempt_parts)
                    return "".join(parts)
                except Exception as exc:
                    if (
                        attempt >= LENS_SEND_MAX_ATTEMPTS
                        or attempt_had_visible_output
                        or not _is_retryable_send_error(exc)
                    ):
                        raise
                    delay = LENS_SEND_RETRY_BASE_DELAY_SECONDS * attempt
                    logger.warning(
                        "[lens-io] send retrying after transient error attempt=%d/%d delay=%.2fs error=%s",
                        attempt,
                        LENS_SEND_MAX_ATTEMPTS,
                        delay,
                        exc,
                    )
                    await asyncio.sleep(delay)

            return "".join(parts)
        finally:
            _ACTIVE_OUTBOUND_COUNTER.reset(outbound_token)
            self._active_provider_turn_id = previous_turn_id
            self._tool_event_cb = None
            self._snapshot_cb = None
            self._overseer_event_cb = None
            self._overseer_step_choice_cb = None

    async def shutdown(self) -> None:
        try:
            await self._agent.shutdown()
        except Exception as e:
            logger.warning("Agent shutdown error: %s", e)

    # ----- settings -----------------------------------------------------

    # Single source of truth for the agent params Lens exposes in the
    # settings UI. Keeping this in one place stops the get/set surfaces
    # from drifting apart and makes adding a new field a one-line change.
    SETTINGS_FIELDS: tuple[str, ...] = (
        "instructions",
        "max_tool_executions",
        "max_tool_hops",
        "tool_retention",
        "reasoning",
        "reasoning_effort",
        "api_call_delay",
        "auxiliaries",
    )

    def get_settings(self) -> dict[str, Any]:
        """Return the current agent config as a flat dict keyed by field
        name. Includes immutable fields (provider, api_key, provider_config)
        as read-only so the UI can display them without re-querying.
        """
        cfg = self._agent._agent_config
        out: dict[str, Any] = {
            # Immutable surface — UI shows these read-only or routes
            # changes through full agent rebuild.
            "provider": cfg.provider,
            "scaffolds": [
                getattr(s, "type", type(s).__name__) for s in self._scaffolds
            ],
            # Mutable surface
            "instructions": self._raw_instructions,
            "max_tool_executions": cfg.max_tool_executions,
            "max_tool_hops": cfg.max_tool_hops,
            "tool_retention": cfg.tool_retention,
            "reasoning": cfg.reasoning,
            "reasoning_effort": getattr(cfg, "reasoning_effort", "auto"),
            "api_call_delay": cfg.api_call_delay,
            "auxiliaries": dict(self._auxiliary_profile_refs),
        }
        return out

    def update_settings(self, updates: dict[str, Any]) -> dict[str, Any]:
        """Apply mutable-field updates via ConfigAccessor.

        Only fields in SETTINGS_FIELDS are honored; immutable fields
        (provider, scaffolds) require rebuilding the agent and are
        handled by init_agent / new_session at the Tauri-command layer,
        not here.

        Returns the post-update settings dict so the caller can refresh
        the UI without a separate get_settings round-trip.
        """
        for key, value in updates.items():
            if key not in self.SETTINGS_FIELDS:
                logger.debug("update_settings: ignoring unknown key %r", key)
                continue
            try:
                if key == "instructions":
                    # We re-augment with the scaffold preamble; the agent
                    # only ever sees the full composed string, but we
                    # store the raw user-supplied version for save/restore
                    # round-trips.
                    self._raw_instructions = value or DEFAULT_INSTRUCTIONS
                    full = self._compose_instructions(self._raw_instructions, self._scaffolds)
                    self._agent.config.set("instructions", full)
                elif key == "max_tool_hops" and value in (None, "", "default"):
                    self._agent.config.set(key, LENS_DEFAULT_MAX_TOOL_HOPS)
                elif key == "auxiliaries":
                    self._update_auxiliary_profiles(value)
                else:
                    self._agent.config.set(key, value)
            except Exception:
                logger.exception("update_settings: failed to set %r", key)
                raise
        return self.get_settings()

    def _update_auxiliary_profiles(self, refs: Any) -> None:
        """Hot-apply the kind-keyed Egregore auxiliary profile map."""
        next_refs = dict(refs or {}) if isinstance(refs, dict) else {}
        if next_refs == self._auxiliary_profile_refs:
            logger.info(
                "[auxiliary] profile refs unchanged agent=%s refs=%s; keeping mounted peers",
                self.agent_id,
                sorted(next_refs),
            )
            return
        auxiliary_instances, auxiliary_settings = _resolve_auxiliary_profiles(next_refs)
        cfg = self._agent._agent_config
        cfg.auxiliaries = auxiliary_instances
        for key, value in auxiliary_settings.items():
            if hasattr(cfg, key):
                setattr(cfg, key, value)
        self._auxiliary_profile_refs = next_refs
        reset_auxiliaries = getattr(self._agent, "_reset_overseer", None)
        if callable(reset_auxiliaries):
            reset_auxiliaries()
            logger.info(
                "[auxiliary] applied profile refs agent=%s refs=%s",
                self.agent_id,
                sorted(next_refs),
            )

    # ----- workspace cwd ------------------------------------------------

    def set_workspace_cwd(self, cwd: str) -> None:
        """Set the workspace cwd everywhere it needs to land.

        Writes to `agent.state.store['cwd']` (IPS — the source of truth)
        AND mirrors into each Shell scaffold's local
        `state.current_directory` / `state.cwd` fields. The mirror is
        required because Shell reads IPS at __init__ but that runs
        before the scaffold's `agent` reference is wired (during
        Agent.__init__'s scaffold-system bootstrap), so Shell's initial
        IPS read returns None and falls through to os.getcwd() — which
        in Lens is the desktop-app launch dir, not the user's
        workspace. This method is the catch-up.
        """
        try:
            abs_cwd = str(Path(cwd).expanduser().resolve())
        except Exception:
            abs_cwd = str(cwd)

        try:
            self._agent.state.store["cwd"] = abs_cwd
        except Exception:
            logger.exception("set_workspace_cwd: IPS write failed")
            return

        for s in self._scaffolds:
            if getattr(s, "type", None) == "shell":
                try:
                    s.state.current_directory = abs_cwd
                    s.state.cwd = abs_cwd
                except Exception:
                    logger.exception("set_workspace_cwd: shell sync failed")

    # ----- session persistence -----------------------------------------

    def save_session(self, session_dir: Path, title: str | None = None) -> dict[str, Any]:
        """Persist the agent's history + a meta sidecar into session_dir.

        Layout:
          {session_dir}/meta.json        provider, scaffolds, instructions, history_path
          {history_path}                 written by egregore at its default location

        Returns the meta dict that was written (callers usually want the
        title / updated_at fields back).
        """
        session_dir.mkdir(parents=True, exist_ok=True)

        # agent.history.save() returns an absolute path to a JSON file in
        # egregore's snapshot dir. We just record the reference; the
        # canonical store stays where egregore put it. If we ever want a
        # fully self-contained session folder, we'd configure a
        # per-session LocalLoaderSettings.base_dir at agent boot — out of
        # scope for v1.
        #
        # Touch agent.history FIRST. The property lazy-attaches the
        # ContextHistory to the underlying Context — without it, seal()
        # raises ContextHistoryError and the snapshot list stays empty,
        # which silently produces a save with zero messages.
        history = self._agent.history
        try:
            self._agent.context.seal(trigger="lens_session_save", flush=True)
        except TypeError:
            try:
                self._agent.context.seal(trigger="lens_session_save")
                flush = getattr(history, "flush", None)
                if callable(flush):
                    flush(timeout=10.0)
            except Exception:
                logger.debug("seal() during save_session was a no-op", exc_info=True)
        except Exception:
            # Genuinely empty contexts (no messages added yet) can still
            # raise; tolerate that — we'll save an empty history file.
            logger.debug("seal() during save_session was a no-op", exc_info=True)
        history_path = history.save()

        scaffold_ids = [getattr(s, "type", type(s).__name__) for s in self._scaffolds]
        # Snapshot agent.state.store. This is the IPS — workspace-shared
        # state set by scaffolds (cwd via Shell, custom keys, etc).
        # Without persisting this, restored sessions lose the working
        # directory and any other inter-scaffold state, so on reload the
        # StatusBar shows the wrong cwd and FileManager / Shell start
        # fresh in the default location. Sources (`_sources`) are not
        # round-tripped — they re-set themselves on next scaffold action.
        try:
            state_store = {
                str(k): v for k, v in dict(self._agent.state.store).items()
            }
        except Exception:
            logger.exception("save_session: failed to capture state.store")
            state_store = {}

        meta = {
            "version": 1,
            "agent_id": self._agent.agent_id,
            "history_id": getattr(history, "id", None),
            "parent_id": getattr(history, "parent_id", None),
            "provider": self._provider,
            "scaffolds": scaffold_ids,
            "instructions": self._raw_instructions,
            "history_path": str(history_path),
            "state_store": state_store,
            "updated_at": int(time.time() * 1000),
            **self.provider_request_counters(),
        }
        try:
            chat_messages = self.chat_messages()
            head_message = chat_messages[-1] if chat_messages else {}
            message_count = len(chat_messages)
            current_cycle = max(0, (message_count - 1) // 2) if message_count else 0
            meta["chat_head"] = {
                "message_count": message_count,
                "head_message_id": head_message.get("id"),
                "head_message_role": head_message.get("role"),
            }
            meta["current_cycle"] = current_cycle
            meta["current_cycle_number"] = current_cycle
        except Exception:
            logger.exception("save_session: failed to capture chat head")

        meta_path = session_dir / "meta.json"
        # Preserve fields the agent doesn't track across saves. `created_at`
        # is obvious; `call_mode` is the per-session send-mode override Lens
        # writes via _set_session_call_mode — without merging it here, applying
        # a profile then sending a message would silently revert the user's
        # mode pick (the next save would clobber it). `title` is preserved
        # from prior meta when no explicit override is passed — otherwise
        # autosaves (every send, every provider switch) would clobber a
        # user-renamed session with the auto-derived title.
        prior_title: str | None = None
        if meta_path.exists():
            try:
                prior = json.loads(meta_path.read_text())
                meta["created_at"] = prior.get("created_at", meta["updated_at"])
                if "call_mode" in prior:
                    meta["call_mode"] = prior["call_mode"]
                prior_title = prior.get("title")
            except Exception:
                meta["created_at"] = meta["updated_at"]
        else:
            meta["created_at"] = meta["updated_at"]

        # Title resolution: explicit override wins; else preserve prior
        # meta's title if it exists; else auto-derive. The middle case is
        # the bug fix — without it, every autosave overwrites a renamed
        # session's title.
        if title is not None:
            meta["title"] = title
        elif prior_title:
            meta["title"] = prior_title
        else:
            meta["title"] = _derive_session_title(self._agent)

        # Drain any pending call_mode set before this session had a meta file.
        # _set_session_call_mode parks the value in `lens._pending_call_mode`
        # when meta.json doesn't exist yet (it used to write a stub, which
        # corrupted the session — see _set_session_call_mode docstring).
        try:
            from . import _pending_call_mode  # type: ignore[attr-defined]
            session_id = session_dir.name
            pending = _pending_call_mode.pop(session_id, None)
            if pending is not None:
                meta["call_mode"] = pending
        except Exception:
            pass  # Best-effort; missing pending dict is not fatal

        meta_path.write_text(json.dumps(meta, indent=2))
        logger.info("[session] saved %s (history=%s)", meta_path, history_path)
        return meta

    @classmethod
    def restore_session(
        cls,
        session_dir: Path,
        scaffold_factory: Callable[[list[str]], list],
        instructions_override: str | None = None,
        agent_id_override: str | None = None,
    ) -> tuple["LensAgent", dict[str, Any]]:
        """Rebuild a LensAgent from a previously saved session_dir.

        scaffold_factory receives the saved scaffold-id list and returns
        fresh scaffold instances; we don't try to serialize scaffold
        instances directly (the save side just stored their type ids).

        instructions_override: explicit instructions string (used by the
        Lens command layer to source from a per-session .md file instead
        of the legacy meta-embedded copy).
        """
        meta_path = session_dir / "meta.json"
        if not meta_path.exists():
            raise FileNotFoundError(f"no session meta at {meta_path}")
        restore_started_at = time.perf_counter()
        meta = json.loads(meta_path.read_text())

        scaffolds_started_at = time.perf_counter()
        scaffolds = scaffold_factory(meta.get("scaffolds", []))
        logger.info(
            "[boot-timing] restore_session scaffold_factory session=%s took=%dms",
            session_dir.name,
            int((time.perf_counter() - scaffolds_started_at) * 1000),
        )
        agent_started_at = time.perf_counter()
        wrapper = cls(
            provider=meta["provider"],
            scaffolds=scaffolds,
            instructions=instructions_override
            if instructions_override is not None
            else meta.get("instructions", DEFAULT_INSTRUCTIONS),
            agent_id=agent_id_override or meta.get("agent_id") or session_dir.name,
        )
        logger.info(
            "[boot-timing] restore_session LensAgent init session=%s took=%dms",
            session_dir.name,
            int((time.perf_counter() - agent_started_at) * 1000),
        )
        wrapper.restore_provider_request_counters(meta)

        # Restore IPS state (cwd + any custom keys scaffolds set). Done
        # BEFORE load_history so the restored snapshots see the right
        # workspace cwd if any state-aware bookkeeping reads it.
        state_store = meta.get("state_store") or {}
        ips_started_at = time.perf_counter()
        if isinstance(state_store, dict) and state_store:
            try:
                wrapper._agent.state.store.update(state_store)
                logger.info("[session] restored IPS state: %s", list(state_store.keys()))
            except Exception:
                logger.exception("[session] IPS state restore failed")
            # Push cwd through to Shell scaffold local state. Without
            # this the StatusBar / FileManager / shell renderer all
            # show the Lens launch dir instead of the saved workspace.
            cwd = state_store.get("cwd")
            if cwd:
                wrapper.set_workspace_cwd(cwd)
        logger.info(
            "[boot-timing] restore_session IPS restore session=%s took=%dms",
            session_dir.name,
            int((time.perf_counter() - ips_started_at) * 1000),
        )

        # Fast path: try the checkpoint first. If the framework's
        # ContextHistory has dumped a fully-rehydrated checkpoint
        # (cadence: every settings.checkpoint_every_n save_history
        # calls), restore from that and skip the full snapshot stack
        # walk + per-snapshot Pydantic validation. Falls back to the
        # legacy load_history() path on any failure.
        history = wrapper._agent.history
        logger.info("[hydrate] start agent_id=%s scaffolds=%s",
                    wrapper._agent.agent_id, [getattr(s, 'type', '?') for s in scaffolds])
        history_started_at = time.perf_counter()
        latest_snapshot = _latest_agent_snapshot(history)
        checkpoint = _checkpoint_path(history)
        latest_snapshot_mtime = _path_mtime(latest_snapshot)
        checkpoint_mtime = _path_mtime(checkpoint)
        checkpoint_is_fresh = (
            latest_snapshot is None
            or (checkpoint is not None and checkpoint.exists() and checkpoint_mtime >= latest_snapshot_mtime)
        )
        if latest_snapshot is not None:
            logger.info(
                "[hydrate] latest snapshot candidate %s (mtime=%.3f), checkpoint=%s (mtime=%.3f, fresh=%s)",
                latest_snapshot,
                latest_snapshot_mtime,
                checkpoint,
                checkpoint_mtime,
                checkpoint_is_fresh,
            )
        applied_checkpoint = False
        if checkpoint_is_fresh:
            try:
                applied_checkpoint = history.load_checkpoint()
            except Exception:
                logger.exception("[hydrate] checkpoint apply raised")
                applied_checkpoint = False
        else:
            logger.info("[hydrate] checkpoint stale — using latest snapshot fast path")

        applied_current_cycle = False
        if not applied_checkpoint:
            applied_current_cycle = _load_session_current_cycle(history, session_dir)

        if not applied_checkpoint and not applied_current_cycle:
            used_latest_snapshot = False
            if latest_snapshot is not None and latest_snapshot.exists():
                metadata_only = _snapshot_is_metadata_only(latest_snapshot)
                requires_chat_cache = _snapshot_requires_cached_chat_replay(latest_snapshot)
                if metadata_only:
                    logger.warning(
                        "[hydrate] latest snapshot is metadata-only for %s; falling back to history/current-cycle",
                        session_dir.name,
                    )
                elif requires_chat_cache and not _cached_chat_messages_path(session_dir).exists():
                    logger.warning(
                        "[hydrate] compact latest snapshot has no chat cache for %s; falling back to full history",
                        session_dir.name,
                    )
                else:
                    try:
                        logger.info("[hydrate] loading latest snapshot fast path: %s", latest_snapshot)
                        used_latest_snapshot = history.load(str(latest_snapshot))
                        loaded_snapshot = history.snapshots[-1] if history.snapshots else None
                        pact_tree = getattr(loaded_snapshot, "pact_tree", None)
                        full_context = getattr(loaded_snapshot, "full_context", None)
                        if used_latest_snapshot and pact_tree and not full_context:
                            cached_count = _replay_cached_chat_messages(wrapper, session_dir)
                            if not cached_count:
                                logger.warning(
                                    "[hydrate] compact latest snapshot replayed no chat messages for %s; falling back to full history",
                                    session_dir.name,
                                )
                                used_latest_snapshot = False
                        logger.info("[hydrate] latest snapshot fast path returned %s", used_latest_snapshot)
                    except Exception:
                        logger.exception("[hydrate] latest snapshot fast path raised")
                        used_latest_snapshot = False

            if not used_latest_snapshot:
                history_path = meta.get("history_path")
                if history_path and Path(history_path).exists():
                    logger.info("[hydrate] snapshot/checkpoint unavailable — falling back to load_history(%s)", history_path)
                    ok = history.load_history(history_path)
                    logger.info("[hydrate] load_history returned %s", ok)
                    if not ok:
                        logger.warning("[hydrate] load_history(%s) returned False", history_path)
                else:
                    logger.warning("[hydrate] history_path missing or not found: %r", history_path)
        else:
            if applied_checkpoint:
                logger.info("[hydrate] checkpoint applied successfully")
            else:
                logger.info("[hydrate] current-cycle applied successfully")

        # Walk the rebuilt context tree and report what we got. Any
        # mismatch between what we loaded (snapshot/checkpoint) and
        # what's now in ctx.content tells us where hydration broke.
        try:
            ctx = getattr(wrapper._agent.context, "_context", wrapper._agent.context)
            content = getattr(ctx, "content", None)
            depth_summary = []
            type_counts: dict[str, int] = {}
            if content is not None:
                for c in content:
                    depth_summary.append(
                        f"depth={getattr(c, 'depth', '?')} type={getattr(c, 'type', type(c).__name__)} "
                        f"role={getattr(c, 'role', '?')} children={len(getattr(c, 'content', []) or [])}"
                    )
                    t = getattr(c, "type", type(c).__name__)
                    type_counts[t] = type_counts.get(t, 0) + 1
            logger.info("[hydrate] ctx.content has %d depth components: %s",
                        len(depth_summary), type_counts)
            for line in depth_summary[:10]:
                logger.info("[hydrate]   %s", line)

            msgs = wrapper.chat_messages()
            logger.info("[hydrate] chat_messages returned %d messages", len(msgs))
            for i, m in enumerate(msgs[:3]):
                logger.info("[hydrate]   msg[%d] role=%s text=%r",
                            i, m.get("role"), (m.get("content") or "")[:80])
        except Exception:
            logger.exception("[hydrate] post-restore inspection failed")

        logger.info(
            "[boot-timing] restore_session history hydrate session=%s took=%dms total=%dms",
            session_dir.name,
            int((time.perf_counter() - history_started_at) * 1000),
            int((time.perf_counter() - restore_started_at) * 1000),
        )
        return wrapper, meta


# ----- helpers ---------------------------------------------------------------

def _extract_text(response: Any) -> str:
    """Pull the assistant's reply text out of a ProviderResponse.

    Returns "" when response is None — defensive against the rare path
    where a hop completes without producing a ProviderResponse object
    (e.g. provider error swallowed upstream). Without this guard,
    `str(None)` would leak the literal word "None" into the chat.

    Filters out scaffold subtrees AND tool-traffic blocks. Scaffolds with
    non-system positions (Shell with position="active") attach XML to
    message turns alongside the model output — without filtering, the
    XML envelope leaks into chat as if the model said it. PACT-side
    ToolCall components store `content = json.dumps(parameters)` for
    selector searchability — without filtering, the JSON args leak
    into chat as if the model spoke them. Same skip-set as
    `LensAgent._NON_TEXT_COMPONENT_TYPES`.
    """
    def _is_scaffold(node) -> bool:
        md = getattr(node, "metadata", None)
        if md is None:
            return False
        aux = getattr(md, "aux", None)
        if not isinstance(aux, dict):
            return False
        return aux.get("scaffold") == "true"

    def _is_tool_traffic(node) -> bool:
        # Match LensAgent._NON_TEXT_COMPONENT_TYPES; duplicate the literal
        # set here rather than import (this helper is module-level and
        # called before the LensAgent class is fully built in some import
        # orders).
        t = getattr(node, "type", None)
        return isinstance(t, str) and t in {
            "tool_call", "scaffold_call", "tool_result", "scaffold_result",
        }

    if response is None:
        return ""

    content = getattr(response, "content", response)
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if _is_scaffold(block) or _is_tool_traffic(block):
                continue
            text = getattr(block, "content", None)
            if isinstance(text, str):
                parts.append(text)
        return "".join(parts)
    return str(content)


def _extract_delta(chunk: Any) -> str:
    delta = getattr(chunk, "delta", None)
    if isinstance(delta, str):
        return delta
    text = getattr(chunk, "content", None)
    return text if isinstance(text, str) else ""


_JSONABLE = (str, int, float, bool, type(None))


def _safe_jsonable(value: Any, _depth: int = 0, max_depth: int = 6) -> Any:
    """Coerce arbitrary tool params/results into JSON-clean primitives so
    pytauri can ship the payload across the wire. Unknown types stringify."""
    if _depth > max_depth:
        return str(value)
    if isinstance(value, _JSONABLE):
        return value
    if isinstance(value, dict):
        return {
            str(k): _safe_jsonable(v, _depth + 1, max_depth=max_depth)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple, set)):
        return [_safe_jsonable(v, _depth + 1, max_depth=max_depth) for v in value]
    if hasattr(value, "model_dump"):
        try:
            return _safe_jsonable(value.model_dump(), _depth + 1, max_depth=max_depth)
        except Exception:
            return str(value)
    return str(value)


def _to_ms(seconds: Any) -> int | None:
    try:
        if seconds is None:
            return None
        return int(round(float(seconds) * 1000))
    except Exception:
        return None


def _render_result_for_ui(result: Any) -> Any:
    """Return the LLM-shaped view of a tool result for display in the
    chip. For XMLComponent-based results (ScaffoldResult, ToolResult,
    FileBlock, …), this is the rendered XML string — exactly what the
    model sees in the next prompt. For everything else, fall back to a
    JSON-clean dump.

    Was returning `_safe_jsonable(result)` which dumps the entire Pydantic
    model — id, ttl, cad, created_at_ns, parent_id, org.props, etc. —
    none of which the LLM ever sees. The chip should mirror the model's
    view, not the framework's internals.
    """
    if result is None:
        return None
    if isinstance(result, str):
        return result

    # Prefer the XML render if the result is an XMLComponent. `render()`
    # on those returns the body text; we wrap it ourselves so the user
    # sees `<scaffold_result …>body</scaffold_result>` matching what the
    # LLM gets.
    try:
        rendered_body = None
        if hasattr(result, "render"):
            try:
                rendered_body = result.render()
            except TypeError:
                # Some renders take `options`; try with None.
                rendered_body = result.render(None)
        if isinstance(rendered_body, str) and rendered_body:
            tag = getattr(result, "type", type(result).__name__)
            attrs = []
            for key in ("tool_name", "tool_call_id", "success", "scaffold_type"):
                val = getattr(result, key, None)
                if val is not None and val != "":
                    attrs.append(f'{key}="{val}"')
            attrs_str = (" " + " ".join(attrs)) if attrs else ""
            return f"<{tag}{attrs_str}>\n{rendered_body}\n</{tag}>"

        # Non-XML component with a `content` field — show just that.
        content = getattr(result, "content", None)
        if isinstance(content, str):
            return content
    except Exception:
        pass

    # Fallback: clean dump (still better than the raw Pydantic mess).
    return _safe_jsonable(result)


def _derive_session_title(agent: Any) -> str:
    """Best-effort title from the first user message — falls back to a
    timestamp slug. We avoid LLM-generated titles for now (extra call,
    extra cost); the user can rename in the UI later."""
    try:
        thread = getattr(agent, "thread", None)
        current = getattr(thread, "current", None) if thread else None
        messages = getattr(current, "messages", []) if current else []
        for msg in messages:
            role = getattr(msg, "role", None) or ""
            if role.lower() == "user":
                content = getattr(msg, "content", None)
                text = content if isinstance(content, str) else None
                if text:
                    text = text.strip().splitlines()[0]
                    return text[:60] + ("…" if len(text) > 60 else "")
    except Exception:
        pass
    return f"session {time.strftime('%Y-%m-%d %H:%M')}"


def _normalise_lens_send_mode(mode: str | None) -> str:
    """Map Lens' small UI labels to Egregore event driver modes."""
    match (mode or "call").strip().lower():
        case "call" | "acall" | "events" | "stream" | "astream":
            return "acall"
        case other:
            raise ValueError(f"unknown send mode: {other!r}")


def _event_module_tail(ev: Any) -> str:
    return type(ev).__module__.rsplit(".", 1)[-1]


def _event_type_name(ev: Any) -> str:
    return type(ev).__name__


def _event_metadata(ev: Any) -> dict[str, Any]:
    metadata = getattr(ev, "metadata", None)
    return metadata if isinstance(metadata, dict) else {}


def _event_sequence(ev: Any) -> int | None:
    direct = getattr(ev, "sequence", None)
    if isinstance(direct, int):
        return direct
    metadata_sequence = _event_metadata(ev).get("sequence")
    return metadata_sequence if isinstance(metadata_sequence, int) else None


def _copy_tool_event_identity(ev: Any, payload: dict[str, Any]) -> None:
    metadata = _event_metadata(ev)
    for key in ("tool_call_id", "execution_id", "agent_id"):
        value = metadata.get(key)
        if value not in (None, ""):
            payload[key] = str(value)

    metadata_task_id = metadata.get("task_id")
    if metadata_task_id not in (None, ""):
        payload["tool_task_id"] = str(metadata_task_id)

    direct_task_id = getattr(ev, "task_id", None)
    if direct_task_id not in (None, ""):
        payload["tool_task_id"] = str(direct_task_id)

    # TaskStarted/TaskCompleted events do not always carry the provider's
    # tool_call_id. Use the Egregore task id as a stable UI identity so
    # repeated calls to the same tool do not collapse into one row.
    if not payload.get("tool_call_id") and payload.get("tool_task_id"):
        payload["tool_call_id"] = payload["tool_task_id"]


def _summarize_overseer_result(result: Any) -> dict[str, Any] | None:
    if result is None:
        return None
    try:
        if hasattr(result, "model_dump"):
            data = result.model_dump()
        elif is_dataclass(result):
            data = asdict(result)
        else:
            data = result
    except Exception:
        return {"repr": str(result)}
    if not isinstance(data, dict):
        return _safe_jsonable(data)
    summary: dict[str, Any] = {}
    for key in (
        "applied_notes",
        "applied_goals",
        "applied_memories",
        "applied_interventions",
        "cleared_notifications",
        "cleared_tool_calls",
        "applied_scaffold_mutations",
        "queued_auxiliary_calls",
        "blocked",
    ):
        if key in data:
            summary[key] = _safe_jsonable(data.get(key))
    detail_keys = {
        "notes_to_add": "notes",
        "goals_to_add_or_update": "goals",
        "memories_to_add": "memories",
        "interventions": "interventions",
        "scaffold_mutations": "scaffold_mutations",
        "auxiliary_calls": "auxiliary_calls",
    }
    for source_key, target_key in detail_keys.items():
        value = data.get(source_key)
        if value:
            summary[target_key] = _safe_jsonable(value)
    return summary


def _absorb_agent_event(
    ev: Any,
    parts: list[str],
    *,
    on_token: Callable[[str], None] | None,
    on_tool_event: Callable[[dict], None] | None,
) -> None:
    """Bridge typed Egregore events back into Lens' current UI event sinks."""
    if _event_module_tail(ev) == "stream" and _event_type_name(ev) == "ContentChunk":
        text = getattr(ev, "text", None)
        if isinstance(text, str) and text:
            parts.append(text)
            if on_token is not None:
                on_token(text)
        return

    if on_tool_event is None:
        return
    payload = _tool_payload_from_event(ev)
    if payload is not None:
        on_tool_event(payload)


def _tool_payload_from_event(ev: Any) -> dict[str, Any] | None:
    if _event_module_tail(ev) != "tool":
        return None

    name = _event_type_name(ev)
    tool_name = getattr(ev, "tool_name", "?") or "?"
    sequence = _event_sequence(ev)
    if name in {"Start", "CallPre", "TaskStarted"}:
        params = getattr(ev, "params", None)
        payload: dict[str, Any] = {
            "phase": "start",
            "name": tool_name,
            "params": _safe_jsonable(params if isinstance(params, dict) else {}),
            "event_class": name,
        }
        if sequence is not None:
            payload["sequence"] = sequence
        _copy_tool_event_identity(ev, payload)
        return payload

    if name in {"Done", "CallPost", "TaskCompleted"}:
        result = getattr(ev, "result", None)
        payload = {
            "phase": "end",
            "name": tool_name,
            "params": {},
            "result": _render_result_for_ui(result),
            "duration_ms": _to_ms(getattr(ev, "execution_time", None)),
            "ok": True,
            "event_class": name,
        }
        if sequence is not None:
            payload["sequence"] = sequence
        _copy_tool_event_identity(ev, payload)
        return payload

    if name in {"Error", "TaskFailed"}:
        error = getattr(ev, "error", None)
        payload = {
            "phase": "error",
            "name": tool_name,
            "error": str(error or "tool error"),
            "event_class": name,
        }
        if sequence is not None:
            payload["sequence"] = sequence
        _copy_tool_event_identity(ev, payload)
        return payload

    return None


def _event_updates_visible_state(ev: Any) -> bool:
    module_tail = _event_module_tail(ev)
    name = _event_type_name(ev)
    if module_tail == "tool" and name in {"Done", "CallPost", "Error", "TaskCompleted", "TaskFailed"}:
        return True
    if module_tail == "scaffold" and name in {"OpComplete", "OpFailed", "StateChange"}:
        return True
    return False


def _event_error_message(ev: Any) -> str | None:
    if _event_module_tail(ev) != "agent" or _event_type_name(ev) != "Error":
        return None
    message = getattr(ev, "message", None)
    return message if isinstance(message, str) and message else "agent error"
