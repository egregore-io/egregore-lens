"""Typed service failures shared by every portable Nexus resource."""

from __future__ import annotations


class NexusError(RuntimeError):
    def __init__(self, message: str, *, kind: str) -> None:
        self.kind = kind
        super().__init__(message)


class NexusConfigError(NexusError):
    def __init__(self, message: str) -> None:
        super().__init__(message, kind="config")


class NexusAuthError(NexusError):
    def __init__(self, message: str) -> None:
        super().__init__(message, kind="user")


class NexusProtocolError(NexusError):
    def __init__(self, message: str) -> None:
        super().__init__(message, kind="upstream")


class NexusModelConfigureRefused(NexusProtocolError):
    """The configure operation proved refusal before issuing its native RPC.

    Only local validation raises this type. Transport errors, malformed RPC
    responses, and post-dispatch reads cannot establish this guarantee.
    """


class NexusUpstreamError(NexusError):
    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        path: str | None = None,
    ) -> None:
        self.status_code = status_code
        self.path = path
        super().__init__(message, kind="upstream")
