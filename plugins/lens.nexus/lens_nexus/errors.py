"""Typed service failures shared by every portable Nexus resource."""

from __future__ import annotations

from dataclasses import dataclass
import json


def _nonempty_str(value: object) -> str | None:
    if isinstance(value, str):
        stripped = value.strip()
        if stripped:
            return stripped
    return None


@dataclass(frozen=True)
class GatewayErrorDetail:
    """Structured error envelope parsed from a Nexus Gateway HTTP error body."""

    code: str | None = None
    message: str | None = None
    name: str | None = None
    thread_id: str | None = None


def parse_gateway_error(text: str | None) -> GatewayErrorDetail:
    """Extract structured ``error.{code,message,name,thread_id}`` fields when present."""
    if not isinstance(text, str) or not text.strip():
        return GatewayErrorDetail()
    try:
        parsed = json.loads(text)
    except (TypeError, ValueError):
        return GatewayErrorDetail()
    if not isinstance(parsed, dict):
        return GatewayErrorDetail()
    err = parsed.get("error")
    if isinstance(err, dict):
        return GatewayErrorDetail(
            code=_nonempty_str(err.get("code")),
            message=_nonempty_str(err.get("message")),
            name=_nonempty_str(err.get("name")),
            thread_id=_nonempty_str(err.get("thread_id")),
        )
    if isinstance(err, str) and err.strip():
        return GatewayErrorDetail(message=err.strip())
    code = _nonempty_str(parsed.get("code"))
    message = _nonempty_str(parsed.get("message"))
    if code or message:
        return GatewayErrorDetail(
            code=code,
            message=message,
        )
    return GatewayErrorDetail()


def is_session_not_retained_error(
    status_code: int | None,
    *,
    error_code: str | None = None,
    body_text: str | None = None,
) -> bool:
    """True only when HTTP 410 positively identifies an unretained exact session."""
    if status_code != 410:
        return False
    code = (error_code or parse_gateway_error(body_text).code or "").strip().lower()
    return code == "session_not_retained"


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

    def __init__(self, message: str, *, catalog_changed: bool = False) -> None:
        super().__init__(message)
        self.catalog_changed = catalog_changed


class NexusUpstreamError(NexusError):
    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        path: str | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
        error_name: str | None = None,
        thread_id: str | None = None,
    ) -> None:
        self.status_code = status_code
        self.path = path
        self.error_code = error_code
        self.error_message = error_message
        self.error_name = error_name
        self.thread_id = thread_id
        super().__init__(message, kind="upstream")
