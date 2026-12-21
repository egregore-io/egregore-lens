from __future__ import annotations

import asyncio
import json
from dataclasses import replace

import httpx
import pytest

from lens_nexus import Nexus


GATEWAY = "http://127.0.0.1:4551"
PROOF = dict(
    agent_id="a_clerk", session_id="s_clerk", gateway=GATEWAY,
    client_message_id="original", command_id="cmd_original",
    command_seq=20, command_revision=4,
)


def event(**changes):
    # commandKind is the joined CURRENT kind, not immutable admission mode.
    return dict(
        seq=10, sessionId="s_clerk", commandId="cmd_original",
        clientMessageId="original", commandKind="harness.steer",
        callerName="Director", callerSessionId="s_director", callerAgentId=None,
        callerPrincipalId="h_director", callerKind="local.human", state="queued",
        mode="queue", revision=1, correlationOwned=True,
    ) | changes


def page(events=None, **changes):
    return dict(events=[event()] if events is None else events,
                nextSeq=20, latestSeq=20, gap=False) | changes


def client_for(payload):
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, content=json.dumps(payload),
                              headers={"content-type": "application/json"})

    return Nexus(gateway=GATEWAY, bearer="token",
                 client_transport=httpx.MockTransport(handler)), requests


async def prove(nexus, **changes):
    method = getattr(nexus.sessions, "prove_prompt_origin", None)
    assert callable(method), "SessionsResource must expose read-only prompt-origin proof"
    return await method(**(PROOF | changes))


@pytest.mark.asyncio
async def test_legacy_unmapped_prompt_promotion_uses_immutable_mode_without_stream_effects():
    nexus, requests = client_for(page())
    bound = nexus.sessions.bind(agent_id="a_clerk", session_id="s_clerk")
    bound.stream.enqueue_input("original text", client_message_id="original")
    pending = bound.stream.pending_ids
    outbound = bound.stream.outbound_size

    assert await prove(nexus) is True
    assert len(requests) == 1
    assert requests[0].method == "GET"
    assert requests[0].url.path == "/api/conversation/prompt"
    assert dict(requests[0].url.params) == {"eventsAfter": "0"}
    assert requests[0].headers["Authorization"] == "Bearer token"
    assert bound.stream.pending_ids == pending
    assert bound.stream.outbound_size == outbound
    assert bound.stream.prompt_outcome("original") is None
    assert bound.stream.queue_snapshot() is None


@pytest.mark.asyncio
@pytest.mark.parametrize("changes", [
    {"mode": "redirect"}, {"state": "started"}, {"state": "completed"},
    {"sessionId": "s_other"}, {"clientMessageId": "other"},
    {"commandId": "cmd_other"}, {"correlationOwned": False},
    {"correlationOwned": None}, {"correlationOwned": 1},
    {"seq": 20}, {"seq": 21}, {"revision": 4}, {"revision": 5},
])
async def test_non_origin_foreign_unowned_or_nonprior_event_is_not_proof(changes):
    nexus, _ = client_for(page([event(**changes)]))
    assert await prove(nexus) is False


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["interrupt", "compact"])
@pytest.mark.parametrize("state", ["queued", "claimed", "started", "completed", "failed", "cancelled"])
@pytest.mark.parametrize("position", ["before", "after"])
async def test_native_control_events_do_not_invalidate_mixed_prompt_origin_page(mode, state, position):
    # The daemon insert/update triggers emit all four modes into this GLOBAL
    # ledger. Control commands need not carry a client message correlation.
    control = event(
        seq=900 if position == "before" else 988,
        commandId="cmd_control", clientMessageId=None,
        commandKind=f"harness.{mode}", mode=mode, state=state,
    )
    target = [
        event(seq=919, revision=1),
        event(seq=920, revision=2, mode="redirect"),
        event(seq=921, revision=3, mode="redirect", state="claimed"),
        event(seq=922, revision=4, mode="redirect", state="started"),
        event(seq=923, revision=5, mode="redirect", state="completed"),
    ]
    events = [control, *target] if position == "before" else [*target, control]
    nexus, _ = client_for(page(events, nextSeq=988, latestSeq=988))
    assert await prove(nexus, command_seq=923, command_revision=5) is True


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["interrupt", "compact"])
async def test_native_control_mode_is_never_prompt_origin_itself(mode):
    nexus, _ = client_for(page([event(mode=mode, commandKind=f"harness.{mode}")]))
    assert await prove(nexus) is False


@pytest.mark.asyncio
@pytest.mark.parametrize("changes", [{"mode": "unknown"}, {"state": "unknown"}])
async def test_unknown_native_event_schema_still_fails_closed(changes):
    nexus, _ = client_for(page([event(), event(seq=11, **changes)]))
    assert await prove(nexus) is False


@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["seq", "revision"])
@pytest.mark.parametrize("value", [None, True, False, "1", 1.0, 0, -1, 2**53])
async def test_event_numbers_are_strict_positive_safe_integers(key, value):
    nexus, _ = client_for(page([event(**{key: value})]))
    assert await prove(nexus) is False


@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["command_seq", "command_revision"])
@pytest.mark.parametrize("value", [None, True, False, "20", 20.0, 0, -1, 2**53])
async def test_invalid_current_command_ordering_never_reads(key, value):
    nexus, requests = client_for(page())
    assert await prove(nexus, **{key: value}) is False
    assert requests == []


@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["agent_id", "session_id", "client_message_id", "command_id"])
@pytest.mark.parametrize("value", [None, "", " ", "bad\nvalue", "bad\ud800", "x" * 257])
async def test_incomplete_or_malformed_exact_identity_never_reads(key, value):
    nexus, requests = client_for(page())
    assert await prove(nexus, **{key: value}) is False
    assert requests == []


@pytest.mark.asyncio
async def test_malformed_unicode_event_is_not_proof():
    nexus, _ = client_for(page([event(clientMessageId="bad\ud800")]))
    assert await prove(nexus) is False


@pytest.mark.asyncio
@pytest.mark.parametrize("mutation", ["gateway", "auth", "generation", "inactive"])
@pytest.mark.parametrize("phase", ["transport", "response"])
async def test_source_is_frozen_before_every_await(monkeypatch, mutation, phase):
    nexus, requests = client_for(page())
    transport = await nexus._transport()

    def rotate():
        if mutation == "gateway":
            nexus._gateway = "http://127.0.0.1:4999"
        elif mutation == "auth":
            nexus.auth = replace(nexus.auth, bearer="rotated")
        elif mutation == "generation":
            nexus.sessions.source_generation = "replacement"
        else:
            nexus.sessions.invalidate()

    if phase == "transport":
        async def rotated_transport():
            rotate()
            return transport
        monkeypatch.setattr(nexus, "_transport", rotated_transport)
    else:
        async def handler(request):
            requests.append(request)
            rotate()
            return httpx.Response(200, json=page())
        transport._client_transport = httpx.MockTransport(handler)

    assert await prove(nexus) is False
    assert len(requests) == (0 if phase == "transport" else 1)


@pytest.mark.asyncio
@pytest.mark.parametrize("mutation", ["requested_gateway", "transport_gateway", "transport_auth", "unbound_auth", "anonymous"])
async def test_foreign_or_unauthenticated_source_never_reads(mutation):
    nexus, requests = client_for(page())
    transport = await nexus._transport()
    changes = {}
    if mutation == "requested_gateway":
        changes["gateway"] = "http://127.0.0.1:4999"
    elif mutation == "transport_gateway":
        transport.gateway = "http://127.0.0.1:4999"
    elif mutation == "transport_auth":
        transport.auth = replace(transport.auth, bearer="other")
    elif mutation == "unbound_auth":
        nexus.auth = replace(nexus.auth, gateway=None)
        transport.auth = nexus.auth
    else:
        nexus.auth = replace(nexus.auth, bearer=None)
        transport.auth = nexus.auth
    assert await prove(nexus, **changes) is False
    assert requests == []


@pytest.mark.asyncio
@pytest.mark.parametrize("rotation", [None, "before", "after", "missing"])
async def test_integration_transport_private_auth_is_supported_and_still_frozen(rotation):
    nexus, requests = client_for(page())
    delegate = await nexus._transport()

    class IntegrationTransport:
        # The plugin adapter exposes _auth, unlike portable HttpTransport.auth.
        def __init__(self):
            self.gateway = delegate.gateway
            self._auth = delegate.auth

        async def get(self, path, *, params=None, anonymous=False):
            payload = await delegate.get(path, params=params, anonymous=anonymous)
            if rotation == "after":
                self._auth = replace(self._auth, bearer="rotated")
            return payload

    transport = IntegrationTransport()
    assert not hasattr(transport, "auth")
    if rotation == "before":
        transport._auth = replace(transport._auth, bearer="rotated")
    elif rotation == "missing":
        del transport._auth
    nexus._http = transport

    assert await prove(nexus) is (rotation is None)
    assert len(requests) == (0 if rotation in ("before", "missing") else 1)
    if requests:
        assert requests[0].method == "GET"
        assert dict(requests[0].url.params) == {"eventsAfter": "0"}


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [
    None, [], {}, page(events=None, gap=None), page(gap=1),
    page(events={}), page(events=[None]), page(events=[event()] * 501),
    page(nextSeq=9), page(nextSeq=21), page(latestSeq=19),
    page(events=[event(seq=11), event(seq=10)]),
    page(events=[event(), event()]), page(events=[event(), {}]),
    page(events=[event()], gap=True),
])
async def test_malformed_or_inconsistent_page_is_never_proof(payload):
    nexus, _ = client_for(payload)
    assert await prove(nexus) is False


@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["nextSeq", "latestSeq"])
@pytest.mark.parametrize("value", [None, True, False, "20", 20.0, -1, 2**53])
async def test_page_cursors_are_strict_safe_integers(key, value):
    nexus, _ = client_for(page(**{key: value}))
    assert await prove(nexus) is False


@pytest.mark.asyncio
async def test_filtered_scan_cursor_advances_and_gap_resumes_before_first_retained_row():
    requests = []
    payloads = {
        0: page([], nextSeq=5),
        5: page([], nextSeq=10, gap=True),
        9: page([event()], nextSeq=20),
    }

    def handler(request):
        cursor = int(request.url.params["eventsAfter"])
        requests.append(cursor)
        return httpx.Response(200, json=payloads[cursor])

    nexus = Nexus(gateway=GATEWAY, bearer="token", client_transport=httpx.MockTransport(handler))
    assert await prove(nexus) is True
    assert requests == [0, 5, 9]


@pytest.mark.asyncio
@pytest.mark.parametrize("payloads", [
    [page([], nextSeq=0)],
    [page([], nextSeq=5), page([], nextSeq=5)],
    [page([], nextSeq=5), page([], nextSeq=4)],
    [page([], nextSeq=5), page([], nextSeq=6, gap=True)],
    [page([], nextSeq=5), page([], nextSeq=10, gap=True), page([], nextSeq=10, gap=True)],
    [page([], nextSeq=5, latestSeq=30), page([event()], latestSeq=20)],
])
async def test_stalled_regressing_or_inconsistent_cursors_stop_without_proof(payloads):
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json=payloads[min(len(requests) - 1, len(payloads) - 1)])

    nexus = Nexus(gateway=GATEWAY, bearer="token", client_transport=httpx.MockTransport(handler))
    assert await prove(nexus) is False
    assert len(requests) <= len(payloads)


@pytest.mark.asyncio
async def test_scan_budget_is_at_most_eight_pages_even_with_filtered_progress():
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json=page([], nextSeq=len(requests), latestSeq=100))

    nexus = Nexus(gateway=GATEWAY, bearer="token", client_transport=httpx.MockTransport(handler))
    assert await prove(nexus, command_seq=100) is False
    assert len(requests) == 8


@pytest.mark.asyncio
async def test_full_500_row_page_keeps_reading_without_mixing_unrelated_events():
    requests = []
    unrelated = [event(seq=seq, commandId=f"cmd_{seq}") for seq in range(1, 501)]

    def handler(request):
        cursor = int(request.url.params["eventsAfter"])
        requests.append(cursor)
        return httpx.Response(200, json=(
            page(unrelated, nextSeq=500, latestSeq=1000) if cursor == 0 else
            page([event(seq=501)], nextSeq=1000, latestSeq=1000)
        ))

    nexus = Nexus(gateway=GATEWAY, bearer="token", client_transport=httpx.MockTransport(handler))
    assert await prove(nexus, command_seq=1000) is True
    assert requests == [0, 500]


@pytest.mark.asyncio
async def test_callers_existing_timeout_cancels_scan_without_retry_or_suppression():
    started, release = asyncio.Event(), asyncio.Event()
    requests = []

    async def handler(request):
        requests.append(request)
        started.set()
        await release.wait()
        return httpx.Response(200, json=page())

    nexus = Nexus(gateway=GATEWAY, bearer="token", client_transport=httpx.MockTransport(handler))
    task = asyncio.create_task(prove(nexus))
    await asyncio.wait_for(started.wait(), 1)
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(task, 0.01)
    assert task.cancelled()
    assert len(requests) == 1
