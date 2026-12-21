"""agent_activity_history: Gateway shape, and refusals read as unavailable."""
from __future__ import annotations

import pytest

from lens_nexus.errors import NexusUpstreamError
from lens_nexus_plugin.activity_commands import AgentActivityCommands, AgentActivityHistoryArgs


class _Transport:
    def __init__(self, reply=None, status: int | None = None) -> None:
        self.reply, self.status, self.calls = reply, status, []

    async def get(self, path: str, *, params=None):
        self.calls.append((path, params))
        if self.status is not None:
            raise NexusUpstreamError("refused", status_code=self.status, path=path)
        return self.reply


def _commands(transport: _Transport) -> AgentActivityCommands:
    class _Nexus:
        async def _transport(self):
            return transport

    async def get_nexus():
        return _Nexus()

    return AgentActivityCommands(get_nexus)


@pytest.mark.asyncio
async def test_activity_history_reads_the_gateway_route_and_keeps_its_shape():
    points = [{"start": f"2026-12-16T{h:02d}:00:00Z", "count": h % 3} for h in range(42)]
    transport = _Transport({"agentId": "a/steward", "bucket": "1h", "end": "2026-12-16T18:00:00Z", "points": points})
    got = await _commands(transport).agent_activity_history(AgentActivityHistoryArgs(agentId="a/steward"))
    assert transport.calls == [("/api/v1/agents/a%2Fsteward/activity", {"buckets": 42, "bucket": "1h"})]
    assert got == {"available": True, "agentId": "a/steward", "bucket": "1h", "end": "2026-12-16T18:00:00Z", "points": points}


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [403, 404, 405])
async def test_activity_history_refused_unknown_or_missing_route_is_unavailable(status):
    got = await _commands(_Transport(status=status)).agent_activity_history(
        AgentActivityHistoryArgs(agentId="a_steward", buckets=12, bucket="5m")
    )
    assert got == {"available": False}


@pytest.mark.asyncio
async def test_activity_history_never_passes_on_a_malformed_reply():
    bad = {"agentId": "a_steward", "end": "x", "points": [{"start": "x", "count": -1}]}
    assert await _commands(_Transport(bad)).agent_activity_history(AgentActivityHistoryArgs(agentId="a_steward")) == {"available": False}


@pytest.mark.asyncio
async def test_activity_history_offline_still_raises():
    with pytest.raises(NexusUpstreamError):
        await _commands(_Transport(status=500)).agent_activity_history(AgentActivityHistoryArgs(agentId="a_steward"))


@pytest.mark.asyncio
async def test_session_subagents_reads_finished_tasks_and_refusals_are_unavailable():
    from lens_nexus_plugin.activity_commands import SessionSubagentsArgs

    row = {
        "id": "t1", "parentSessionId": "s_1", "title": "Review the strip", "summary": "Checked 390",
        "state": "done", "startedAt": "2026-12-16T10:00:00Z", "finishedAt": "2026-12-16T10:08:00Z",
        "who": "explorer", "kind": "task", "runtimeId": "r1", "agentId": "a_steward", "durationMs": 480000, "live": False,
    }
    transport = _Transport({"sessionId": "s_1", "subagents": [row, {"id": "bad"}], "count": 2})
    got = await _commands(transport).session_subagents(SessionSubagentsArgs(sessionId="s_1"))
    assert transport.calls == [("/api/v1/sessions/s_1/subagents", {"state": "finished", "limit": 20})]
    assert got == {"available": True, "sessionId": "s_1", "count": 1, "subagents": [{
        "id": "t1", "parentSessionId": "s_1", "parentAgentId": "a_steward", "parentRuntimeId": "r1",
        "label": "Review the strip", "role": "task", "status": "done", "startedAt": "2026-12-16T10:00:00Z",
        "finishedAt": "2026-12-16T10:08:00Z", "durationMs": 480000, "summary": "Checked 390",
    }]}
    for status in (403, 404, 405, 501):
        assert await _commands(_Transport(status=status)).session_subagents(SessionSubagentsArgs(sessionId="s_1")) == {"available": False}
    assert await _commands(_Transport({"subagents": "x"})).session_subagents(SessionSubagentsArgs(sessionId="s_1")) == {"available": False}
