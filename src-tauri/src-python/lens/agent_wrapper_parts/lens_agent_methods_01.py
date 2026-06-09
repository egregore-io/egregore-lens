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

    def lens_auxiliary_lifecycle(payload: dict) -> None:
        cb = self._overseer_event_cb
        if cb is None:
            return
        current_trigger_id = getattr(
            self._agent,
            "_lens_overseer_current_trigger_id",
            None,
        )
        event_payload = dict(payload)
        if current_trigger_id:
            event_payload.setdefault("trigger_id", current_trigger_id)
        event_payload.setdefault("auxiliary_kind", "overseer")
        event_payload.setdefault("timestamp_ms", int(time.time() * 1000))
        try:
            cb(event_payload)
        except Exception:
            logger.exception("[overseer-ui] lifecycle event emit failed")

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
            setattr(self._agent, "_lens_overseer_current_trigger_id", trigger_id)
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
        finally:
            try:
                setattr(self._agent, "_lens_overseer_current_trigger_id", None)
            except Exception:
                pass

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
        if result is not None and self._snapshot_cb is not None:
            try:
                self._snapshot_cb(self.snapshot(include_file_tree=False))
            except Exception:
                logger.exception("[overseer-ui] completion snapshot emit failed")
        logger.info(
            "[overseer-ui] wake %s kind=%s duration_ms=%d summary=%s",
            phase,
            kind,
            duration_ms,
            summary,
        )
        return result

    setattr(self._agent, "wake_overseer", lens_wake_overseer)
    setattr(self._agent, "_lens_auxiliary_lifecycle_cb", lens_auxiliary_lifecycle)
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
    if metrics:
        logger.warning(
            "[outbound-ai-requests] payload count=%d turn=%s model=%s "
            "body_bytes=%s visible_chars=%s tokens_estimate=%s messages=%s",
            self._outbound_ai_request_count,
            (turn_id or "-")[:8],
            metrics.get("model") or "-",
            metrics.get("request_body_bytes"),
            metrics.get("request_visible_chars"),
            metrics.get("request_tokens_estimate"),
            metrics.get("request_message_count"),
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
                params = _safe_jsonable(getattr(ctx, "tool_params", {}) or {})
                rendered_result = _render_result_for_ui(raw_result)
                cb({
                    "phase": "end",
                    "name": _recover_tool_name_for_ui(
                        getattr(ctx, "tool_name", "?"),
                        params,
                        rendered_result,
                    ),
                    "params": params,
                    # Show the LLM's view of the result, not the raw
                    # Pydantic model dump. For XMLComponent results
                    # (ScaffoldResult, ToolResult), this is the
                    # rendered XML — the same string the model sees in
                    # the next prompt. Falls back to the JSON dump for
                    # results that don't render to a string.
                    "result": rendered_result,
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

    from egregore.core.context_scaffolds import get_scaffold_operations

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
        if not notes and note_id.startswith("internal-notes-"):
            scaffold.state.content = content
            try:
                scaffold.state.token_count = scaffold._count_tokens(content)
            except Exception:
                scaffold.state.token_count = max(1, len(content) // 4)
            return {
                "ok": True,
                "result": {
                    "success": True,
                    "message": f"Updated note {note_id}",
                },
            }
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
    if scaffold_type == "internal_notes" and operation == "remove":
        note_id = str(params.get("id") or "").strip()
        if not note_id:
            raise ValueError("internal_notes.remove requires id")
        content = str(getattr(scaffold.state, "content", "") or "")
        if note_id.startswith("internal-notes-") and content:
            scaffold.state.content = ""
            scaffold.state.token_count = 0
            return {
                "ok": True,
                "result": {
                    "success": True,
                    "message": f"Removed note {note_id}",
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
    """Ensure the agent has persisted trace checkpoints loaded.

    Branch/edit rewinding is backed by transaction trace boundaries. Lens
    asks Egregore to load the session's trace head/current PACT path; old
    snapshot stacks are not a supported fallback.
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
    history = self._agent.history
    current_count = len(getattr(history, "trace_checkpoints", []) or [])
    if current_count > 0:
        return True
    if not history_path or not Path(history_path).exists():
        logger.warning(
            "[rewind] cannot load trace history for %s; history_path missing: %r",
            session_dir.name,
            history_path,
        )
        return False

    logger.info(
        "[rewind] loading trace history for %s (current=%s path=%s)",
        session_dir.name,
        current_count,
        history_path,
    )
    ok = history.load_history(history_path)
    logger.info(
        "[rewind] trace history load for %s returned %s (trace_checkpoints=%s)",
        session_dir.name,
        ok,
        len(getattr(history, "trace_checkpoints", []) or []),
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
def _message_turn_created_ms(node: Any, fallback: int) -> int:
    ns = LensAgent._message_turn_created_ns(node)
    return ns // 1_000_000 if ns > 0 else fallback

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
    if (node.get("componentType") or node.get("nodeType")) == "^ah":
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
        node_type = child.get("componentType") or child.get("nodeType")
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
        new_history.trace_checkpoints = list(getattr(old_history, "trace_checkpoints", []) or [])
        new_history._trace_checkpoints_by_id = {
            getattr(trace, "id", ""): trace
            for trace in new_history.trace_checkpoints
            if getattr(trace, "id", None)
        }
        if hasattr(old_history, "_node_birth_index"):
            new_history._node_birth_index = dict(getattr(old_history, "_node_birth_index", {}) or {})
        new_history.execution_groups = dict(getattr(old_history, "execution_groups", {}) or {})
        new_history.groups_by_trace = dict(getattr(old_history, "groups_by_trace", {}) or {})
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
            worker_visible_xml = self._worker_visible_xml_messages_from_turn(turn)
            if not text and not worker_visible_xml:
                logger.warning("[chat_messages] turn[%d] role=%s extracted EMPTY text — content type=%s",
                               i, role, type(getattr(turn, "content", None)).__name__)
                continue
            # Use the message_turn's PACT id so the frontend can
            # dedup across snapshot pushes. Fallback to position-
            # based id only when no PACT id available (shouldn't
            # happen in practice).
            turn_id = str(getattr(turn, "id", None) or f"turn-{i}")
            base_timestamp = LensAgent._message_turn_created_ms(
                turn,
                int(time.time() * 1000) + i,
            )
            if text:
                out.append({
                    "id": turn_id,
                    "role": role,
                    "content": text,
                    "timestamp": base_timestamp,
                })
            for xml_index, message in enumerate(worker_visible_xml):
                message.setdefault("timestamp", base_timestamp + xml_index + 1)
                out.append(message)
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
_WORKER_VISIBLE_XML_COMPONENT_TYPES: set[str] = {
    "internal_thought",
    "internal_thoughts",
    "notification",
}

@staticmethod
def _is_worker_visible_xml_component(node: Any) -> bool:
    component_type = getattr(node, "type", None)
    if isinstance(component_type, str) and component_type in LensAgent._WORKER_VISIBLE_XML_COMPONENT_TYPES:
        return True
    node_type = getattr(node, "componentType", None) or getattr(node, "nodeType", None)
    if isinstance(node_type, str) and node_type in LensAgent._WORKER_VISIBLE_XML_COMPONENT_TYPES:
        return True
    metadata = getattr(node, "metadata", None)
    for attr in ("kind", "type"):
        value = getattr(metadata, attr, None)
        if isinstance(value, str) and value in LensAgent._WORKER_VISIBLE_XML_COMPONENT_TYPES:
            return True
    return False

@staticmethod
def _component_text(node: Any) -> str:
    content = getattr(node, "content", None)
    if isinstance(content, str) and content:
        return content
    if hasattr(content, "__iter__"):
        for child in content:
            found = LensAgent._component_text(child)
            if found:
                return found
    return ""

