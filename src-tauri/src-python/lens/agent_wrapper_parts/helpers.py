"""LensAgent helper functions loaded into lens.agent_wrapper globals."""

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
