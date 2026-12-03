"""Separate process-memory authority for ordinary local operator controls."""
from collections import deque

from lens_nexus_plugin.recording_auth import AuthHTTPError, LocalOperatorUnavailable, ScopedAuth


# Launch and lifecycle use separate agent scopes. Keep admin:* out of this credential.
CONTROL_SCOPES = ("message:read", "message:send", "agent:read", "agent:configure",
                  "agent:lifecycle", "agent:launch", "thread:read", "thread:write", "search:read")
_CONTROL_MINT_ATTEMPTS = deque()


class LocalOperatorAuth(ScopedAuth):
    _scopes = CONTROL_SCOPES

    def __init__(self, **kwargs):
        kwargs.setdefault("mint_attempts", _CONTROL_MINT_ATTEMPTS)
        super().__init__(**kwargs)

    def bearer(self, scope):
        credential = self._cache.get(scope)
        return (credential.access_token if credential and credential.expires_at > self._now_ms()
                else None)

    def identity(self, scope):
        return self._cache[scope].local_identity if self.bearer(scope) else None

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

    def __init__(self, **kwargs):
        kwargs.setdefault("mint_attempts", _LINK_ADMIN_MINT_ATTEMPTS)
        super().__init__(**kwargs)

    async def acquire(self, scope, is_current):
        if scope.bearer or scope.cookie or scope.csrf:
            raise LocalOperatorUnavailable("Link admin authority requires unsigned local-operator mode")
        return await super().acquire(scope, is_current)
