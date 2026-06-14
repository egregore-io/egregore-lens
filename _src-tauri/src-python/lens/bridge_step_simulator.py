"""Step-simulator control state for Lens session turns."""

from __future__ import annotations

import asyncio

_step_simulator_enabled_by_session: dict[str, bool] = {}
_step_simulator_pending_choices: dict[
    str,
    tuple[str, asyncio.AbstractEventLoop, asyncio.Future[str]],
] = {}
STEP_SIMULATOR_CHOICE_TIMEOUT_SECONDS = 300


def _resolve_step_simulator_pending_choice(
    trigger_id: str,
    choice: str,
) -> bool:
    pending = _step_simulator_pending_choices.get(trigger_id)
    if pending is None:
        return False
    _, loop, future = pending
    if future.done():
        return False
    loop.call_soon_threadsafe(future.set_result, choice)
    return True


def _resolve_step_simulator_pending_for_session(
    session_id: str,
    choice: str,
) -> int:
    resolved = 0
    for trigger_id, pending in list(_step_simulator_pending_choices.items()):
        pending_session_id, _, future = pending
        if pending_session_id != session_id or future.done():
            continue
        if _resolve_step_simulator_pending_choice(trigger_id, choice):
            resolved += 1
    return resolved
