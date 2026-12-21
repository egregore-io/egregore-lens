"""Peer link versions, the DM queue count and queued-DM delivery state survive
the Python wire models and the plugin bridge models (nothing is dropped)."""

from __future__ import annotations

import httpx
import pytest

from lens_nexus import Nexus
from lens_nexus_plugin.bridge_models import (
    NexusDmAgentResult,
    NexusHistoryResult,
    NexusLinkDetailResult,
    NexusLinksListResult,
)

GATEWAY = "http://127.0.0.1:4551"

LINK = {
    "node": "laptop",
    "linkId": "l_1",
    "direction": "outbound",
    "mode": "talk",
    "approvalState": "approved",
    "ownerName": "Outpost",
    "generation": 3,
    "status": "disconnected",
    "rosterSynced": False,
    "rosterRevision": 4,
    "remoteNexusVersion": "0.2.4",
    "remoteAgentCount": 2,
    "queuedDmCount": 3,
    "createdAt": 1,
    "updatedAt": 2,
}


def _nexus(routes: dict[tuple[str, str], tuple[int, object]]) -> Nexus:
    def handler(request: httpx.Request) -> httpx.Response:
        status, body = routes[(request.method, request.url.path)]
        return httpx.Response(status, json=body)

    return Nexus(gateway=GATEWAY, bearer="token", client_transport=httpx.MockTransport(handler))


@pytest.mark.asyncio
async def test_links_list_and_detail_carry_versions_and_queue_count():
    nexus = _nexus({
        ("GET", "/api/v1/links"): (200, {
            "node": "desktop", "ownerName": "Overseer", "fingerprint": "ab12",
            "localNexusVersion": "0.2.5", "links": [LINK],
        }),
        ("GET", "/api/v1/links/laptop"): (200, {
            "link": LINK, "localNexusVersion": "0.2.5",
            "sharedThreads": [], "remoteAgents": [], "inUse": [],
        }),
    })
    page = await nexus.links.list()
    bridged = NexusLinksListResult.model_validate(page.model_dump(by_alias=True)).model_dump(by_alias=True)
    assert bridged["localNexusVersion"] == "0.2.5"
    assert bridged["links"][0]["remoteNexusVersion"] == "0.2.4"
    assert bridged["links"][0]["queuedDmCount"] == 3

    detail = await nexus.links.detail("laptop")
    bridged_detail = NexusLinkDetailResult.model_validate(
        detail.model_dump(by_alias=True)
    ).model_dump(by_alias=True)
    assert bridged_detail["localNexusVersion"] == "0.2.5"
    assert bridged_detail["link"]["remoteNexusVersion"] == "0.2.4"
    assert bridged_detail["link"]["queuedDmCount"] == 3


@pytest.mark.asyncio
async def test_older_gateway_fields_stay_absent_not_invented():
    old_link = {key: value for key, value in LINK.items() if key not in ("remoteNexusVersion", "queuedDmCount")}
    nexus = _nexus({("GET", "/api/v1/links"): (200, {"node": "desktop", "links": [old_link]})})
    bridged = NexusLinksListResult.model_validate(
        (await nexus.links.list()).model_dump(by_alias=True)
    ).model_dump(by_alias=True)
    assert "localNexusVersion" not in bridged
    # Absent queuedDmCount tells the UI this Gateway cannot queue: never a made-up 0.
    assert "queuedDmCount" not in bridged["links"][0]
    assert "remoteNexusVersion" not in bridged["links"][0]


@pytest.mark.asyncio
async def test_queued_dm_201_is_accepted_with_waiting_reason():
    nexus = _nexus({("POST", "/api/v1/messages"): (201, {
        "messageId": "m_q1", "queued": True, "deliveryStatus": "waiting_for_peer",
        "waitingReason": "waiting for Outpost's machine",
    })})
    sent = await nexus.messages.dm_agent("a_echo", "hello", name="echo@laptop", idempotency_key="k1")
    result = NexusDmAgentResult(
        status="accepted",
        messageId=sent.message_id,
        queued=sent.queued,
        deliveryStatus=sent.delivery_status,
        waitingReason=sent.waiting_reason,
    ).model_dump(by_alias=True)
    assert result == {
        "status": "accepted",
        "messageId": "m_q1",
        "reason": "",
        "queued": True,
        "deliveryStatus": "waiting_for_peer",
        "waitingReason": "waiting for Outpost's machine",
    }


@pytest.mark.asyncio
async def test_ordinary_dm_ack_has_no_queue_fields():
    nexus = _nexus({("POST", "/api/v1/messages"): (201, {"messageId": "m_1"})})
    sent = await nexus.messages.dm_agent("a_echo", "hello")
    dumped = NexusDmAgentResult(
        status="accepted", messageId=sent.message_id, queued=sent.queued,
        deliveryStatus=sent.delivery_status, waitingReason=sent.waiting_reason,
    ).model_dump(by_alias=True)
    assert dumped == {"status": "accepted", "messageId": "m_1", "reason": ""}


@pytest.mark.asyncio
async def test_dm_history_keeps_delivery_state_when_the_gateway_sends_it():
    nexus = _nexus({("GET", "/api/v1/dms/echo/history"): (200, [
        {"messageId": "m_q1", "from": "overseer", "when": 1, "body": "a",
         "deliveryStatus": "waiting_for_peer", "waitingReason": "waiting for Outpost's machine"},
        {"messageId": "m_q2", "from": "overseer", "when": 2, "body": "b",
         "deliveryStatus": "not_delivered", "deliveryError": "peer refused the DM"},
        {"messageId": "m_q3", "from": "overseer", "when": 3, "body": "c"},
    ])})
    page = await nexus.messages.dm_history("echo")
    entries = NexusHistoryResult.model_validate(page.model_dump(by_alias=True)).model_dump(by_alias=True)["entries"]
    assert entries[0]["deliveryStatus"] == "waiting_for_peer"
    assert entries[0]["waitingReason"] == "waiting for Outpost's machine"
    assert entries[1]["deliveryStatus"] == "not_delivered"
    assert entries[1]["deliveryError"] == "peer refused the DM"
    assert "deliveryStatus" not in entries[2]
