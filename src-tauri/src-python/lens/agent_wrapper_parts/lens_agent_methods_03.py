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

    instructions_override: explicit instructions string from the resolved
    profile/session markdown.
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
        session_id=session_dir.name,
        session_storage_root=session_dir.parent,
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

    # Fast path: the Egregore transaction trace head/current-PACT artifact is
    # the only normal restore path. Old checkpoint/snapshot artifacts must
    # fail at the Egregore boundary instead of being silently adapted here.
    history = wrapper._agent.history
    logger.info("[hydrate] start agent_id=%s scaffolds=%s",
                wrapper._agent.agent_id, [getattr(s, 'type', '?') for s in scaffolds])
    history_started_at = time.perf_counter()
    applied_trace_head = False
    history_path = _resolve_transaction_history_path(session_dir, meta)
    if history_path:
        try:
            logger.info("[hydrate] loading transaction trace history: %s", history_path)
            applied_trace_head = bool(history.load_history(history_path))
            logger.info("[hydrate] transaction trace history returned %s", applied_trace_head)
        except Exception:
            logger.exception("[hydrate] transaction trace history raised")
            applied_trace_head = False
    else:
        logger.warning(
            "[hydrate] transaction history missing for session=%s meta_history_path=%r",
            session_dir.name,
            meta.get("history_path"),
        )
    if applied_trace_head:
        logger.info("[hydrate] transaction trace history applied successfully")
    elif (session_dir / "pact" / "session.pact").exists():
        raise RuntimeError(
            f"failed to bind canonical Pact history for session {session_dir.name}"
        )

    # Walk the rebuilt context tree and report what we got. Any mismatch
    # between the loaded trace head/current PACT and ctx.content tells us
    # where hydration broke.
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
