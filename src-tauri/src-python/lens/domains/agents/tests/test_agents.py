"""Phase 2: agents domain round-trip against AgentsService (no egregore/runtime)."""
import asyncio
from pathlib import Path

import pytest

from lens.domains.agents.service import AgentsService
from lens.runtime.command import _REGISTRY
from lens.schemas import DeleteAgentArgs, GetAgentArgs, SaveAgentArgs


class _Handle:
    pass


@pytest.fixture
def svc(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> AgentsService:
    mod = "lens.domains.agents.service"
    monkeypatch.setattr(f"{mod}.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr(f"{mod}.emit_change", lambda *a, **k: None)
    return AgentsService(agents_root=tmp_path / "agents")


def run(coro):  # type: ignore[no-untyped-def]
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_registers_namespace(tmp_path: Path) -> None:
    AgentsService(agents_root=tmp_path / "r-agents")
    expected = {
        "agents.list_agents",
        "agents.get_agent",
        "agents.save_agent",
        "agents.delete_agent",
    }
    assert expected <= set(_REGISTRY)


def test_save_get_list(svc: AgentsService) -> None:
    handle = _Handle()

    saved = run(svc.save_agent(
        SaveAgentArgs(name="my-bot", profile_id="default"),
        handle,
    ))
    assert saved.id == "my-bot"
    assert saved.name == "my-bot"
    assert saved.profile_id == "default"

    fetched = run(svc.get_agent(GetAgentArgs(agent_id="my-bot"), handle))
    assert fetched.id == "my-bot"
    assert fetched.profile_id == "default"

    listing = run(svc.list_agents(handle))
    assert any(a.id == "my-bot" for a in listing.agents)


def test_save_update(svc: AgentsService) -> None:
    handle = _Handle()

    run(svc.save_agent(SaveAgentArgs(name="bot", profile_id="p1"), handle))
    run(svc.save_agent(SaveAgentArgs(id="bot", name="bot", profile_id="p2"), handle))

    fetched = run(svc.get_agent(GetAgentArgs(agent_id="bot"), handle))
    assert fetched.profile_id == "p2"


def test_delete_agent(svc: AgentsService) -> None:
    handle = _Handle()

    run(svc.save_agent(SaveAgentArgs(name="to-delete", profile_id="p1"), handle))
    deleted = run(svc.delete_agent(DeleteAgentArgs(agent_id="to-delete"), handle))
    assert deleted is True

    listing = run(svc.list_agents(handle))
    assert not any(a.id == "to-delete" for a in listing.agents)


def test_delete_missing(svc: AgentsService) -> None:
    handle = _Handle()
    deleted = run(svc.delete_agent(DeleteAgentArgs(agent_id="no-such-agent"), handle))
    assert deleted is False


def test_get_missing_raises(svc: AgentsService) -> None:
    handle = _Handle()
    with pytest.raises(RuntimeError, match="agent not found"):
        run(svc.get_agent(GetAgentArgs(agent_id="ghost"), handle))
