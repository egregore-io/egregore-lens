"""Typed, gateway-scoped HTTP transport."""

from __future__ import annotations

from typing import Any

import httpx

from ..config import NexusAuth, normalize_gateway_url
from ..errors import NexusAuthError, NexusUpstreamError, parse_gateway_error
from .observability import emit_transport_event, inject_transport_trace_header


def _inject_trace_header(headers: dict[str, str]) -> dict[str, str]:
    return inject_transport_trace_header(headers)


def _emit_http_error(
    *,
    method: str,
    path: str,
    message: str,
    status_code: int | None = None,
    code: str | None = None,
) -> None:
    emit_transport_event(
        event="lens.nexus.http_error",
        level="warn" if status_code and status_code < 500 else "error",
        component="lens.nexus",
        summary=f"{method} {path} failed: {message}",
        outcome="fail",
        error={
            "kind": "nexus_http_error",
            "code": code,
            "message": message,
            "http_status": status_code,
        },
        data={"method": method, "path": path},
    )


class HttpTransport:
    def __init__(
        self,
        gateway: str,
        *,
        auth: NexusAuth | None = None,
        timeout: float = 5.0,
        client_transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.gateway = normalize_gateway_url(gateway)
        self.auth = (auth or NexusAuth()).bound_to(self.gateway)
        self.timeout = timeout
        self._client_transport = client_transport

    @property
    def write_authenticated(self) -> bool:
        return self.auth.write_authenticated_for(self.gateway)

    async def get(
        self,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        anonymous: bool = False,
    ) -> Any:
        return await self.request(
            "GET", path, params=params, anonymous=anonymous
        )

    async def post(
        self,
        path: str,
        payload: dict[str, Any],
        *,
        headers: dict[str, str] | None = None,
        expected_status: int | tuple[int, ...] | None = None,
    ) -> Any:
        return await self.request(
            "POST",
            path,
            json=payload,
            headers=headers,
            expected_status=expected_status,
        )

    async def patch(self, path: str, payload: dict[str, Any]) -> Any:
        return await self.request("PATCH", path, json=payload)

    async def put(self, path: str, payload: dict[str, Any]) -> Any:
        return await self.request("PUT", path, json=payload)

    async def delete(
        self, path: str, *, params: dict[str, Any] | None = None
    ) -> Any:
        return await self.request("DELETE", path, params=params)

    async def request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        expected_status: int | tuple[int, ...] | None = None,
        anonymous: bool = False,
    ) -> Any:
        normalized_method = method.upper()
        if normalized_method != "GET" and not self.write_authenticated:
            raise NexusAuthError(
                "Sign in to use this gateway — no write credentials are "
                "stored for it."
            )
        request_headers = self.auth.headers_for(self.gateway, anonymous=anonymous)
        if headers:
            request_headers = {**request_headers, **headers}
        request_headers = _inject_trace_header(request_headers)
        from ..outbound_guard import open_httpx_client

        try:
            async with open_httpx_client(
                base_url=self.gateway,
                headers=request_headers,
                timeout=self.timeout,
                transport=self._client_transport,
            ) as client:
                response = await client.request(
                    normalized_method,
                    path,
                    params=params,
                    json=json,
                )
        except httpx.HTTPError as error:
            _emit_http_error(
                method=normalized_method,
                path=path,
                message=f"{type(error).__name__}: {error}",
            )
            raise NexusUpstreamError(
                "Nexus Gateway is unreachable. Check that it is running and try again.",
                path=path,
            ) from error
        if response.status_code >= 400:
            detail = parse_gateway_error(response.text)
            status_fallback = {
                400: "The request was not valid.",
                401: "Sign in to Nexus Gateway to continue.",
                403: "Permission denied by Nexus Gateway.",
                404: "Requested resource was not found on Nexus Gateway.",
                409: "Request conflicted with current state.",
            }.get(
                response.status_code,
                f"Nexus Gateway request failed (HTTP {response.status_code}).",
            )
            human_detail = detail.message or status_fallback
            _emit_http_error(
                method=normalized_method,
                path=path,
                message=human_detail,
                status_code=response.status_code,
                code=detail.code,
            )
            raise NexusUpstreamError(
                human_detail,
                status_code=response.status_code,
                path=path,
                error_code=detail.code,
                error_message=detail.message,
                error_name=detail.name,
                thread_id=detail.thread_id,
            )
        if expected_status is not None:
            allowed = (
                (expected_status,)
                if isinstance(expected_status, int)
                else expected_status
            )
            if response.status_code not in allowed:
                raise NexusUpstreamError(
                    f"nexus gateway returned unexpected status {response.status_code} on {path}",
                    status_code=response.status_code,
                    path=path,
                )
        if not response.content:
            return {}
        try:
            return response.json()
        except ValueError as error:
            raise NexusUpstreamError(
                f"nexus gateway returned invalid JSON on {path}", path=path
            ) from error
