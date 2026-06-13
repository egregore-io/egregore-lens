"""Shared mutable state for the Lens Python bridge.

This module owns UI selection/navigation state that used to live only in
``lens.bridge`` globals and then get copied into implementation modules.
"""

from __future__ import annotations

_current_session_id: str | None = None
_frontend_navigation_epoch: int = -1
_frontend_navigation_client_id: str | None = None


def current_session_id() -> str | None:
    """Return the UI-selected session id.

    Selection is presentation state. Runtime ownership still belongs to the
    ``SessionRuntime`` resolved for a concrete session id.
    """

    return _current_session_id


def set_current_session_id(session_id: str | None) -> None:
    global _current_session_id
    _current_session_id = session_id


def accept_frontend_navigation(epoch: int | None, client_id: str | None = None) -> bool:
    """Record frontend navigation epochs without rejecting commands."""

    if epoch is None:
        return True
    global _frontend_navigation_epoch, _frontend_navigation_client_id
    if client_id and client_id != _frontend_navigation_client_id:
        _frontend_navigation_client_id = client_id
        _frontend_navigation_epoch = epoch
        return True
    _frontend_navigation_epoch = max(_frontend_navigation_epoch, epoch)
    return True


def is_stale_frontend_navigation(epoch: int | None, client_id: str | None = None) -> bool:
    if epoch is None:
        return False
    if (
        client_id
        and _frontend_navigation_client_id
        and client_id != _frontend_navigation_client_id
    ):
        return True
    return epoch < _frontend_navigation_epoch
