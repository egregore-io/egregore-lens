"""``Turns`` sub-object — the per-turn send loop over egregore's AG-UI seam.

Composition sub-object (reaches shared state via ``self._lens``). The body is the
AG-UI cutover: ``async with agent.session(...) as s: async for ev in s.send(...):
emit(tr.feed(ev))`` over ``egregore.interfaces.agui.RunTranslator``.

Ported from ``direct_agent.py:605-865`` (``send`` / ``_send_attempts`` /
``_count_provider_request``), recast onto the ``RunTranslator`` loop from
``egregore.interfaces.agui.translate``.

API used: ``egregore.Agent.session(session_id=...)`` returns an async CM yielding
an ``AgentSession``; ``AgentSession.send(content, mode=..., verbose=True)`` returns
an async iterable of typed egregore events.
  Sources: /home/developer/Projects/egregore-v2/egregore/core/agent/session_controller.py
           /home/developer/Projects/egregore-v2/egregore/interfaces/agui/translate.py
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import os
import time
from typing import TYPE_CHECKING, Any, Callable

if TYPE_CHECKING:
    from lens.runtime.egregore_adapter.agent import LensAgent

logger = logging.getLogger(__name__)

LENS_SEND_MAX_ATTEMPTS = 3
LENS_SEND_RETRY_BASE_DELAY_SECONDS = 0.75
LENS_STREAM_IDLE_TIMEOUT_SECONDS = 45.0
LENS_STREAM_TURN_TIMEOUT_SECONDS = 180.0


# ---------------------------------------------------------------------------
# Retry predicate (ported from agent_wrapper_parts/helpers.py)
# ---------------------------------------------------------------------------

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


# ---------------------------------------------------------------------------
# Timeout helpers (ported from direct_agent.py)
# ---------------------------------------------------------------------------

def _stream_idle_timeout_seconds() -> float:
    raw = os.getenv("LENS_STREAM_IDLE_TIMEOUT_SECONDS")
    if raw is None:
        return LENS_STREAM_IDLE_TIMEOUT_SECONDS
    try:
        return max(0.0, float(raw))
    except (TypeError, ValueError):
        return LENS_STREAM_IDLE_TIMEOUT_SECONDS


def _stream_turn_timeout_seconds() -> float:
    raw = os.getenv("LENS_STREAM_TURN_TIMEOUT_SECONDS")
    if raw is None:
        return LENS_STREAM_TURN_TIMEOUT_SECONDS
    try:
        return max(0.0, float(raw))
    except (TypeError, ValueError):
        return LENS_STREAM_TURN_TIMEOUT_SECONDS


def _stream_wait_timeout(
    *,
    idle_timeout: float,
    turn_timeout: float,
    stream_started_at: float,
) -> float | None:
    wait_timeout: float | None = idle_timeout if idle_timeout > 0 else None
    if turn_timeout > 0:
        remaining = turn_timeout - (time.monotonic() - stream_started_at)
        if remaining <= 0:
            return 0.0
        wait_timeout = min(wait_timeout, remaining) if wait_timeout is not None else remaining
    return wait_timeout


async def _close_stream_iterator(stream_iterator: Any) -> None:
    close = getattr(stream_iterator, "aclose", None)
    if not callable(close):
        return
    try:
        result = close()
        if inspect.isawaitable(result):
            await result
    except Exception:
        logger.debug("[turns] stream iterator close failed", exc_info=True)


# ---------------------------------------------------------------------------
# result_resolver for RunTranslator
# ---------------------------------------------------------------------------

def _result_resolver(egregore_agent: Any) -> Callable[[str], str | None]:
    """Return a callable that resolves a result_id against the agent's pact.

    Mirrors ``agui/app.py::_result_resolver``.
    Source: /home/developer/Projects/egregore-v2/egregore/interfaces/agui/app.py
    """

    def resolve(result_id: str) -> str | None:
        try:
            context = getattr(egregore_agent, "context", None)
            if context is None:
                return None
            nodes = context.select(f"#{result_id}") or []
            if not nodes:
                local = result_id.rsplit(":", 1)[-1]
                nodes = [
                    node
                    for node in (context.select("*") or [])
                    if str(getattr(node, "id", "")).rsplit(":", 1)[-1] == local
                ]
            for node in nodes:
                content = getattr(node, "content", None)
                return str(content) if content is not None else None
        except Exception:
            logger.debug("[turns] result_id dereference failed", exc_info=True)
        return None

    return resolve


# ---------------------------------------------------------------------------
# Turns sub-object
# ---------------------------------------------------------------------------

class Turns:
    def __init__(self, lens: "LensAgent") -> None:
        self._lens = lens

    def _count_provider_request(self, turn_id: str | None) -> None:
        runtime = self._lens.runtime
        by_turn = runtime["provider_request_counts_by_turn"]
        if turn_id:
            by_turn[turn_id] = int(by_turn.get(turn_id, 0)) + 1
        runtime["provider_request_count"] = self._lens.provider_request_count + 1

    async def run(
        self,
        content: Any,
        emit: Callable[[Any], None],
        *,
        thread_id: str,
        run_id: str,
        mode: str = "astream",
        session_id: str | None = None,
        turn_id: str | None = None,
        queue_priority: str = "normal",
        queue_source: str = "user",
        queue_kind: str = "message",
        replay_of_turn_id: str | None = None,
    ) -> None:
        """Drive one turn over the RunTranslator AG-UI loop.

        Emits AG-UI events via ``emit``.  Retries on retryable provider errors
        (up to LENS_SEND_MAX_ATTEMPTS), but only when no visible output has yet
        been produced (same policy as direct_agent.py:_send_attempts).

        Uses:
          egregore.Agent.session(session_id=...)  — async CM → AgentSession
          AgentSession.send(content, mode=..., verbose=True, ...)  — async iter

        API source: egregore-v2/egregore/core/agent/session_controller.py
        """
        from egregore.interfaces.agui.translate import RunTranslator  # lazy

        from lens.runtime.egregore_adapter.component_dto import component_resolver

        egregore_agent = self._lens._agent
        tr = RunTranslator(
            thread_id,
            run_id,
            mode=mode,
            resolve_result=_result_resolver(egregore_agent),
            # Lens-side rich rendering: at each component message-close the translator
            # asks this resolver for the component's typed DTO and emits it as a
            # lens.component CUSTOM event keyed by the same component_id (Phase 6b).
            resolve_component=component_resolver(egregore_agent),
        )

        # Emit RUN_STARTED immediately.
        for ev in tr.start():
            emit(ev)

        last_error: BaseException | None = None

        for attempt in range(1, LENS_SEND_MAX_ATTEMPTS + 1):
            attempt_had_visible_output = False
            agent_done = False
            try:
                async with egregore_agent.session(session_id=session_id) as session:
                    logger.info(
                        "[turns] send_start mode=%s session=%s attempt=%d",
                        mode,
                        session_id,
                        attempt,
                    )

                    send_kwargs: dict[str, Any] = {
                        "mode": mode,
                        "verbose": True,
                        "_queue_priority": queue_priority,
                        "_queue_source": queue_source,
                        "_queue_kind": queue_kind,
                    }
                    if replay_of_turn_id is not None:
                        send_kwargs["_replay_of_turn_id"] = replay_of_turn_id

                    stream = session.send(content, **send_kwargs)

                    if not hasattr(stream, "__aiter__"):
                        raise TypeError(
                            "agent.session(...).send(...) returned non-async-iterable"
                        )

                    self._count_provider_request(turn_id)

                    stream_iterator = stream.__aiter__()
                    idle_timeout = _stream_idle_timeout_seconds()
                    turn_timeout = _stream_turn_timeout_seconds()
                    stream_started_at = time.monotonic()

                    while True:
                        try:
                            wait_timeout = _stream_wait_timeout(
                                idle_timeout=idle_timeout,
                                turn_timeout=turn_timeout,
                                stream_started_at=stream_started_at,
                            )
                            if wait_timeout == 0.0:
                                raise asyncio.TimeoutError()
                            if wait_timeout is not None:
                                raw = await asyncio.wait_for(
                                    stream_iterator.__anext__(),
                                    timeout=wait_timeout,
                                )
                            else:
                                raw = await stream_iterator.__anext__()
                        except StopAsyncIteration:
                            break
                        except asyncio.TimeoutError as exc:
                            await _close_stream_iterator(stream_iterator)
                            elapsed = time.monotonic() - stream_started_at
                            if turn_timeout > 0 and elapsed >= turn_timeout:
                                msg = (
                                    f"provider stream exceeded turn timeout "
                                    f"{turn_timeout:.1f}s (mode={mode}, session={session_id})"
                                )
                            else:
                                msg = (
                                    f"provider stream idle for {idle_timeout:.1f}s "
                                    f"(mode={mode}, session={session_id})"
                                )
                            if attempt_had_visible_output:
                                logger.warning(
                                    "[turns] %s; completing turn with partial visible output",
                                    msg,
                                )
                                break
                            raise TimeoutError(msg) from exc

                        # Feed to RunTranslator → emit AG-UI events.
                        ag_ui_events = tr.feed(raw)
                        for ag_ev in ag_ui_events:
                            emit(ag_ev)
                            attempt_had_visible_output = True

                        # Detect terminal events so we can break early and
                        # so the retry logic knows the agent accepted the turn.
                        raw_type = type(raw).__name__
                        raw_module = type(raw).__module__.rsplit(".", 1)[-1]
                        if raw_module == "agent" and raw_type in {"Done", "Error"}:
                            agent_done = True
                            break

                # Turn completed cleanly — finish the run.
                for ev in tr.finish():
                    emit(ev)
                return

            except asyncio.CancelledError:
                for ev in tr.finish():
                    emit(ev)
                raise
            except Exception as exc:
                last_error = exc
                if (
                    agent_done
                    or attempt_had_visible_output
                    or not _is_retryable_send_error(exc)
                ):
                    break
                if attempt >= LENS_SEND_MAX_ATTEMPTS:
                    break
                logger.warning(
                    "[turns] retryable error on attempt %d/%d: %s",
                    attempt,
                    LENS_SEND_MAX_ATTEMPTS,
                    exc,
                )
                await asyncio.sleep(LENS_SEND_RETRY_BASE_DELAY_SECONDS * attempt)

        # Exhausted attempts or non-retryable error.
        err_msg = str(last_error) if last_error is not None else "turn failed"
        for ev in tr.fail(err_msg):
            emit(ev)
        if last_error is not None:
            raise last_error
