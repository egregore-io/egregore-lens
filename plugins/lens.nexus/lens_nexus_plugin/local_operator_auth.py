"""Separate process-memory authority for ordinary local operator controls."""
from collections import deque

from lens_nexus_plugin.recording_auth import AuthHTTPError, LocalOperatorUnavailable, ScopedAuth


# agent:lifecycle covers the agent menu's kill, evict and delete
# (DELETE /api/v1/agents/:id); it is not admin:*, which stays absent.
CONTROL_SCOPES = ("message:read", "message:send", "agent:read", "agent:configure",
                  "agent:lifecycle", "thread:read", "thread:write", "search:read")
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
