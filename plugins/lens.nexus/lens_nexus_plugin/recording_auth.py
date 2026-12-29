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
import logging
import threading
import time

import httpx

from lens_nexus.outbound_guard import (
    OperatorProof,
    OperatorToken,
    build_httpx_request,
    normalize_origin,
    open_httpx_client,
    proof_of,
    send_guarded_httpx_request,
    set_current_gateway_origin_getter,
    verify_operator_proof,
)
from lens_nexus_plugin import program_authority
from lens_nexus_plugin.program_authority import (
    PROGRAM_TOKEN_HEADER,
    ProgramUnavailable,
)

_LOG = logging.getLogger(__name__)
OPERATOR_TOKEN_HEADER = "x-nexus-operator-token"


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
    unbound_reason: str | None = None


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


def canonical_local_gateway_origin(url: object) -> tuple[str, str, int] | None:
    """Return canonical (scheme, host, port) for a loopback Gateway origin, or None."""
    if type(url) is not str or not url or "#" in url or "?" in url:
        return None
    try:
        parsed = httpx.URL(url)
        canonical = str(parsed.copy_with(path="/")).rstrip("/")
    except (TypeError, ValueError, httpx.InvalidURL):
        return None
    if (
        parsed.scheme not in ("http", "https")
        or parsed.host not in ("localhost", "127.0.0.1", "::1")
        or parsed.userinfo
        or parsed.query
        or parsed.fragment
        or parsed.raw_path != b"/"
        or url not in (canonical, canonical + "/")
    ):
        return None
    port = parsed.port
    if port is None:
        port = 443 if parsed.scheme == "https" else 80
    if port <= 0 or port > 65535:
        return None
    return (parsed.scheme, parsed.host, port)


def is_proven_local_gateway(
    url: str,
    discovery: dict | None = None,
    *,
    pid_alive: Callable[[int], bool] | None = None,
) -> bool:
    """Single canonical proof that `url` matches the local daemon's discovered Gateway
    (exact scheme, loopback host, and port, with a live PID when recorded).

    All three local-operator proof paths (controls, recording, link) call this one check
    before sending any operator proof. Another listener on a different local port gets nothing.
    """
    target = canonical_local_gateway_origin(url)
    if target is None:
        return False
    if discovery is None:
        from lens_nexus_plugin import backend as backend_module

        discovery = backend_module._gateway_discovery()
        if pid_alive is None:
            pid_alive = backend_module._pid_alive
    if not isinstance(discovery, dict):
        return False
    discovered = canonical_local_gateway_origin(discovery.get("url"))
    if discovered is None:
        return False
    pid = discovery.get("pid")
    if pid is not None and pid_alive is not None and not pid_alive(pid):
        return False
    return target == discovered


def current_local_gateway_origin() -> str | None:
    """Return canonical origin string of the local daemon's live discovered Gateway, or None."""
    from lens_nexus_plugin import backend as backend_module

    discovery = backend_module._gateway_discovery()
    if not isinstance(discovery, dict):
        return None
    origin = canonical_local_gateway_origin(discovery.get("url"))
    if origin is None:
        return None
    pid = discovery.get("pid")
    if pid is not None and not backend_module._pid_alive(pid):
        return None
    scheme, host, port = origin
    host_fmt = f"[{host}]" if ":" in host else host
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        return f"{scheme}://{host_fmt}"
    return f"{scheme}://{host_fmt}:{port}"


set_current_gateway_origin_getter(current_local_gateway_origin)


def _validate_scope(scope: RecordingAuthScope) -> None:
    valid_url = canonical_local_gateway_origin(scope.gateway) is not None
    if not valid_url or scope.source not in ("env", "storage", "discovery", "legacy") or not _text(scope.generation, 256):
        raise RecordingAuthError("Gateway recording unavailable: trusted canonical Gateway source required")
    if scope.configured_unbound:
        raise RecordingAuthError(
            scope.unbound_reason
            or "Gateway recording unavailable: configured credentials are not bound to this source"
        )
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


class LocalAuthModeCache:
    """Per-(connection, daemon boot) auth mode decision shared across local auth owners.

    Decided once per (gateway, generation, daemon_boot_id), logged once, and cleared
    whenever the connection resets or Nexus restarts.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._modes: dict[tuple[str, str | None, str | None], tuple[str, bool]] = {}

    def get(self, key: tuple[str, str | None, str | None]) -> tuple[str, bool] | None:
        with self._lock:
            return self._modes.get(key)

    def record(
        self,
        key: tuple[str, str | None, str | None],
        mode: str,
        *,
        enforced: bool,
        reason: str,
    ) -> None:
        gateway, generation, boot_id = key
        with self._lock:
            previous = self._modes.get(key)
            if previous == (mode, enforced):
                return
            for stale in [k for k in self._modes if k[0] == gateway and k[1] == generation and k[2] != boot_id]:
                self._modes.pop(stale, None)
            self._modes[key] = (mode, enforced)
        _LOG.info(
            "auth.local_gateway.mode gateway=%s boot=%s mode=%s reason=%s",
            gateway,
            boot_id or "unknown",
            mode,
            reason,
        )

    def clear(self) -> None:
        with self._lock:
            self._modes.clear()


class ScopedAuth:
    """Shared bounded protocol; each owner supplies immutable exact scopes."""

    _scopes = READ_SCOPES

    def __init__(self, *, client_factory: Callable[[], httpx.AsyncClient] | None = None,
                 now_ms: Callable[[], int] | None = None, monotonic: Callable[[], float] | None = None,
                 mint_attempts: deque[float] | None = None,
                 local_gateway_check: Callable[[str], bool] | None = None,
                 auth_mode_cache: LocalAuthModeCache | None = None):
        self._client_factory = client_factory or (lambda: open_httpx_client(
            trust_env=False, follow_redirects=False, timeout=5.0))
        self._now_ms = now_ms or (lambda: int(time.time() * 1000))
        self._monotonic = monotonic or time.monotonic
        self._mint_attempts = _MINT_ATTEMPTS if mint_attempts is None else mint_attempts
        self._cross_boot_mint_attempts: deque[float] = deque()
        self._last_mint_boot_id: str | None = None
        self._local_gateway_check = local_gateway_check or is_proven_local_gateway
        self._auth_mode_cache = auth_mode_cache if auth_mode_cache is not None else LocalAuthModeCache()
        self._lock = threading.Lock()
        self._cache: dict[RecordingAuthScope, RecordingCredential] = {}
        self._pending: dict[tuple[int, RecordingAuthScope], asyncio.Task[RecordingCredential]] = {}
        self._epoch = object()

    def invalidate(self) -> None:
        with self._lock:
            self._epoch = object()
            self._cache.clear()
            self._pending.clear()
        self._auth_mode_cache.clear()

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
        with self._lock:
            stale_scopes = [
                cached_scope
                for cached_scope, cred in self._cache.items()
                if cred.local_identity is not None and not self._local_gateway_check(cached_scope.gateway)
            ]
            for cached_scope in stale_scopes:
                self._cache.pop(cached_scope, None)
        await self._current(epoch, is_current)
        with self._lock:
            cached = self._cache.get(scope)
        if not force_refresh and cached and cached.expires_at - self._now_ms() > 30_000:
            if cached.local_identity is not None and not self._local_gateway_check(scope.gateway):
                self.invalidate_family(scope, cached)
                raise LocalOperatorUnavailable(
                    "Gateway recording unavailable: operator proof is only valid for the local daemon's discovered Gateway"
                )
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

    def note_daemon_boot_changed(self, boot_id: str | None) -> None:
        """Reset per-boot mint budget when the local daemon restarts with a new boot ID."""
        if not isinstance(boot_id, str) or not boot_id.strip():
            return
        normalized = boot_id.strip()
        changed = False
        with self._lock:
            if self._last_mint_boot_id is not None and self._last_mint_boot_id != normalized:
                self._mint_attempts.clear()
                changed = True
            self._last_mint_boot_id = normalized
        if changed:
            self._auth_mode_cache.clear()

    def _reserve_mint(self) -> None:
        now = self._monotonic()
        with self._lock:
            while self._mint_attempts and self._mint_attempts[0] <= now - 3600:
                self._mint_attempts.popleft()
            while self._cross_boot_mint_attempts and self._cross_boot_mint_attempts[0] <= now - 3600:
                self._cross_boot_mint_attempts.popleft()
            if len(self._mint_attempts) >= 8 or len(self._cross_boot_mint_attempts) >= 64:
                raise RecordingAuthError("Gateway recording unavailable: hourly credential mint budget exhausted")
            self._mint_attempts.append(now)
            self._cross_boot_mint_attempts.append(now)

    async def _request(self, scope, epoch, is_current, method, path, *, payload=None, headers=None, mint=False,
                       require_local_gateway=False, proof: OperatorProof | None = None):
        if require_local_gateway and not self._local_gateway_check(scope.gateway):
            raise LocalOperatorUnavailable(
                "Gateway recording unavailable: operator proof is only sent to the local daemon's discovered Gateway"
            )
        await self._current(epoch, is_current)
        try:
            # Raw requests intentionally bypass injected client defaults, cookie
            # jars and netrc/auth. Redirect refusal is per request, not just client.
            request = build_httpx_request(
                method,
                scope.gateway.rstrip("/") + path,
                headers={"accept": "application/json", **(headers or {})},
                json=payload,
                extensions={"timeout": httpx.Timeout(5.0).as_dict()},
                proof=proof,
            )
            effective_proof = request.extensions.get("operator_proof")
            async with self._client_factory() as client:
                async with asyncio.timeout(10):
                    await self._current(epoch, is_current)
                    # Final check AFTER the last await with zero awaits remaining before send:
                    # compare OperatorProof + local gateway discovery against actual request.url.
                    request_origin = normalize_origin(str(request.url))
                    if require_local_gateway and (
                        request_origin is None or not self._local_gateway_check(request_origin)
                    ):
                        raise LocalOperatorUnavailable(
                            "Gateway recording unavailable: operator proof is only sent to the local daemon's discovered Gateway"
                        )
                    if isinstance(effective_proof, OperatorProof):
                        verify_operator_proof(effective_proof, str(request.url))
                    if mint:
                        self._reserve_mint()
                    response = await send_guarded_httpx_request(
                        client,
                        request,
                        proof=effective_proof if isinstance(effective_proof, OperatorProof) else None,
                        stream=True,
                        follow_redirects=False,
                        auth=None,
                    )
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
        with self._lock:
            previous = self._cache.pop(scope, None)
        local_identity = previous.local_identity if previous else None
        if previous and previous.refresh_expires_at > self._now_ms():
            # Operator-derived credentials remain bound to the local daemon's currently
            # discovered Gateway across refresh as well as initial mint.
            if previous.local_identity is not None and not self._local_gateway_check(scope.gateway):
                raise LocalOperatorUnavailable(
                    "Gateway recording unavailable: operator proof is only valid for the local daemon's discovered Gateway"
                )
            # Consume before awaiting dispatch: cancellation or ambiguous failure
            # cannot replay this refresh token or mint again inside this call.
            # Transient transport errors, 5xx, or 401 (e.g. daemon/Gateway restart
            # invalidating the old family) remain recoverable as TransientAuthError
            # so callers back off and mint a fresh family instead of permanently
            # latching auth stopped until restart.
            refresh_proof = (
                proof_of(previous.refresh_token)
                or proof_of(previous.access_token)
                or (
                    OperatorProof(token=str(previous.refresh_token), issued_by=scope.gateway, kind="refresh_token")
                    if previous.local_identity is not None
                    else None
                )
            )
            try:
                value = await self._request(scope, epoch, is_current, "POST", "/api/v1/auth/tokens/refresh",
                                            payload={"refreshToken": str(previous.refresh_token)},
                                            require_local_gateway=previous.local_identity is not None,
                                            proof=refresh_proof)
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
                    value, local_identity = await self._acquire_local(
                        scope, epoch, is_current, payload
                    )
            except AuthHTTPError as error:
                if error.status in (502, 503, 504):
                    raise TransientAuthError(str(error)) from None
                raise
            result = self._credential(value, None)
        await self._current(epoch, is_current)
        if local_identity is not None:
            result = replace(
                result,
                access_token=OperatorToken(result.access_token, issued_by=scope.gateway),
                refresh_token=OperatorToken(
                    result.refresh_token, issued_by=scope.gateway, kind="refresh_token"
                ),
                local_identity=local_identity,
            )
        else:
            result = replace(result, local_identity=local_identity)
        with self._lock:
            self._cache[scope] = result
        return result

    def _require_proven_local(self, scope: RecordingAuthScope) -> None:
        if not self._local_gateway_check(scope.gateway):
            raise LocalOperatorUnavailable(
                "Gateway recording unavailable: operator proof is only sent to the local daemon's discovered Gateway"
            )

    async def _acquire_local(self, scope, epoch, is_current, payload):
        """Decide once per (connection, daemon boot) whether to authenticate with Lens's
        program token or fall back to the local operator token while enforcement is off."""
        from lens_nexus_plugin import daemon_ipc

        self._require_proven_local(scope)
        await self._current(epoch, is_current)
        gateway_key = scope.gateway.rstrip("/")
        boot_id = daemon_ipc.peek_daemon_boot_id()
        decision_key = (gateway_key, scope.generation, boot_id)
        cached = self._auth_mode_cache.get(decision_key) if boot_id is not None else None
        if cached is not None:
            mode, enforced = cached
            if mode == "operator_token":
                return await self._acquire_via_operator_token(
                    scope, epoch, is_current, payload, expected_boot_id=boot_id
                )
            return await self._acquire_as_program(
                scope,
                epoch,
                is_current,
                payload,
                enforced=enforced,
                decision_key=decision_key,
                expected_boot_id=boot_id,
            )

        probe = await program_authority.probe_program_auth()
        await self._current(epoch, is_current)
        effective_boot = probe.boot_id or boot_id
        decision_key = (gateway_key, scope.generation, effective_boot)
        if probe.mode == "operator_fallback":
            if not program_authority.current_local_operator(probe):
                self._auth_mode_cache.clear()
                raise LocalOperatorUnavailable(
                    "Gateway recording unavailable: Nexus restarted during authentication"
                ) from None
            self._auth_mode_cache.record(
                decision_key, "operator_token", enforced=False, reason=probe.reason
            )
            return await self._acquire_via_operator_token(
                scope, epoch, is_current, payload, expected_boot_id=effective_boot
            )
        if probe.mode == "enforced_refused":
            raise TransientAuthError(
                probe.user_message or program_authority.enforced_guidance(probe.reason)
            ) from None
        if probe.mode == "unavailable":
            raise LocalOperatorUnavailable(
                f"Gateway recording unavailable: {probe.user_message or probe.reason}"
            ) from None
        return await self._acquire_as_program(
            scope,
            epoch,
            is_current,
            payload,
            enforced=probe.enforced,
            decision_key=decision_key,
            expected_boot_id=effective_boot,
        )

    async def _acquire_as_program(
        self,
        scope,
        epoch,
        is_current,
        payload,
        *,
        enforced: bool = True,
        decision_key: tuple[str, str | None, str | None] | None = None,
        expected_boot_id: str | None = None,
    ):
        """Exchange the Lens program token for one narrow credential family."""
        async def fetch(denied: str | None = None) -> str:
            self._require_proven_local(scope)
            await self._current(epoch, is_current)
            try:
                token = await program_authority.program_token(
                    scope.gateway.rstrip("/"), denied=denied
                )
            except ProgramUnavailable as error:
                message = f"Gateway recording unavailable: {error}"
                if error.reason in ("unavailable", "wrong_boot"):
                    raise LocalOperatorUnavailable(message) from None
                # Shown to the operator, and retried with back-off: a renewed
                # registration or sign-in must recover without a Lens restart.
                raise TransientAuthError(message) from None
            self._require_proven_local(scope)
            await self._current(epoch, is_current)
            if not _text(token):
                raise RecordingAuthError("Gateway recording unavailable: invalid program token")
            return token

        async def mint(token: str) -> dict:
            self._require_proven_local(scope)
            prog_token = OperatorToken(token, issued_by=scope.gateway, kind="program_token")
            return await self._request(
                scope, epoch, is_current, "POST", "/api/v1/auth/tokens",
                payload=payload, headers={PROGRAM_TOKEN_HEADER: prog_token}, mint=True,
                require_local_gateway=True,
            )

        async def handle_403(error: AuthHTTPError):
            from lens_nexus_plugin import daemon_ipc

            from lens.program_identity import LocalPolicyProbe, local_operator_caller

            if not enforced:
                if self._mint_attempts:
                    self._mint_attempts.pop()
                policy = LocalPolicyProbe(enforced, expected_boot_id or "", "gateway_refused_403")
                if local_operator_caller(
                    policy, policy.daemon_boot_id, daemon_ipc.peek_daemon_boot_id(),
                    policy.reason, purpose="gateway",
                ) is None:
                    self._auth_mode_cache.clear()
                    raise LocalOperatorUnavailable(
                        "Gateway recording unavailable: Nexus restarted during authentication"
                    ) from None
                if decision_key is not None:
                    self._auth_mode_cache.record(
                        decision_key,
                        "operator_token",
                        enforced=False,
                        reason="gateway_refused_403",
                    )
                return await self._acquire_via_operator_token(
                    scope, epoch, is_current, payload, expected_boot_id=expected_boot_id
                )
            self._refused_program(error)

        token = await fetch()
        viewer = program_authority.local_viewer()
        if not all(map(_identity_text, viewer)):
            raise RecordingAuthError("Gateway recording unavailable: invalid local-operator identity")
        try:
            result = await mint(token)
        except AuthHTTPError as error:
            if error.status == 403:
                return await handle_403(error)
            if error.status != 401:
                raise
            try:
                result = await mint(await fetch(denied=token))
            except AuthHTTPError as retry_error:
                if retry_error.status == 403:
                    return await handle_403(retry_error)
                raise
        if decision_key is not None:
            self._auth_mode_cache.record(
                decision_key, "program", enforced=enforced, reason="delegated"
            )
        return result, viewer

    async def _acquire_via_operator_token(
        self,
        scope,
        epoch,
        is_current,
        payload,
        *,
        expected_boot_id: str | None,
    ):
        """Legacy local-operator bootstrap when program auth is absent or unenforced."""
        from lens_nexus_plugin import daemon_ipc

        def _require_same_boot(returned_boot: str | None = None) -> None:
            current_boot = daemon_ipc.peek_daemon_boot_id()
            if (
                not expected_boot_id
                or current_boot != expected_boot_id
                or (returned_boot is not None and returned_boot != expected_boot_id)
            ):
                self._auth_mode_cache.clear()
                daemon_ipc.invalidate_operator_token()
                raise LocalOperatorUnavailable(
                    "Gateway recording unavailable: Nexus restarted during authentication"
                ) from None

        async def fetch_op(*, force_refresh: bool):
            self._require_proven_local(scope)
            _require_same_boot()
            await self._current(epoch, is_current)
            try:
                op = await daemon_ipc.fetch_operator_token(force_refresh=force_refresh)
            except daemon_ipc.DaemonIpcUnavailable as err:
                raise LocalOperatorUnavailable(
                    f"Gateway recording unavailable: {err}"
                ) from None
            self._require_proven_local(scope)
            _require_same_boot(getattr(op, "daemon_boot_id", None))
            await self._current(epoch, is_current)
            if (
                not _identity_text(getattr(op, "name", None))
                or not _identity_text(getattr(op, "project", None))
                or not _text(getattr(op, "token", None))
            ):
                raise RecordingAuthError("Gateway recording unavailable: invalid local-operator identity")
            return op

        op = await fetch_op(force_refresh=False)
        op_token = OperatorToken(op.token, issued_by=scope.gateway, kind="operator_token")
        local_identity = (op.name, op.project)
        try:
            self._require_proven_local(scope)
            _require_same_boot(op.daemon_boot_id)
            value = await self._request(
                scope, epoch, is_current, "POST", "/api/v1/auth/tokens",
                payload=payload, headers={OPERATOR_TOKEN_HEADER: op_token}, mint=True,
                require_local_gateway=True,
            )
            return value, local_identity
        except AuthHTTPError as error:
            if error.status != 401:
                raise
            op = await fetch_op(force_refresh=True)
            op_token = OperatorToken(op.token, issued_by=scope.gateway, kind="operator_token")
            local_identity = (op.name, op.project)
            self._require_proven_local(scope)
            _require_same_boot(op.daemon_boot_id)
            value = await self._request(
                scope, epoch, is_current, "POST", "/api/v1/auth/tokens",
                payload=payload, headers={OPERATOR_TOKEN_HEADER: op_token}, mint=True,
                require_local_gateway=True,
            )
            return value, local_identity

    def _refused_program(self, error: AuthHTTPError) -> None:
        """What a program may do changes with its registration and the operator's sign-in.

        So a refusal is retried with back-off instead of ending until a restart. No
        credential was issued, so it does not use up the hourly budget."""
        if self._mint_attempts:
            self._mint_attempts.pop()
        raise TransientAuthError(
            "Gateway refused Lens program access (HTTP 403). Open Settings -> Nexus to register Lens or sign in again."
        ) from None


class RecordingAuth(ScopedAuth):
    """Recording-only owner: fixed read scopes, private cache and pending work."""
