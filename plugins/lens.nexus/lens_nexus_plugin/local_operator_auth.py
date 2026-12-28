"""Separate process-memory authority for ordinary local operator controls."""
from collections import deque
from collections.abc import Callable

from lens_nexus_plugin.recording_auth import (
    AuthHTTPError,
    LocalOperatorUnavailable,
    RecordingAuthError,
    ScopedAuth,
)


# Launch, lifecycle, and accounts read use separate narrow scopes. Keep admin:* out of this credential.
CONTROL_SCOPES = ("message:read", "message:send", "agent:read", "agent:configure",
                  "agent:lifecycle", "agent:launch", "accounts:read",
                  "thread:read", "thread:write", "search:read")
_CONTROL_MINT_ATTEMPTS = deque()


class LocalOperatorAuth(ScopedAuth):
    _scopes = CONTROL_SCOPES

    def __init__(self, **kwargs):
        kwargs.setdefault("mint_attempts", _CONTROL_MINT_ATTEMPTS)
        super().__init__(**kwargs)

    def bearer(self, scope):
        credential = self._cache.get(scope)
        if credential is None or credential.expires_at <= self._now_ms():
            return None
        if credential.local_identity is not None and not self._local_gateway_check(scope.gateway):
            self.invalidate_family(scope, credential)
            return None
        return credential.access_token

    def expires_at(self, scope):
        credential = self._cache.get(scope)
        return (credential.expires_at if credential and credential.expires_at > self._now_ms()
                else None)

    def identity(self, scope):
        return self._cache[scope].local_identity if self.bearer(scope) else None

    def continuity(self, scope, bearer):
        """Opaque proof shared only by validated refreshes of a local operator mint."""
        credential = self._cache.get(scope)
        if bearer and credential and credential.local_identity and self.bearer(scope) == bearer:
            return scope, credential.local_identity, credential.lineage
        return None

    async def _request(self, scope, epoch, is_current, method, path, **kwargs):
        try:
            return await super()._request(scope, epoch, is_current, method, path, **kwargs)
        except AuthHTTPError as error:
            if method == "GET" and error.status in (401, 404, 405):
                raise LocalOperatorUnavailable("Gateway local operator unavailable") from None
            raise


LINK_ADMIN_SCOPES = ("admin:*",)
_LINK_ADMIN_MINT_ATTEMPTS = deque()


class LinkAdminAuth(LocalOperatorAuth):
    """Dedicated local-operator authority for `/api/v1/links*` admin routes."""

    _scopes = LINK_ADMIN_SCOPES

    def __init__(self, *, login_in_progress: Callable[[], bool] | None = None, **kwargs):
        kwargs.setdefault("mint_attempts", _LINK_ADMIN_MINT_ATTEMPTS)
        self._login_in_progress = login_in_progress
        super().__init__(**kwargs)

    def _ensure_not_signing_in(self) -> None:
        if self._login_in_progress is not None and self._login_in_progress():
            raise RecordingAuthError(
                "Sign-in is in progress; gateway link admin authentication cancelled"
            )

    async def acquire(self, scope, is_current):
        self._ensure_not_signing_in()
        if scope.bearer or scope.cookie or scope.csrf:
            raise LocalOperatorUnavailable("Link admin authority requires unsigned local-operator mode")
        return await super().acquire(scope, is_current)

    async def _request(self, scope, epoch, is_current, method, path, **kwargs):
        self._ensure_not_signing_in()
        return await super()._request(scope, epoch, is_current, method, path, **kwargs)
