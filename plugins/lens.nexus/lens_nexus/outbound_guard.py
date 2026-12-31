"""Single outbound connection guard for HTTP, SSE, and WebSocket traffic.

Every outbound httpx client, aiohttp session, WebSocket connect, and in-band
WebSocket auth.refresh frame goes through this module. Credentials minted via
the local-operator proof path carry an immutable OperatorProof(token, issued_by)
directly on the credential value — never in a bounded global list — and are
materialized into plain wire strings ONLY inside this guard after verifying the
one invariant:

    issued_by == actual_target == current_discovered_gateway
"""
from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

import aiohttp
import httpx


_CURRENT_ORIGIN_GETTER: Callable[[], str | None] | None = None


class OperatorAddressChangedError(RuntimeError):
    """Raised when an operator proof does not match both target and daemon discovery."""


class OperatorGatewayUnavailableError(RuntimeError):
    """Raised when local daemon discovery temporarily reports no live Gateway
    (for example during a Nexus restart). Credentials are still withheld before
    any network I/O, while stream readers back off and retry instead of stopping."""


@dataclass(frozen=True)
class OperatorProof:
    token: str = field(repr=False)
    issued_by: str
    kind: str = "bearer"  # "bearer" | "operator_token"


class OperatorToken(str):
    """Operator-derived credential string carrying its immutable OperatorProof."""

    __slots__ = ("proof",)
    proof: OperatorProof

    def __new__(cls, token: str, *, issued_by: str, kind: str = "bearer") -> "OperatorToken":
        origin = normalize_origin(issued_by)
        if origin is None:
            raise OperatorAddressChangedError("Gateway address changed, sign in anew")
        obj = super().__new__(cls, str(token))
        obj.proof = OperatorProof(token=str(token), issued_by=origin, kind=kind)
        return obj


class _OperatorHeaderValue(str):
    """Authorization/operator header carrying immutable OperatorProof until guarded dispatch."""

    __slots__ = ("proof",)
    proof: OperatorProof

    def __new__(cls, rendered: str, proof: OperatorProof) -> "_OperatorHeaderValue":
        obj = super().__new__(cls, rendered)
        obj.proof = proof
        return obj


def set_current_gateway_origin_getter(getter: Callable[[], str | None]) -> None:
    global _CURRENT_ORIGIN_GETTER
    _CURRENT_ORIGIN_GETTER = getter


def normalize_origin(url: object) -> str | None:
    if url is None:
        return None
    text = str(url).strip()
    if not text:
        return None
    parts = urlsplit(text)
    scheme = parts.scheme.lower()
    if scheme == "ws":
        scheme = "http"
    elif scheme == "wss":
        scheme = "https"
    if scheme not in ("http", "https") or not parts.netloc:
        return None
    host = (parts.hostname or "").lower()
    if not host:
        return None
    try:
        port = parts.port
    except ValueError:
        return None
    if port is None:
        port = 443 if scheme == "https" else 80
    if port <= 0 or port > 65535:
        return None
    host_fmt = f"[{host}]" if ":" in host else host
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        return f"{scheme}://{host_fmt}"
    return f"{scheme}://{host_fmt}:{port}"


def proof_of(value: object) -> OperatorProof | None:
    if isinstance(value, OperatorProof):
        return value
    proof = getattr(value, "proof", None)
    return proof if isinstance(proof, OperatorProof) else None


def authorization_header(bearer: str | OperatorProof) -> str:
    """Wrap an operator-derived bearer so its OperatorProof rides with the header
    until outbound_guard verifies and materializes it."""
    proof = proof_of(bearer)
    if proof is not None:
        return _OperatorHeaderValue(f"Bearer {proof.token}", proof)
    return f"Bearer {bearer}"


def classify_operator_proof(
    proof: OperatorProof,
    target_url: object,
    *,
    current_origin_getter: Callable[[], str | None] | None = None,
) -> str:
    """Classify an operator proof against `target_url` and current daemon discovery.

    Returns:
      - ``"valid"`` when ``issued_by == actual_target == current_discovered_gateway``.
      - ``"unavailable"`` when ``issued_by == actual_target`` (valid origin) and
        daemon discovery is temporarily absent / has no live PID (e.g. restarting).
      - ``"drifted"`` on any mismatch, invalid origin, or missing discovery getter.
    """
    issued_origin = normalize_origin(proof.issued_by)
    target_origin = normalize_origin(target_url)
    if issued_origin is None or target_origin is None or issued_origin != target_origin:
        return "drifted"
    getter = current_origin_getter or _CURRENT_ORIGIN_GETTER
    if getter is None:
        return "drifted"
    current_origin = normalize_origin(getter())
    if current_origin is None:
        return "unavailable"
    if current_origin != issued_origin:
        return "drifted"
    return "valid"


def is_proof_valid_for(
    proof: OperatorProof,
    target_url: object,
    *,
    current_origin_getter: Callable[[], str | None] | None = None,
) -> bool:
    """True iff issued_by == actual_target == current_discovered_gateway."""
    return (
        classify_operator_proof(
            proof, target_url, current_origin_getter=current_origin_getter
        )
        == "valid"
    )


def verify_operator_proof(
    proof: OperatorProof,
    target_url: object,
    *,
    on_drift: Callable[[], Any] | None = None,
) -> None:
    status = classify_operator_proof(proof, target_url)
    if status == "valid":
        return
    if status == "unavailable":
        raise OperatorGatewayUnavailableError(
            "Local Nexus Gateway is temporarily unavailable"
        )
    if on_drift is not None:
        try:
            on_drift()
        except Exception:
            pass
    raise OperatorAddressChangedError("Gateway address changed, sign in anew")


def _materialize_headers(
    target_url: object,
    headers: Mapping[str, Any] | None,
    *,
    on_drift: Callable[[], Any] | None = None,
) -> tuple[dict[str, str] | None, tuple[OperatorProof, ...]]:
    if headers is None:
        return None, ()
    rendered: dict[str, str] = {}
    proofs: list[OperatorProof] = []
    for key, value in headers.items():
        proof = proof_of(value)
        if proof is not None:
            verify_operator_proof(proof, target_url, on_drift=on_drift)
            proofs.append(proof)
            if isinstance(value, OperatorProof):
                rendered[key] = f"Bearer {proof.token}" if proof.kind == "bearer" else proof.token
            else:
                rendered[key] = str(value)
        else:
            rendered[key] = value
    return rendered, tuple(proofs)


def materialize_ws_refresh_bearer(
    target_url: object,
    bearer: str | OperatorProof,
    *,
    on_drift: Callable[[], Any] | None = None,
) -> str:
    """Verify an in-band WebSocket auth.refresh bearer before sending on the wire."""
    proof = proof_of(bearer)
    if proof is not None:
        verify_operator_proof(proof, target_url, on_drift=on_drift)
        return proof.token
    return str(bearer)


def build_httpx_request(
    method: str,
    url: str,
    *,
    headers: Mapping[str, Any] | None = None,
    params: Mapping[str, Any] | None = None,
    json: Any = None,
    extensions: Mapping[str, Any] | None = None,
    proof: OperatorProof | None = None,
) -> httpx.Request:
    """Build an httpx.Request while preserving OperatorProof in request.extensions
    until the shared outbound guard verifies it right before dispatch."""
    attached_proof = proof
    rendered_headers: dict[str, str] | None = None
    if headers is not None:
        rendered_headers = {}
        for key, value in headers.items():
            p = proof_of(value)
            if p is not None:
                if attached_proof is None:
                    attached_proof = p
                rendered_headers[key] = (
                    f"Bearer {p.token}"
                    if isinstance(value, OperatorProof) and p.kind == "bearer"
                    else (p.token if isinstance(value, OperatorProof) else str(value))
                )
            else:
                rendered_headers[key] = value
    ext = dict(extensions) if extensions is not None else {}
    if attached_proof is not None:
        ext["operator_proof"] = attached_proof
    return httpx.Request(
        method,
        url,
        headers=rendered_headers,
        params=params,
        json=json,
        extensions=ext or None,
    )


async def send_guarded_httpx_request(
    client: httpx.AsyncClient,
    request: httpx.Request,
    *,
    proof: OperatorProof | None = None,
    on_drift: Callable[[], Any] | None = None,
    **send_kwargs: Any,
) -> httpx.Response:
    """Single guarded dispatch for pre-built httpx.Request objects.
    Verifies OperatorProof against request.url and current discovery with zero
    awaits between the check and client.send()."""
    ext_proof = request.extensions.get("operator_proof") if isinstance(request.extensions, dict) else None
    effective_proof = proof if proof is not None else (ext_proof if isinstance(ext_proof, OperatorProof) else None)
    if effective_proof is not None:
        verify_operator_proof(effective_proof, str(request.url), on_drift=on_drift)
    for value in request.headers.values():
        hdr_proof = proof_of(value)
        if hdr_proof is not None:
            verify_operator_proof(hdr_proof, str(request.url), on_drift=on_drift)
    return await client.send(request, **send_kwargs)


def open_httpx_client(
    *,
    url: object | None = None,
    proof: OperatorProof | None = None,
    on_drift: Callable[[], Any] | None = None,
    client_cls: Any = None,
    **kwargs: Any,
) -> httpx.AsyncClient:
    """Single constructor for outbound httpx.AsyncClient instances."""
    base_url = url if url is not None else kwargs.get("base_url")
    captured_proofs: list[OperatorProof] = []
    if proof is not None:
        if base_url is not None:
            verify_operator_proof(proof, base_url, on_drift=on_drift)
        captured_proofs.append(proof)
    if "headers" in kwargs and kwargs["headers"] is not None:
        if base_url is not None:
            rendered, header_proofs = _materialize_headers(
                base_url, kwargs["headers"], on_drift=on_drift
            )
            kwargs["headers"] = rendered
            captured_proofs.extend(header_proofs)
        else:
            rendered = {}
            for key, value in kwargs["headers"].items():
                p = proof_of(value)
                if p is not None:
                    captured_proofs.append(p)
                    rendered[key] = (
                        f"Bearer {p.token}"
                        if isinstance(value, OperatorProof) and p.kind == "bearer"
                        else (p.token if isinstance(value, OperatorProof) else str(value))
                    )
                else:
                    rendered[key] = value
            kwargs["headers"] = rendered

    existing_hooks = kwargs.get("event_hooks")
    merged_hooks: dict[str, list[Any]] = {}
    if isinstance(existing_hooks, dict):
        for k, v in existing_hooks.items():
            merged_hooks[k] = list(v)

    async def _guard_httpx_request(request: httpx.Request) -> None:
        target = str(request.url)
        for held_proof in captured_proofs:
            verify_operator_proof(held_proof, target, on_drift=on_drift)
        ext_proof = request.extensions.get("operator_proof") if isinstance(request.extensions, dict) else None
        if isinstance(ext_proof, OperatorProof):
            verify_operator_proof(ext_proof, target, on_drift=on_drift)
        for value in request.headers.values():
            req_proof = proof_of(value)
            if req_proof is not None:
                verify_operator_proof(req_proof, target, on_drift=on_drift)

    req_hooks = merged_hooks.get("request", [])
    req_hooks.insert(0, _guard_httpx_request)
    merged_hooks["request"] = req_hooks
    kwargs["event_hooks"] = merged_hooks
    ctor = client_cls if client_cls is not None else httpx.AsyncClient
    return ctor(**kwargs)


def open_aiohttp_session(
    url: object,
    *,
    headers: Mapping[str, Any] | None = None,
    proof: OperatorProof | None = None,
    on_drift: Callable[[], Any] | None = None,
    **kwargs: Any,
) -> aiohttp.ClientSession:
    """Single constructor for outbound aiohttp.ClientSession instances."""
    captured_proofs: list[OperatorProof] = []
    if proof is not None:
        verify_operator_proof(proof, url, on_drift=on_drift)
        captured_proofs.append(proof)
    if headers is not None:
        rendered, header_proofs = _materialize_headers(url, headers, on_drift=on_drift)
        kwargs["headers"] = rendered
        captured_proofs.extend(header_proofs)
    session = aiohttp.ClientSession(**kwargs)
    if captured_proofs:
        try:
            setattr(session, "_outbound_guard_proofs", tuple(captured_proofs))
        except Exception:
            pass
    return session


def validate_loopback_origin(url: object) -> str | None:
    """Strictly validate a clean loopback Gateway origin (no path, query, fragment,
    userinfo, or non-loopback host) before issuing any unauthenticated probe."""
    if type(url) is not str:
        return None
    trimmed = url.strip()
    if not trimmed or "#" in trimmed or "?" in trimmed:
        return None
    try:
        parsed = httpx.URL(trimmed)
        canonical = str(parsed.copy_with(path="/")).rstrip("/")
    except (TypeError, ValueError, httpx.InvalidURL):
        return None
    if (
        parsed.scheme not in ("http", "https")
        or (parsed.host or "").lower() not in ("localhost", "127.0.0.1", "::1")
        or parsed.userinfo
        or parsed.query
        or parsed.fragment
        or parsed.raw_path not in (b"", b"/")
        or trimmed not in (canonical, canonical + "/")
    ):
        return None
    port = parsed.port
    if port is None:
        port = 443 if parsed.scheme == "https" else 80
    if port <= 0 or port > 65535:
        return None
    return canonical


def probe_local_gateway_json(
    url: object,
    path: str,
    *,
    timeout: float = 0.5,
    max_bytes: int = 4096,
) -> dict[str, Any] | None:
    """Unauthenticated synchronous loopback JSON probe through the shared guard.

    Enforces strict loopback origin validation, trust_env=False (no environment
    proxies or netrc), follow_redirects=False, zero auth/cookies, and bounded body read."""
    import json

    origin = validate_loopback_origin(url)
    if origin is None or not path.startswith("/"):
        return None
    try:
        with httpx.Client(
            timeout=timeout,
            trust_env=False,
            follow_redirects=False,
        ) as client:
            with client.stream("GET", origin + path) as resp:
                if not (200 <= resp.status_code < 300):
                    return None
                buf = bytearray()
                for chunk in resp.iter_bytes():
                    remaining = max_bytes - len(buf)
                    if remaining <= 0:
                        break
                    buf.extend(chunk[:remaining])
                    if len(buf) >= max_bytes:
                        break
        payload = json.loads(bytes(buf))
        return payload if isinstance(payload, dict) else None
    except (httpx.HTTPError, OSError, ValueError, UnicodeError):
        return None


def open_ws_connect(
    session: aiohttp.ClientSession,
    url: str,
    *,
    headers: Mapping[str, Any] | None = None,
    proof: OperatorProof | None = None,
    on_drift: Callable[[], Any] | None = None,
    **kwargs: Any,
) -> Any:
    """Single outbound WebSocket connect wrapper with pre-connect operator-proof guard."""
    if proof is not None:
        verify_operator_proof(proof, url, on_drift=on_drift)
    for session_proof in getattr(session, "_outbound_guard_proofs", ()):
        verify_operator_proof(session_proof, url, on_drift=on_drift)
    if headers is not None:
        rendered, _ = _materialize_headers(url, headers, on_drift=on_drift)
        kwargs["headers"] = rendered
    return session.ws_connect(url, **kwargs)
