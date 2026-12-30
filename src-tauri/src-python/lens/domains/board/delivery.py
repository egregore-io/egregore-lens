"""Outgoing notification delivery and live runtime-fact queries via lens.nexus.

Only rendered notifications leave Lens through ``lens.nexus``; Nexus has no item,
project, or role model. Runtime facts fail closed (``fresh=False``) when Nexus is
unreachable or stale.
"""
from __future__ import annotations

import asyncio
import logging
import threading
from typing import Any

logger = logging.getLogger(__name__)

_HOST_LOOP_LOCK = threading.Lock()
_HOST_LOOP: asyncio.AbstractEventLoop | None = None
_HOST_APP_HANDLE: Any = None


def set_host_async_loop(loop: asyncio.AbstractEventLoop | None) -> None:
    """Register the host process's long-lived asyncio event loop for worker-thread dispatches."""
    global _HOST_LOOP
    with _HOST_LOOP_LOCK:
        _HOST_LOOP = loop


def set_host_app_handle(app_handle: Any) -> None:
    """Register the Electron host bridge handle for background scheduler board deliveries."""
    global _HOST_APP_HANDLE
    with _HOST_LOOP_LOCK:
        _HOST_APP_HANDLE = app_handle


def get_host_app_handle() -> Any:
    """Return the registered host bridge handle, or None if unavailable."""
    with _HOST_LOOP_LOCK:
        return _HOST_APP_HANDLE


def get_host_async_loop() -> asyncio.AbstractEventLoop | None:
    """Return the registered live host event loop, or None if unavailable/closed."""
    with _HOST_LOOP_LOCK:
        loop = _HOST_LOOP
    if loop is not None and (loop.is_closed() or not loop.is_running()):
        return None
    return loop


def _run_coro(coro: Any, *, timeout: float = 15.0) -> Any:
    """Run an async coroutine from synchronous code, reusing the host event loop when available.

    Routing worker-thread calls onto the host's long-lived asyncio loop via
    ``run_coroutine_threadsafe`` avoids spawning ephemeral ``asyncio.run()`` loops
    every scheduler tick (which previously leaked ``httpx.AsyncClient`` sockets in
    ``NexusBackend._http_pool`` and raced ``ScopedAuth._pending`` across loops).
    """
    try:
        running = asyncio.get_running_loop()
    except RuntimeError:
        running = None

    if running is None:
        host_loop = get_host_async_loop()
        if host_loop is not None:
            future = asyncio.run_coroutine_threadsafe(coro, host_loop)
            try:
                return future.result(timeout=timeout)
            except BaseException:
                future.cancel()
                raise
        return asyncio.run(coro)

    # Called synchronously while already inside a running event loop: avoid deadlocking
    # that loop by running in a helper thread with its own loop.
    import concurrent.futures

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result(timeout=timeout)


run_async = _run_coro


async def _resolve_agent_id_by_name(app_handle: Any, recipient: str) -> tuple[str | None, str | None]:
    """Look up a member's durable ``agentId`` and display ``name`` through Electron main's
    narrow board notice host (backed by ``Agent.list`` on the shared Nexus SDK connection)."""
    handle = app_handle if app_handle is not None else get_host_app_handle()
    board_notice = getattr(handle, "board_notice", None)
    if not callable(board_notice):
        return None, None
    target = recipient.strip()
    if not target:
        return None, None
    try:
        data = await board_notice("resolveRecipient", {"recipient": target})
        if not isinstance(data, dict):
            return None, None
        aid = str(data.get("agentId") or "").strip()
        name = str(data.get("name") or "").strip()
        if aid:
            return aid, name or None
    except Exception as exc:  # noqa: BLE001
        logger.debug("resolve_agent_id_by_name failed: %s", exc)
    return None, None


async def deliver_via_lens_nexus_async(
    app_handle: Any,
    recipient_id: str,
    body: str,
    *,
    priority: str = "normal",
    idempotency_key: str,
    gateway_url: str | None = None,
) -> str:
    """Deliver one rendered notification through Electron main's narrow board notice host
    (backed by ``Message.notifyBoard`` on the shared Nexus SDK connection with fixed
    ``source="lens.action-board"``), never under the human operator's DM identity."""
    handle = app_handle if app_handle is not None else get_host_app_handle()
    board_notice = getattr(handle, "board_notice", None)
    if not callable(board_notice):
        raise RuntimeError("board notice host is unavailable; refusing to fall back to operator DM")

    target = recipient_id.strip()
    agent_id: str | None = target if target.startswith("a_") else None
    if agent_id is None:
        resolved_id, _resolved_name = await _resolve_agent_id_by_name(handle, target)
        agent_id = resolved_id
    if not agent_id:
        raise RuntimeError(
            f"cannot resolve Nexus agentId for {target!r}; refusing to fall back to operator DM"
        )

    payload: dict[str, Any] = {
        "agentId": agent_id,
        "body": body,
        "idempotencyKey": idempotency_key,
    }
    if gateway_url:
        payload["expectedGatewayUrl"] = gateway_url

    data = await board_notice("deliverNotice", payload)
    if not isinstance(data, dict):
        raise RuntimeError("board notice delivery returned an invalid result")
    status = str(data.get("status") or "")
    if status != "accepted":
        raise RuntimeError(f"board notice refused ({status}): {data.get('reason') or 'unknown'}")
    return str(data.get("messageId") or idempotency_key)


def make_nexus_sender(app_handle: Any, *, gateway_url: str | None = None):
    """Build a synchronous sender callback compatible with hooks.flush_due_intents / evaluate_reminders."""
    def _send(recipient_id: str, body: str, *, priority: str, idempotency_key: str) -> str:
        return str(
            _run_coro(
                deliver_via_lens_nexus_async(
                    app_handle,
                    recipient_id,
                    body,
                    priority=priority,
                    idempotency_key=idempotency_key,
                    gateway_url=gateway_url,
                )
            )
        )

    return _send


async def collect_nexus_runtime_facts_async(app_handle: Any) -> dict[str, dict[str, Any]]:
    """Query fresh runtime facts (presence, active turn, running subagents) from lens.nexus.
    Returns empty dict (fail-closed: no agent is considered idle) if Nexus is unreachable."""
    from lens.runtime.command import dispatch

    facts: dict[str, dict[str, Any]] = {}
    try:
        res = await dispatch("nexus.members", {}, app_handle)
        data = res.model_dump(by_alias=True) if hasattr(res, "model_dump") else (res if isinstance(res, dict) else {})
        members = data.get("members") if isinstance(data, dict) else []
        if not isinstance(members, list):
            return facts
        for member in members:
            if not isinstance(member, dict):
                continue
            aid = str(member.get("agentId") or member.get("id") or member.get("name") or "").strip()
            if not aid:
                continue
            presence = str(member.get("presence") or "").lower()
            subagents = member.get("subagents") if isinstance(member.get("subagents"), list) else []
            live_subagents = sum(1 for s in subagents if isinstance(s, dict) and s.get("live") is True)
            bg_tasks = int(member.get("backgroundTasks") or 0)
            turn_active = presence == "busy" or bool(member.get("turnActive"))
            fresh = presence in ("online", "busy")
            facts[aid] = {
                "fresh": fresh,
                "turnActive": turn_active,
                "backgroundTasks": bg_tasks,
                "liveSubagents": live_subagents,
            }
            name = str(member.get("name") or "").strip()
            if name and name != aid:
                facts[name] = facts[aid]
    except Exception as exc:  # noqa: BLE001
        logger.warning("[board.runtime_facts.fetch_failed] collect_nexus_runtime_facts failed closed: %s", exc)
        from lens.trace_context import emit_lens_nexus_event

        emit_lens_nexus_event(
            event="board.runtime_facts.fetch_failed",
            level="warn",
            component="lens.board.delivery",
            outcome="fail",
            summary=f"collect_nexus_runtime_facts failed closed: {exc}",
        )
    return facts
