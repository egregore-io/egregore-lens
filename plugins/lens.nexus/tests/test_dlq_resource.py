"""Dead-letter queue routes Lens uses for Retry / X on a dead-lettered prompt."""

from __future__ import annotations

import httpx
import pytest
from pydantic import ValidationError

from lens_nexus import Nexus
from lens_nexus.errors import NexusError
from lens_nexus_plugin.bridge_models import NexusDlqArgs


def _nexus(handler):
    return Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(handler),
    )


@pytest.mark.asyncio
async def test_retry_posts_and_discard_deletes_the_exact_dlq_entry() -> None:
    seen: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path))
        return httpx.Response(200, json={"count": 1, "inFlightIds": ["dlq_cmd_1"]})

    nexus = _nexus(handler)
    assert await nexus.dlq.retry("dlq_cmd_1") == {"count": 1, "inFlightIds": ["dlq_cmd_1"]}
    assert await nexus.dlq.discard("dlq_cmd_1") == {"count": 1, "inFlightIds": ["dlq_cmd_1"]}
    assert seen == [
        ("POST", "/api/v1/dlq/dlq_cmd_1/retry"),
        ("DELETE", "/api/v1/dlq/dlq_cmd_1"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("bad", ["cmd_1", "dlq_", "dlq_../x", "dlq_a/b", "dlq_a?b"])
async def test_refuses_ids_that_are_not_a_dlq_entry(bad: str) -> None:
    calls: list[httpx.Request] = []
    nexus = _nexus(lambda request: calls.append(request) or httpx.Response(200, json={}))
    with pytest.raises(NexusError, match="invalid dead-letter id"):
        await nexus.dlq.retry(bad)
    assert calls == []


@pytest.mark.asyncio
async def test_gateway_failure_and_malformed_ack_surface_as_errors() -> None:
    failing = _nexus(lambda request: httpx.Response(503, json={"error": "daemon unavailable"}))
    with pytest.raises(NexusError):
        await failing.dlq.discard("dlq_cmd_1")
    malformed = _nexus(lambda request: httpx.Response(200, json={"ok": True}))
    with pytest.raises(NexusError, match="invalid dead-letter acknowledgement"):
        await malformed.dlq.retry("dlq_cmd_1")


def test_bridge_args_bind_the_dlq_id_to_its_command() -> None:
    base = {
        "name": "integrator",
        "sessionId": "s_integrator",
        "gateway": "http://g",
        "sourceGeneration": "source",
        "commandId": "cmd_1",
    }
    assert NexusDlqArgs.model_validate({**base, "inFlightId": "dlq_cmd_1"}).agent_id is None
    with pytest.raises(ValidationError):
        NexusDlqArgs.model_validate({**base, "inFlightId": "dlq_cmd_other"})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status,message",
    [
        (404, "no route for POST /api/v1/dlq/dlq_cmd_1/retry"),
        (404, "no route"),
        (405, "method POST not allowed on /api/v1/dlq/dlq_cmd_1/retry"),
    ],
)
async def test_gateway_without_dlq_routes_reports_unsupported(status: int, message: str) -> None:
    # Nexus 8.3.71.x router: fail(404, `no route for ${method} ${path}`) -> {error:{code,message}}.
    nexus = _nexus(lambda request: httpx.Response(
        status, json={"error": {"code": "not_found", "message": message}}))
    assert await nexus.dlq.retry("dlq_cmd_1") == {"count": 0, "inFlightIds": [], "unsupported": True}
    assert await nexus.dlq.discard("dlq_cmd_1") == {"count": 0, "inFlightIds": [], "unsupported": True}


@pytest.mark.asyncio
async def test_missing_dlq_entry_404_stays_an_error() -> None:
    nexus = _nexus(lambda request: httpx.Response(
        404, json={"error": {"code": "not_found", "message": "dead-letter entry not found"}}))
    with pytest.raises(NexusError, match="dead-letter entry not found"):
        await nexus.dlq.retry("dlq_cmd_1")
