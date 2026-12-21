"""Bounded Gateway credential protocol and its read-only recording owner.

Scope-specific owners keep separate process-memory credentials. Refresh
secrets are single-use even when a transport result is ambiguous.
"""
from __future__ import annotations

import asyncio
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
import json
import threading
import time

import httpx


READ_SCOPES = ("message:read", "agent:read")
ACCESS_TTL_MS = 900_000
REFRESH_TTL_MS = 3_600_000
MAX_RESPONSE_BYTES = 32 * 1024
_MINT_ATTEMPTS: deque[float] = deque()


class RecordingAuthError(RuntimeError):
    """Sanitized auth/protocol failure; never includes response bodies/secrets."""


class AuthHTTPError(RecordingAuthError):
    def __init__(self, status: int):
        self.status = status
        super().__init__(f"Gateway recording authentication unavailable: HTTP {status}")


class LocalOperatorUnavailable(RecordingAuthError):
    """The selected Gateway does not attest an unsigned local operator."""


class TransientAuthError(RecordingAuthError):
    """Transient transport or 5xx failure during initial auth bootstrap."""


@dataclass(frozen=True)
class RecordingAuthScope:
    gateway: str
    source: str
    generation: str
    bearer: str | None = field(default=None, repr=False)
    cookie: str | None = field(default=None, repr=False)
    csrf: str | None = field(default=None, repr=False)
    configured_unbound: bool = False


@dataclass(frozen=True)
class RecordingCredential:
    token_id: str = field(repr=False)
    family_id: str = field(repr=False)
    access_token: str = field(repr=False)
    refresh_token: str = field(repr=False)
    expires_at: int
    refresh_expires_at: int
    local_identity: tuple[str, str] | None = None
    lineage: object = field(default_factory=object, repr=False, compare=False)


def _text(value: object, limit: int = 4096) -> bool:
    return type(value) is str and 0 < len(value) <= limit and value == value.strip() and all(
        32 < ord(char) < 127 for char in value)


def _identity_text(value: object) -> bool:
    return type(value) is str and 0 < len(value) <= 256 and value == value.strip() and value.isprintable()


def _validate_scope(scope: RecordingAuthScope) -> None:
    try:
        url = httpx.URL(scope.gateway)
        canonical = str(url.copy_with(path="/")).rstrip("/")
        valid_url = (url.scheme in ("http", "https") and url.host in ("localhost", "127.0.0.1", "::1")
                     and not url.userinfo and not url.query and not url.fragment
                     and "#" not in scope.gateway and "?" not in scope.gateway
                     and url.raw_path == b"/" and scope.gateway in (canonical, canonical + "/"))
    except (TypeError, ValueError, httpx.InvalidURL):
        valid_url = False
    if not valid_url or scope.source not in ("env", "storage", "discovery", "legacy") or not _text(scope.generation, 256):
        raise RecordingAuthError("Gateway recording unavailable: trusted canonical Gateway source required")
    if scope.configured_unbound:
        raise RecordingAuthError("Gateway recording unavailable: configured credentials are not bound to this source")
    if any(value is not None and not _text(value) for value in (scope.bearer, scope.cookie, scope.csrf)):
        raise RecordingAuthError("Gateway recording unavailable: invalid configured authentication")
    if bool(scope.cookie) != bool(scope.csrf):
        raise RecordingAuthError("Gateway recording unavailable: complete scoped cookie and CSRF pair required")


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON field")
        result[key] = value
    return result


class ScopedAuth:
    """Shared bounded protocol; each owner supplies immutable exact scopes."""

    _scopes = READ_SCOPES

    def __init__(self, *, client_factory: Callable[[], httpx.AsyncClient] | None = None,
                 now_ms: Callable[[], int] | None = None, monotonic: Callable[[], float] | None = None,
                 mint_attempts: deque[float] | None = None):
        self._client_factory = client_factory or (lambda: httpx.AsyncClient(
            trust_env=False, follow_redirects=False, timeout=5.0))
        self._now_ms = now_ms or (lambda: int(time.time() * 1000))
        self._monotonic = monotonic or time.monotonic
        self._mint_attempts = _MINT_ATTEMPTS if mint_attempts is None else mint_attempts
        self._lock = threading.Lock()
        self._cache: dict[RecordingAuthScope, RecordingCredential] = {}
        self._pending: dict[tuple[int, RecordingAuthScope], asyncio.Task[RecordingCredential]] = {}
        self._epoch = object()

    def invalidate(self) -> None:
        with self._lock:
            self._epoch = object()
            self._cache.clear()
            self._pending.clear()

    def invalidate_family(self, scope: RecordingAuthScope, credential: RecordingCredential) -> None:
        with self._lock:
            if self._cache.get(scope) is credential:
                del self._cache[scope]

    async def _current(self, epoch: object, is_current: Callable[[], Awaitable[bool]]) -> None:
        if epoch is not self._epoch:
            raise RecordingAuthError("Gateway history scope changed; discard stale authentication")
        try:
            current = await is_current()
        except Exception:
            raise RecordingAuthError("Gateway history scope changed; cannot revalidate authentication") from None
        if not current or epoch is not self._epoch:
            raise RecordingAuthError("Gateway history scope changed; discard stale authentication")

    async def acquire(
        self,
        scope: RecordingAuthScope,
        is_current: Callable[[], Awaitable[bool]],
        *,
        force_refresh: bool = False,
    ) -> RecordingCredential:
        _validate_scope(scope)
        epoch = self._epoch
        await self._current(epoch, is_current)
        with self._lock:
            cached = self._cache.get(scope)
        if not force_refresh and cached and cached.expires_at - self._now_ms() > 30_000:
            return cached
        running_loop = asyncio.get_running_loop()
        pending_key = (id(running_loop), scope)
        with self._lock:
            pending = self._pending.get(pending_key)
            if pending is None or pending.done() or pending.get_loop() is not running_loop:
                pending = asyncio.create_task(self._acquire(scope, epoch, is_current))
                self._pending[pending_key] = pending
        try:
            result = await pending
            await self._current(epoch, is_current)
            return result
        finally:
            if pending.done():
                with self._lock:
                    if self._pending.get(pending_key) is pending:
                        del self._pending[pending_key]

    def _reserve_mint(self) -> None:
        now = self._monotonic()
        while self._mint_attempts and self._mint_attempts[0] <= now - 3600:
            self._mint_attempts.popleft()
        if len(self._mint_attempts) >= 8:
            raise RecordingAuthError("Gateway recording unavailable: hourly credential mint budget exhausted")
        self._mint_attempts.append(now)

    async def _request(self, scope, epoch, is_current, method, path, *, payload=None, headers=None, mint=False):
        await self._current(epoch, is_current)
        try:
            # Raw requests intentionally bypass injected client defaults, cookie
            # jars and netrc/auth. Redirect refusal is per request, not just client.
            request = httpx.Request(method, scope.gateway.rstrip("/") + path,
                headers={"accept": "application/json", **(headers or {})}, json=payload,
                extensions={"timeout": httpx.Timeout(5.0).as_dict()})
            async with self._client_factory() as client:
                async with asyncio.timeout(10):
                    await self._current(epoch, is_current)
                    if mint:
                        self._reserve_mint()
                    response = await client.send(request, stream=True, follow_redirects=False, auth=None)
                    try:
                        await self._current(epoch, is_current)
                        if response.status_code != (200 if method == "GET" else 201):
                            raise AuthHTTPError(response.status_code)
                        raw = bytearray()
                        async for chunk in response.aiter_bytes():
                            if len(raw) + len(chunk) > MAX_RESPONSE_BYTES:
                                raise RecordingAuthError("Gateway recording authentication response exceeds byte limit")
                            raw.extend(chunk)
                        await self._current(epoch, is_current)
                        value = json.loads(raw, object_pairs_hook=_unique_object)
                        if type(value) is not dict:
                            raise ValueError("object required")
                        return value
                    finally:
                        await response.aclose()
        except RecordingAuthError:
            raise
        except (httpx.HTTPError, TimeoutError):
            raise TransientAuthError("Gateway recording authentication unavailable: invalid or failed response") from None
        except (ValueError, UnicodeError):
            raise RecordingAuthError("Gateway recording authentication unavailable: invalid or failed response") from None

    def _credential(self, value: dict, previous: RecordingCredential | None) -> RecordingCredential:
        now = self._now_ms()
        scopes = value.get("scopes")
        valid = (all(_text(value.get(key)) for key in ("tokenId", "familyId", "accessToken", "refreshToken"))
                 and value.get("accessToken") != value.get("refreshToken")
                 and type(scopes) is list and len(scopes) == len(self._scopes) and all(type(item) is str for item in scopes)
                 and set(scopes) == set(self._scopes)
                 and type(value.get("expiresAt")) is int and now < value["expiresAt"] <= now + ACCESS_TTL_MS + 5000
                 and type(value.get("refreshExpiresAt")) is int and now < value["refreshExpiresAt"] <= now + REFRESH_TTL_MS + 5000)
        if not valid:
            raise RecordingAuthError("Gateway recording authentication unavailable: invalid scoped credential response")
        result = RecordingCredential(value["tokenId"], value["familyId"], value["accessToken"],
                                     value["refreshToken"], value["expiresAt"], value["refreshExpiresAt"])
        if previous and (result.family_id != previous.family_id or result.refresh_expires_at != previous.refresh_expires_at
                         or result.token_id == previous.token_id
                         or bool({result.access_token, result.refresh_token} & {previous.access_token, previous.refresh_token})):
            raise RecordingAuthError("Gateway recording authentication unavailable: invalid credential rotation")
        return result

    async def _acquire(self, scope, epoch, is_current):
        from lens_nexus_plugin import daemon_ipc

        with self._lock:
            previous = self._cache.pop(scope, None)
        local_identity = previous.local_identity if previous else None
        if previous and previous.refresh_expires_at > self._now_ms():
            # Consume before awaiting dispatch: cancellation or ambiguous failure
            # cannot replay this refresh token or mint again inside this call.
            # Transient transport errors, 5xx, or 401 (e.g. daemon/Gateway restart
            # invalidating the old family) remain recoverable as TransientAuthError
            # so callers back off and mint a fresh family instead of permanently
            # latching auth stopped until restart.
            try:
                value = await self._request(scope, epoch, is_current, "POST", "/api/v1/auth/tokens/refresh",
                                            payload={"refreshToken": previous.refresh_token})
            except AuthHTTPError as error:
                if error.status in (401, 502, 503, 504):
                    raise TransientAuthError(str(error)) from None
                raise
            result = replace(self._credential(value, previous), lineage=previous.lineage)
        else:
            payload = {"scopes": list(self._scopes), "ttlMs": ACCESS_TTL_MS, "refreshTtlMs": REFRESH_TTL_MS}
            headers = {}
            if scope.cookie:
                headers = {"cookie": f"nexus_human={scope.cookie}; nexus_csrf={scope.csrf}", "x-nexus-csrf": scope.csrf}
            elif scope.bearer:
                headers = {"authorization": "Bearer " + scope.bearer}
            try:
                if headers:
                    value = await self._request(scope, epoch, is_current, "POST", "/api/v1/auth/tokens",
                                                payload=payload, headers=headers, mint=True)
                else:
                    value, local_identity = await self._acquire_via_daemon_ipc(
                        scope, epoch, is_current, payload, daemon_ipc
                    )
            except AuthHTTPError as error:
                if error.status in (502, 503, 504):
                    raise TransientAuthError(str(error)) from None
                raise
            result = self._credential(value, None)
        await self._current(epoch, is_current)
        result = replace(result, local_identity=local_identity)
        with self._lock:
            self._cache[scope] = result
        return result

    async def _acquire_via_daemon_ipc(self, scope, epoch, is_current, payload, daemon_ipc):
        async def _fetch_op(*, force_refresh: bool):
            await self._current(epoch, is_current)
            try:
                op = await daemon_ipc.fetch_operator_token(force_refresh=force_refresh)
            except daemon_ipc.DaemonIpcUnavailable as err:
                raise LocalOperatorUnavailable(
                    f"Gateway recording unavailable: {err}"
                ) from None
            await self._current(epoch, is_current)
            if (not _identity_text(getattr(op, "name", None))
                    or not _identity_text(getattr(op, "project", None))
                    or not _text(getattr(op, "token", None))):
                raise RecordingAuthError("Gateway recording unavailable: invalid local-operator identity")
            return op

        op = await _fetch_op(force_refresh=False)
        local_identity = (op.name, op.project)
        try:
            value = await self._request(
                scope, epoch, is_current, "POST", "/api/v1/auth/tokens",
                payload=payload, headers={"x-nexus-operator-token": op.token}, mint=True,
            )
            return value, local_identity
        except AuthHTTPError as error:
            if error.status != 401:
                raise
            op = await _fetch_op(force_refresh=True)
            local_identity = (op.name, op.project)
            value = await self._request(
                scope, epoch, is_current, "POST", "/api/v1/auth/tokens",
                payload=payload, headers={"x-nexus-operator-token": op.token}, mint=True,
            )
            return value, local_identity


class RecordingAuth(ScopedAuth):
    """Recording-only owner: fixed read scopes, private cache and pending work."""
