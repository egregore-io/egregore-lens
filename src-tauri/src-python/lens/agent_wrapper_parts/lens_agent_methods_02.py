@staticmethod
def _wrap_worker_visible_xml(node: Any, text: str) -> tuple[str, str, str] | None:
    stripped = text.strip()
    if not stripped:
        return None
    component_type = str(getattr(node, "type", None) or getattr(node, "componentType", None) or getattr(node, "nodeType", None) or "")
    if component_type in {"internal_thought", "internal_thoughts"}:
        if re.search(r"<internal_thoughts?(?:\s[^>]*)?>", stripped, re.I):
            return stripped, "internal_thought", "internal_thoughts"
        return (
            "<internal_thoughts>\n" + html.escape(stripped) + "\n</internal_thoughts>",
            "internal_thought",
            "internal_thoughts",
        )
    if component_type == "notification":
        if re.search(r"<notification(?:\s[^>]*)?>", stripped, re.I):
            return stripped, "notification", "notification"
        return (
            "<notification>\n" + html.escape(stripped) + "\n</notification>",
            "notification",
            "notification",
        )
    return None

@staticmethod
def _worker_visible_xml_messages_from_turn(turn: Any) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    content = getattr(turn, "content", None)
    if content is None:
        return messages

    def visit(node: Any) -> None:
        if LensAgent._is_worker_visible_xml_component(node):
            rendered = LensAgent._wrap_worker_visible_xml(node, LensAgent._component_text(node))
            if rendered is not None:
                xml_content, render_kind, xml_kind = rendered
                metadata = getattr(node, "metadata", None)
                messages.append({
                    "id": str(getattr(node, "id", None) or f"{getattr(turn, 'id', 'turn')}-xml-{len(messages)}"),
                    "role": "assistant",
                    "content": xml_content,
                    "timestamp": LensAgent._message_turn_created_ms(
                        node,
                        LensAgent._message_turn_created_ms(turn, int(time.time() * 1000)) + len(messages) + 1,
                    ),
                    "metadata": metadata if isinstance(metadata, dict) else {},
                    "chat_kind": "worker_chat",
                    "render_kind": render_kind,
                    "xml_kind": xml_kind,
                })
            return
        if LensAgent._is_non_text_component(node):
            return
        sub_content = getattr(node, "content", None)
        if hasattr(sub_content, "__iter__") and not isinstance(sub_content, str):
            for child in sub_content:
                visit(child)

    for sub in content:
        visit(sub)
    return messages

@staticmethod
def _is_non_text_component(node: Any) -> bool:
    metadata = getattr(node, "metadata", None)
    aux = getattr(metadata, "aux", None) if metadata is not None else None
    if isinstance(aux, dict) and aux.get("scaffold") == "true":
        return True
    component_type = getattr(node, "type", None)
    return isinstance(component_type, str) and component_type in LensAgent._NON_TEXT_COMPONENT_TYPES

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
        return (
            _is_scaffold(node)
            or _is_tool_traffic(node)
            or LensAgent._is_worker_visible_xml_component(node)
        )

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

    argument_values: dict[str, Any] = {}
    argument_sources: dict[str, Any] = {}
    try:
        state = getattr(self._agent, "state", None)
        get_argument_values = getattr(state, "get_argument_values", None)
        if callable(get_argument_values):
            argument_values = dict(get_argument_values())
        argument_sources = dict(getattr(state, "_argument_sources", {}) or {})
    except Exception:
        logger.exception("[context-debug] resolved argument values unavailable")

    bus_messages: list[dict[str, Any]] = []
    try:
        bus = getattr(self._agent, "_bus_engine", None)
        snapshot = getattr(bus, "snapshot", None)
        if callable(snapshot):
            bus_messages = project_bus_messages(snapshot()[-400:], include_payload=False)
    except Exception:
        logger.exception("[context-debug] bus projection unavailable")

    component_projection = self._context_component_projection(ctx)
    return {
        "pact": pact_tree,
        "normalized_pact": normalized_pact,
        "component_projection": component_projection,
        "component_transactions": (
            component_projection.get("component_transactions")
            if isinstance(component_projection, dict)
            else []
        ),
        "overseer": _overseer_from_component_projection(component_projection),
        "provider_request": self._last_wire_request(),
        "provider_request_log": list(self._outbound_ai_request_log),
        "bus_messages": bus_messages,
        "argument_values": _safe_jsonable(argument_values, max_depth=8),
        "argument_sources": _safe_jsonable(argument_sources, max_depth=4),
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

    # The panel UI reads scaffold state from snapshots. Pact owns the
    # durable context boundary, but the live scaffold instances own the
    # freshly mutated state during a turn, so expose those instances here
    # and de-dupe against any scaffold records already found in the tree.
    runtime_scaffold_started_at = time.perf_counter()
    self._expose_runtime_scaffold_state(
        snap,
        include_file_tree=include_file_tree,
    )
    runtime_scaffold_ms = int((time.perf_counter() - runtime_scaffold_started_at) * 1000)

    usage_started_at = time.perf_counter()
    snap["usage"] = self._usage_summary(include_loaded=not fast_usage)
    usage_ms = int((time.perf_counter() - usage_started_at) * 1000)
    snap["provider"] = self._provider
    if include_context_debug:
        try:
            snap["context_debug"] = self._context_debug_snapshot(ctx)
        except Exception:
            logger.exception("[snapshot] context explorer debug snapshot failed")

    pact_tree = None
    tool_projection_started_at = time.perf_counter()
    try:
        pact_tree = self._safe_context_pact(ctx)
        snap["tool_calls"] = tool_calls_from_pact(pact_tree)
    except Exception:
        logger.exception("[snapshot] PACT tool projection failed; tool_calls omitted")
        snap["tool_calls"] = []
    tool_projection_ms = int(
        (time.perf_counter() - tool_projection_started_at) * 1000
    )

    # Full chat-shaped message thread. Frontend reads this each
    # snapshot and reconciles its chat history against it — so the
    # UI sees mid-turn assistant messages (between tool calls) live
    # without needing per-message hooks/events. Snapshots already
    # push at every safe checkpoint; this rides the same channel.
    chat_started_at = time.perf_counter()
    try:
        snap["messages"] = self.chat_messages()
        if not snap["messages"] and isinstance(pact_tree, dict):
            snap["messages"] = _artifact_messages_from_pact(pact_tree)
    except Exception:
        logger.exception("[snapshot] chat_messages failed; messages omitted")
        snap["messages"] = []
    chat_ms = int((time.perf_counter() - chat_started_at) * 1000)
    total_ms = int((time.perf_counter() - snapshot_started_at) * 1000)
    if total_ms > 100:
        logger.info(
            "[boot-timing] snapshot total=%dms serialize=%dms runtime_scaffolds=%dms usage=%dms chat=%dms pact_tools=%dms",
            total_ms,
            serialize_ms,
            runtime_scaffold_ms,
            usage_ms,
            chat_ms,
            tool_projection_ms,
        )
    return snap

def _expose_runtime_scaffold_state(
    self,
    snapshot: dict[str, Any],
    *,
    include_file_tree: bool = True,
) -> None:
    """Add actual mounted scaffold state to a live snapshot.

    This is deliberately a state exposure path, not a replay path: the
    source is each scaffold object's current ``state``.
    """
    from .context_serializer import _serialize_scaffold, _is_scaffold

    seen_ids = {str(s.get("id")) for s in snapshot.get("scaffolds", []) if isinstance(s, dict)}
    seen_types = {str(s.get("type")) for s in snapshot.get("scaffolds", []) if isinstance(s, dict)}
    for sc in self._scaffolds:
        if not _is_scaffold(sc):
            continue
        sid = str(getattr(sc, "id", "") or "")
        scaffold_type = str(getattr(sc, "type", type(sc).__name__) or "")
        if sid and sid in seen_ids:
            continue
        if not sid and scaffold_type and scaffold_type in seen_types:
            continue
        try:
            row = _serialize_scaffold(sc, include_file_tree=include_file_tree)
        except Exception:
            logger.exception("Failed to serialize runtime scaffold %s", sid or scaffold_type)
            continue
        snapshot.setdefault("scaffolds", []).append(row)
        if sid:
            seen_ids.add(sid)
        if scaffold_type:
            seen_types.add(scaffold_type)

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
            "argument_values": {},
            "argument_sources": {},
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

def _context_component_projection(self, ctx: Any) -> dict[str, Any]:
    components: list[dict[str, Any]] = []
    transactions: list[dict[str, Any]] = []
    try:
        get_components = getattr(ctx, "pact_component_projections", None)
        if callable(get_components):
            raw_components = get_components()
            if isinstance(raw_components, list):
                components = _safe_jsonable(raw_components, max_depth=10)
    except Exception:
        logger.exception("[context-explorer] failed to read PACT component projections")

    try:
        get_projection = getattr(ctx, "pact_canonical_projection", None)
        projection = get_projection() if callable(get_projection) else None
        raw_transactions = (
            projection.get("component_transactions")
            if isinstance(projection, dict)
            else None
        )
        if isinstance(raw_transactions, list):
            transactions = [
                dict(item)
                for item in raw_transactions[-200:]
                if isinstance(item, dict)
            ]
    except Exception:
        logger.exception("[context-explorer] failed to read PACT component transactions")

    return {
        "schema": "egregore.pact.live_component_projection.v1",
        "source": "live_pact",
        "components": components,
        "component_transactions": _safe_jsonable(transactions, max_depth=10),
    }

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
    return _artifact_messages_from_pact(pact_tree)

def _extract_pact_turns(self, node: dict[str, Any]) -> list[dict[str, Any]]:
    class _Snapshot:
        pact_tree = node

    return self._message_turns_from_snapshot(_Snapshot())

def _extract_pact_turn_text(self, node: dict[str, Any]) -> str | None:
    if (node.get("componentType") or node.get("nodeType")) == "text_content":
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

    def apply_pending_usage() -> None:
        store = getattr(getattr(self._agent, "state", None), "store", {}) or {}
        input_by_cycle = store.get("pending_input_tokens") or {}
        output_by_cycle = store.get("pending_output_tokens") or {}
        if isinstance(input_by_cycle, dict):
            out["input"] = sum(int(v or 0) for v in input_by_cycle.values())
        if isinstance(output_by_cycle, dict):
            out["output"] = sum(int(v or 0) for v in output_by_cycle.values())
        out["total"] = out["input"] + out["output"]
        out["loaded"] = out["total"]

    try:
        if not include_loaded:
            apply_pending_usage()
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
    except Exception as exc:
        if self._is_mid_turn_provider_projection_error(exc):
            apply_pending_usage()
            logger.debug("usage summary skipped while provider thread has unpaired tools")
        else:
            logger.exception("usage summary failed")

    return out

@staticmethod
def _is_mid_turn_provider_projection_error(exc: Exception) -> bool:
    current: BaseException | None = exc
    while current is not None:
        message = str(current)
        if (
            "Readonly ProviderThread render failed" in message
            or "provider projection refuses to emit" in message
            or "tool call(s) unpaired" in message
        ):
            return True
        current = current.__cause__ or current.__context__
    return False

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
                opaque_reasoning_count = _extract_provider_reasoning_opaque_count(child)
                if opaque_reasoning_count and rid not in self._emitted_response_opaque_reasoning:
                    self._emitted_response_opaque_reasoning.add(rid)
                    try:
                        cb({
                            "delta": "opaque",
                            "channel": "reasoning",
                            "visibility": "opaque",
                        })
                    except Exception:
                        logger.exception("on_token opaque provider reasoning emit failed")
                reasoning = _extract_provider_reasoning_text(child) or ""
                reasoning_already = self._emitted_response_reasoning_chars.get(rid, 0)
                if len(reasoning) > reasoning_already:
                    delta = reasoning[reasoning_already:]
                    self._emitted_response_reasoning_chars[rid] = len(reasoning)
                    try:
                        cb({"delta": delta, "channel": "reasoning"})
                    except Exception:
                        logger.exception("on_token provider reasoning emit failed")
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
    session_id: str | None = None,
    turn_id: str | None = None,
    on_token: Callable[[Any], None] | None = None,
    on_tool_event: Callable[[dict], None] | None = None,
    on_snapshot: Callable[[dict], None] | None = None,
    on_overseer_event: Callable[[dict], None] | None = None,
    on_overseer_step_choice: Callable[[dict], Awaitable[str | None]] | None = None,
    queue_priority: str = "normal",
    queue_source: str = "user",
    queue_kind: str = "message",
    replay_of_turn_id: str | None = None,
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

    Mid-turn user steering is routed through the Egregore session queue by
    the Lens session runner. `Context.queue_injection(...)` remains a
    lower-level scaffold/auxiliary notification primitive, not the normal
    chat transport.
    """
    # Tool/snapshot UI is now driven from agent.events(...). The hook
    # bridge can stay registered globally, but leaving these per-turn
    # callbacks unset prevents duplicate tool chips.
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
            attempt_had_agent_event = False
            provider_requests_before = self._provider_request_count
            outbound_requests_before = self._outbound_ai_request_count
            try:
                agent_error: str | None = None
                async with self._agent.session(session_id=session_id) as session:
                    stream = session.send(
                        content,
                        mode=event_mode,
                        verbose=True,
                        _queue_priority=queue_priority,
                        _queue_source=queue_source,
                        _queue_kind=queue_kind,
                        _replay_of_turn_id=replay_of_turn_id,
                    )
                    if not hasattr(stream, "__aiter__"):
                        raise TypeError(
                            f"agent.session(...).send(...) returned non-async-iterable {type(stream).__name__}"
                        )
                    async for ev in stream:
                        attempt_had_agent_event = True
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
                        if _event_interrupted(ev):
                            raise asyncio.CancelledError()

                if agent_error:
                    raise RuntimeError(agent_error)
                parts.extend(attempt_parts)
                return "".join(parts)
            except Exception as exc:
                attempt_sent_provider_request = (
                    self._provider_request_count > provider_requests_before
                    or self._outbound_ai_request_count > outbound_requests_before
                )
                if (
                    attempt >= LENS_SEND_MAX_ATTEMPTS
                    or attempt_had_visible_output
                    or attempt_had_agent_event
                    or attempt_sent_provider_request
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
    "token_budget",
    "reasoning",
    "reasoning_effort",
    "api_call_delay",
    "auxiliaries",
    "overseer_concurrency",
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
        "token_budget": getattr(cfg, "token_budget", None),
        "reasoning": cfg.reasoning,
        "reasoning_effort": getattr(cfg, "reasoning_effort", "auto"),
        "api_call_delay": cfg.api_call_delay,
        "auxiliaries": dict(self._auxiliary_profile_refs),
        "overseer_concurrency": getattr(cfg, "overseer_concurrency", "concurrent"),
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
      {history_path}                 written by egregore under the Lens session root

    Returns the meta dict that was written (callers usually want the
    title / updated_at fields back).
    """
    session_dir.mkdir(parents=True, exist_ok=True)

    # Bind storage to the Lens session directory name before touching
    # agent.history. Draft agents may be created before a durable Lens
    # session id exists, so save is the last safe rebinding point.
    session_id = session_dir.name
    self._agent.session_id = session_id
    self._agent.session_storage_root = session_dir.parent
    bind_pact_storage = getattr(getattr(self._agent, "_context", None), "configure_session_storage", None)
    if callable(bind_pact_storage):
        bind_pact_storage(
            session_storage_root=session_dir.parent,
            session_id=session_id,
        )
    existing_history = getattr(self._agent, "_context_history", None)
    if existing_history is not None:
        if getattr(existing_history, "id", None) != session_id:
            set_history_identity = getattr(existing_history, "_set_history_identity", None)
            if callable(set_history_identity):
                set_history_identity(session_id, None)
            else:
                setattr(existing_history, "id", session_id)
                if hasattr(existing_history, "parent_id"):
                    setattr(existing_history, "parent_id", None)
        existing_history.storage_root = session_dir.parent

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
        meta["chat_head"] = {
            "message_count": message_count,
            "head_message_id": head_message.get("id"),
            "head_message_role": head_message.get("role"),
        }
        pact_cycle_meta = _pact_cycle_meta(session_dir)
        if pact_cycle_meta:
            meta.update(pact_cycle_meta)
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

    meta_path.write_text(json.dumps(_safe_jsonable(meta, max_depth=10), indent=2))
    logger.info("[session] saved %s (history=%s)", meta_path, history_path)
    return meta

