"""Ended sessions are read for one agent on request, and never enter the fleet roster."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any

from lens_nexus.resources.agents import AgentsResource
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import NexusRuntimesArgs

RUNNING = {"runtimeId": "s_live", "agentId": "a_designer", "active": True, "presence": "online", "harness": "claude"}
ENDED = {"runtimeId": "s_old", "agentId": "a_designer", "active": False, "presence": "offline", "harness": "claude", "stoppedAt": 5}


class _Transport:
    def __init__(self) -> None:
        self.asked: list[tuple[str, Any]] = []

    async def get(self, path: str, params: Any = None) -> dict[str, Any]:
        self.asked.append((path, params))
        return {"runtimes": [RUNNING, ENDED] if (params or {}).get("includeStopped") else [RUNNING]}


def _agents(transport: _Transport) -> AgentsResource:
    agents = AgentsResource.__new__(AgentsResource)

    async def connect() -> _Transport:
        return transport

    agents._transport = connect  # type: ignore[method-assign]
    return agents


def test_the_client_asks_for_ended_sessions_only_when_told_to() -> None:
    async def check() -> None:
        transport = _Transport()
        agents = _agents(transport)
        await agents.runtimes()
        await agents.runtimes("designer")
        page = await agents.runtimes("a_designer", include_stopped=True)
        assert [params for _, params in transport.asked] == [
            None, {"name": "designer"}, {"name": "a_designer", "includeStopped": "true"},
        ]
        assert [row.runtime_id for row in page.runtimes] == ["s_live", "s_old"]

    asyncio.run(check())


def test_one_agents_ended_sessions_stay_out_of_the_fleet_read() -> None:
    async def check() -> None:
        client = SimpleNamespace(agents=_agents(_Transport()), configured_gateway="http://127.0.0.1:1")
        backend = NexusBackend.__new__(NexusBackend)

        @asynccontextmanager
        async def source(_body: Any):
            yield client, None

        backend._roster_source = source  # type: ignore[method-assign]
        ids = lambda result: [row.runtime_id for row in result.runtimes]  # noqa: E731
        ended = await backend.runtimes(NexusRuntimesArgs.model_validate({"endedForAgent": "a_designer"}), None)
        assert ids(ended) == ["s_live", "s_old"]
        assert not getattr(backend, "_runtimes_cache", None)
        assert ids(await backend.runtimes(NexusRuntimesArgs(), None)) == ["s_live"]

    asyncio.run(check())
