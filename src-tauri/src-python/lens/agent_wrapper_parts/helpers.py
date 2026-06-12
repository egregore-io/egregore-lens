"""LensAgent helper functions loaded into lens.agent_wrapper globals."""

from __future__ import annotations

import contextvars
import functools
import json
import logging
import math
import os
import time
from dataclasses import asdict, is_dataclass
from typing import Any, Callable
from urllib.parse import urlparse


logger = logging.getLogger(__name__)


def _auxiliaries_enabled() -> bool:
    return os.environ.get("LENS_ENABLE_AUXILIARIES", "").lower() in {
        "1",
        "true",
        "yes",
        "on",
    }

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
    if not refs or not _auxiliaries_enabled():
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
        concurrency = getattr(overseer_profile, "concurrency", None)
        if concurrency:
            settings["overseer_concurrency"] = concurrency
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
    "opencode.ai",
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


def _normalize_pact_tree(pact_tree: Any) -> dict[str, Any] | None:
    """Return Egregore's native-normalized PACT DOM shape for Context Explorer.

    The normalized form is a node table plus blob refs, not a recursive tree.
    This is the first step toward storing one structural PACT per session and
    revisions as mutations instead of repeatedly persisting huge full-tree JSON.
    """
    if pact_tree is None:
        return None
    try:
        from pactree.normalizer import (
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


def _extract_provider_reasoning_text(response: Any) -> str:
    """Pull provider-surfaced reasoning text from canonical response content.

    ``ReasoningContent`` is the provider-boundary contract. The legacy
    metadata ``surface``/``provider_echo`` maps remain as compatibility inputs,
    but worker-facing ``internal_thought`` fields are a different contract.
    """

    def _as_dict(value: Any) -> dict[str, Any]:
        if isinstance(value, dict):
            return value
        if hasattr(value, "model_dump"):
            try:
                dumped = value.model_dump()
                return dumped if isinstance(dumped, dict) else {}
            except Exception:
                return {}
        if hasattr(value, "dict"):
            try:
                dumped = value.dict()
                return dumped if isinstance(dumped, dict) else {}
            except Exception:
                return {}
        return {}

    def _block_type(block: Any) -> str:
        if isinstance(block, dict):
            return str(block.get("type") or block.get("componentType") or block.get("nodeType") or "")
        return str(getattr(block, "type", None) or getattr(block, "componentType", None) or getattr(block, "nodeType", None) or "")

    def _block_field(block: Any, key: str) -> Any:
        if isinstance(block, dict):
            return block.get(key)
        return getattr(block, key, None)

    parts: list[str] = []
    content = getattr(response, "content", None)
    if isinstance(content, list):
        for block in content:
            if _block_type(block) != "reasoning_content":
                continue
            visibility = str(_block_field(block, "visibility") or "displayable")
            if visibility == "opaque":
                continue
            text = _block_field(block, "content")
            if isinstance(text, str) and text:
                parts.append(text)

    metadata = _as_dict(getattr(response, "metadata", None))
    if parts or not metadata:
        return "\n".join(parts)

    surfaces: list[dict[str, Any]] = []
    for key in ("surface", "provider_echo"):
        surface = metadata.get(key)
        if isinstance(surface, dict):
            surfaces.append(surface)
    surfaces.append(metadata)

    reasoning_keys = {
        "reasoning",
        "reasoning_content",
        "thinking",
        "thinking_content",
        "thought",
        "thought_content",
    }
    seen: set[int] = set()
    for surface in surfaces:
        ident = id(surface)
        if ident in seen:
            continue
        seen.add(ident)
        for raw_key, value in surface.items():
            key = str(raw_key).replace("-", "_").lower()
            if key not in reasoning_keys:
                continue
            if isinstance(value, str) and value:
                parts.append(value)
            elif isinstance(value, list):
                parts.extend(item for item in value if isinstance(item, str) and item)
    return "\n".join(parts)


def _extract_provider_reasoning_opaque_count(response: Any) -> int:
    """Count opaque provider reasoning blocks without exposing their payload."""

    def _block_type(block: Any) -> str:
        if isinstance(block, dict):
            return str(block.get("type") or block.get("componentType") or block.get("nodeType") or "")
        return str(getattr(block, "type", None) or getattr(block, "componentType", None) or getattr(block, "nodeType", None) or "")

    def _block_field(block: Any, key: str) -> Any:
        if isinstance(block, dict):
            return block.get(key)
        return getattr(block, key, None)

    count = 0
    content = getattr(response, "content", None)
    if isinstance(content, list):
        for block in content:
            if _block_type(block) != "reasoning_content":
                continue
            visibility = str(_block_field(block, "visibility") or "displayable")
            if visibility == "opaque":
                count += 1
    return count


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


def _recover_tool_name_for_ui(tool_name: Any, params: Any, rendered_result: Any) -> str:
    """Recover scaffold operation names from result envelopes when the
    upstream event only says ``tool``.

    Egregore can emit a structural provider lifecycle event before Lens sees
    the concrete scaffold operation. The UI should display the scaffold name
    whenever the returned payload proves it, otherwise we get phantom
    ``tool`` rows for things like internal notes.
    """

    name = str(tool_name or "").strip()
    normalized = name.replace(".", "_").lower()
    if normalized and normalized not in {"?", "tool"}:
        return name

    text = rendered_result if isinstance(rendered_result, str) else ""
    if text:
        try:
            import re as _re

            match = _re.search(r'\btool_name=["\']([^"\']+)["\']', text, _re.I)
            if match:
                return match.group(1)
            scaffold_type = _re.search(r'\bscaffold_type=["\']([^"\']+)["\']', text, _re.I)
            if scaffold_type and scaffold_type.group(1) == "internal_notes":
                return "internal_notes_append"
        except Exception:
            pass

    content = None
    if isinstance(params, dict):
        raw_content = params.get("content")
        if isinstance(raw_content, str) and raw_content.strip():
            content = raw_content
    if content and isinstance(text, str) and "Added to notes" in text:
        return "internal_notes_append"
    return name or "tool"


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
        case "call" | "acall":
            return "acall"
        # "events" is the consumption surface, not a mode; astream IS the
        # events surface with live chunks (streamchunk-cutover directive).
        case "stream" | "astream" | "events":
            return "astream"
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
    # Typed facts carry flat identity fields; older events stashed them in
    # metadata. Flat wins.
    metadata = _event_metadata(ev)
    for key in ("tool_call_id", "execution_id", "agent_id", "session_id"):
        value = getattr(ev, key, None)
        if value in (None, ""):
            value = metadata.get(key)
        if value not in (None, ""):
            payload[key] = str(value)
    direct_call_id = getattr(ev, "call_id", None)
    if direct_call_id not in (None, ""):
        payload["tool_call_id"] = str(direct_call_id)

    task_id = getattr(ev, "task_id", None)
    if task_id in (None, ""):
        task_id = metadata.get("task_id")
    if task_id not in (None, ""):
        payload["tool_task_id"] = str(task_id)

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
    on_chunk: Callable[[dict[str, Any]], None] | None,
    on_tool_event: Callable[[dict], None] | None,
    agent: Any = None,
) -> None:
    """Bridge typed Egregore events back into Lens' current UI event sinks."""
    event_name = _event_type_name(ev)

    if event_name == "StreamChunk" and _event_module_tail(ev) == "delta":
        # streamchunk-cutover directive: forward the typed chunk AS-IS —
        # field names ARE the schema (component_id/delta/channel/done,
        # channel names verbatim: "text"/"reasoning"/"tool_args"). No
        # renames, no display_ref/pending_ref/chunk_msg_id synthesis.
        # component_id IS the committed tree node id (replace key).
        delta = getattr(ev, "delta", None)
        channel = str(getattr(ev, "channel", "") or "")
        if channel == "text" and isinstance(delta, str) and delta:
            parts.append(delta)
        if on_chunk is not None:
            chunk: dict[str, Any] = {
                "component_id": getattr(ev, "component_id", None),
                "delta": delta if isinstance(delta, str) else "",
                "channel": channel,
                "done": bool(getattr(ev, "done", False)),
            }
            for field in ("tool_call_id", "function_name", "arguments_delta"):
                value = getattr(ev, field, None)
                if value is not None:
                    chunk[field] = value
            on_chunk(chunk)
        return

    if event_name in {"ContentChunk", "StreamDeltaEvent"}:
        # Boundary text. The committed assistant message is the paint path
        # for these (acall + post-flush astream); they only feed the final
        # reply fallback — never the live delta stream.
        text = getattr(ev, "text", None)
        if isinstance(text, str) and text:
            metadata = getattr(ev, "metadata", None)
            channel = metadata.get("channel") if isinstance(metadata, dict) else None
            source = metadata.get("source") if isinstance(metadata, dict) else None
            from lens.protocol import CHANNEL_INTERNAL_THOUGHT, CHANNEL_REASONING

            if (
                source != "provider_response"
                and str(channel or "") not in {CHANNEL_INTERNAL_THOUGHT, CHANNEL_REASONING}
            ):
                parts.append(text)
        return

    if on_tool_event is None:
        return
    payload = _tool_payload_from_event(ev, agent=agent)
    if payload is not None:
        on_tool_event(payload)


_TOOL_CALL_CHIP_PHASES = {
    "CallStarted": "start",
    "CallCompleted": "end",
    "CallFailed": "error",
    "CallRejected": "error",
    "TaskFailed": "error",
}


def _dereference_result(agent: Any, result_id: Any) -> Any:
    """Resolve a fact's result_id against the pact and render it for the UI.

    Facts carry references; the bridge is the frontend's appspace access
    point, so the dereference happens here. result_id is a local component
    id — pact selectors accept `#<local>` directly (committed ids are
    `<scope>:<local>`). Returns None when the node isn't resolvable yet;
    the payload then ships reference-only and the chip falls back.
    """
    if not result_id or agent is None:
        return None
    try:
        context = getattr(agent, "context", None)
        if context is None:
            return None
        wanted = str(result_id)
        # Committed ids are "<scope>:<local>"; facts carry the local id and
        # the id selector only matches the scoped form — try direct first
        # (already-scoped callers), then match on the local part.
        nodes = context.select(f"#{wanted}") or []
        if not nodes:
            local = wanted.rsplit(":", 1)[-1]
            nodes = [
                node
                for node in (context.select("*") or [])
                if str(getattr(node, "id", "")).rsplit(":", 1)[-1] == local
            ]
        for node in nodes:
            return _render_result_for_ui(node)
    except Exception:
        logger.debug("[tool-event] result_id dereference failed", exc_info=True)
    return None


_PENDING_RESULT_REFS_ATTR = "_lens_pending_result_refs"
_PENDING_RESULT_REFS_CAP = 256


def _pending_result_store(agent: Any) -> dict[str, dict[str, Any]] | None:
    """Per-agent ledger of end payloads that shipped reference-only.

    CallCompleted/OpComplete fire mid-hop, before results integrate into
    the tree, so the dereference can miss (proposal:
    lens-proposal-tool-result-commit-fact.md). The miss parks here; the
    post-commit ResultCommitted fact pops it and ships a supplemental end
    payload carrying the rendered result.
    """
    if agent is None:
        return None
    store = getattr(agent, _PENDING_RESULT_REFS_ATTR, None)
    if isinstance(store, dict):
        return store
    store = {}
    try:
        object.__setattr__(agent, _PENDING_RESULT_REFS_ATTR, store)
    except Exception:
        return None
    return store


def _pending_result_key(tool_call_id: Any, result_id: Any) -> str | None:
    if tool_call_id:
        return f"call:{tool_call_id}"
    if result_id:
        # CallCompleted carries the raw local id; ResultCommitted carries the
        # canonical tree-prefixed form — key on the local tail so they meet.
        return f"result:{str(result_id).rsplit(':', 1)[-1]}"
    return None


def _park_unresolved_result(agent: Any, ev: Any, payload: dict[str, Any]) -> None:
    store = _pending_result_store(agent)
    if store is None:
        return
    key = _pending_result_key(
        getattr(ev, "tool_call_id", None), payload.get("result_id")
    )
    if key is None:
        return
    while len(store) >= _PENDING_RESULT_REFS_CAP:
        store.pop(next(iter(store)), None)
    store[key] = {"name": payload.get("name"), "params": payload.get("params") or {}}


def _take_unresolved_result(agent: Any, ev: Any) -> dict[str, Any] | None:
    store = _pending_result_store(agent)
    if not store:
        return None
    key = _pending_result_key(
        getattr(ev, "tool_call_id", None), getattr(ev, "result_id", None)
    )
    if key is None:
        return None
    return store.pop(key, None)


def _tool_payload_from_event(ev: Any, *, agent: Any = None) -> dict[str, Any] | None:
    module_tail = _event_module_tail(ev)
    name = _event_type_name(ev)

    # Typed-fact events API: the class IS the fact (one dataclass per
    # happening, no hook-converted wrappers, no dedup needed). tool.Call*
    # drive chip phases per attempt; TaskFailed is the terminal task error;
    # scaffold.OpComplete carries the op result BY REFERENCE (result_id) —
    # the chip body hydrates from pact. Task lifecycle/output facts feed the
    # task panel via the bus channels, not chat chips.
    if module_tail == "stream" and name == "ToolDetected":
        payload: dict[str, Any] = {
            "phase": "start",
            "name": str(getattr(ev, "tool_name", None) or "?"),
            "params": {},
            "event_class": name,
        }
        _copy_tool_event_identity(ev, payload)
        return payload

    if module_tail == "scaffold" and name == "OpComplete":
        success = getattr(ev, "success", True) is not False
        payload = {
            "phase": "end" if success else "error",
            "name": str(getattr(ev, "operation", None) or "?"),
            "params": {},
            "ok": success,
            "result_id": getattr(ev, "result_id", None),
            "scaffold_type": getattr(ev, "scaffold_type", None),
            "event_class": name,
        }
        if success:
            rendered = _dereference_result(agent, payload["result_id"])
            if rendered is not None:
                payload["result"] = rendered
            else:
                _park_unresolved_result(agent, ev, payload)
        else:
            payload["error"] = str(
                getattr(ev, "error_message", None) or "scaffold op failed"
            )
        _copy_tool_event_identity(ev, payload)
        return payload

    if module_tail != "tool":
        return None

    if name == "ResultCommitted":
        # Post-commit fact (lens-proposal-tool-result-commit-fact.md): its
        # result_id is the CANONICAL tree-prefixed id and is selectable NOW.
        # Only ends that shipped reference-only need a supplemental payload —
        # everything else already painted; the frontend folds repeated ends
        # into the same chip by tool_call_id.
        pending = _take_unresolved_result(agent, ev)
        if pending is None:
            return None
        rendered = _dereference_result(agent, getattr(ev, "result_id", None))
        if rendered is None:
            return None
        payload = {
            "phase": "end",
            "name": str(
                getattr(ev, "tool_name", None) or pending.get("name") or "?"
            ),
            "params": pending.get("params") or {},
            "ok": getattr(ev, "success", True) is not False,
            "result_id": getattr(ev, "result_id", None),
            "result": rendered,
            "event_class": name,
        }
        _copy_tool_event_identity(ev, payload)
        return payload

    phase = _TOOL_CALL_CHIP_PHASES.get(name)
    if phase is None:
        return None

    raw_params = getattr(ev, "parameters", None)
    sequence = _event_sequence(ev)
    payload = {
        "phase": phase,
        "name": str(getattr(ev, "tool_name", None) or getattr(ev, "operation_name", None) or "?"),
        "params": _safe_jsonable(raw_params if isinstance(raw_params, dict) else {}),
        "event_class": name,
    }
    if phase == "end":
        payload["ok"] = getattr(ev, "success", True) is not False
        payload["result_id"] = getattr(ev, "result_id", None)
        rendered = _dereference_result(agent, payload["result_id"])
        if rendered is not None:
            payload["result"] = rendered
        else:
            _park_unresolved_result(agent, ev, payload)
    if phase == "error":
        payload["ok"] = False
        payload["error"] = str(
            getattr(ev, "error_message", None)
            or getattr(ev, "error", None)
            or "tool error"
        )
    if sequence is not None:
        payload["sequence"] = sequence
    _copy_tool_event_identity(ev, payload)
    return payload


# Stream text deltas count as visible output (they decide whether a failed
# attempt may retry) but must never trigger a context snapshot: the text
# already reaches the UI through assistant_delta events, and serializing the
# whole context per token made every streamed turn ship hundreds of snapshots.
_STREAM_TEXT_EVENT_NAMES = frozenset(
    {"ContentChunk", "StreamDeltaEvent", "StreamChunk"}
)


def _event_updates_visible_state(ev: Any) -> bool:
    # Typed-fact vocabulary only: the hook-converted wrapper events are gone.
    module_tail = _event_module_tail(ev)
    name = _event_type_name(ev)
    if module_tail == "stream" and name in {"ContentChunk", "ToolDetected"}:
        return True
    if module_tail == "delta" and name == "StreamChunk":
        return True
    if module_tail == "tool" and name in {
        "CallStarted",
        "CallCompleted",
        "CallFailed",
        "CallRejected",
        "TaskCompleted",
        "TaskFailed",
    }:
        return True
    if module_tail == "scaffold" and name == "OpComplete":
        return True
    if module_tail == "context" and name in {"Updated", "Dispatched"}:
        return True
    return False


def _event_error_message(ev: Any) -> str | None:
    if _event_module_tail(ev) != "agent" or _event_type_name(ev) != "Error":
        return None
    message = getattr(ev, "message", None)
    return message if isinstance(message, str) and message else "agent error"


def _event_interrupted(ev: Any) -> bool:
    if _event_module_tail(ev) != "agent" or _event_type_name(ev) != "Done":
        return False
    return bool(getattr(ev, "interrupted", False))
