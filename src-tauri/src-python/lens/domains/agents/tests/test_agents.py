"""Phase 2: agents domain round-trip against AgentsService (no egregore/runtime)."""
import asyncio
from pathlib import Path

import pytest

from lens.domains.agents.service import AgentsService
from lens.domains.profiles.store import ProfileStore
from lens.runtime.command import _REGISTRY
from lens.schemas import (
    DeleteAgentArgs,
    GetAgentArgs,
    ResolveAgentArgs,
    SaveAgentArgs,
)


class _Handle:
    pass


@pytest.fixture
def svc(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> AgentsService:
    mod = "lens.domains.agents.service"
    monkeypatch.setattr(f"{mod}.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr(f"{mod}.emit_change", lambda *a, **k: None)
    store = ProfileStore.for_root(tmp_path / "lens")
    return AgentsService(agents_root=tmp_path / "agents", profile_store=store)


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
        "agents.resolve_agent",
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


# ---------------------------------------------------------------------------
# resolve_agent — consume saved profile from disk + compose instructions
# ---------------------------------------------------------------------------

def _seed_profile(svc: AgentsService) -> None:
    svc._profile_store.write_profile(
        "p-research",
        {
            "id": "p-research",
            "name": "Research",
            "provider": "anthropic",
            "instructions": "Be rigorous.",
            "scaffolds": ["file_manager", "web_search"],
        },
    )


def test_resolve_agent_composes_from_saved_profile(svc: AgentsService) -> None:
    handle = _Handle()
    _seed_profile(svc)
    run(svc.save_agent(
        SaveAgentArgs(
            name="Scout",
            profile_id="p-research",
            instructions="Stay terse.",
            directives=[
                {"id": "d1", "label": "Cite", "text": "Cite sources.", "enabled": True},
                {"id": "d2", "label": "Skip", "text": "Ignore me.", "enabled": False},
            ],
        ),
        handle,
    ))

    resolved = run(svc.resolve_agent(ResolveAgentArgs(agent_id="scout"), handle))

    # Profile resolved from disk (consumed, not rebuilt).
    assert resolved.profile["id"] == "p-research"
    assert resolved.profile["provider"] == "anthropic"
    # Composed instructions fold profile + agent + the ENABLED directive only.
    assert "Be rigorous." in resolved.composed_instructions
    assert "Stay terse." in resolved.composed_instructions
    assert "Cite sources." in resolved.composed_instructions
    assert "Ignore me." not in resolved.composed_instructions
    # Disabled directive is dropped from the directive list.
    assert [d["text"] for d in resolved.directives] == ["Cite sources."]
    # Tools come from the resolved profile's scaffold set.
    assert {t["id"] for t in resolved.tools} == {"file_manager", "web_search"}
    # composed_profile carries the source ref + agent identity.
    assert resolved.composed_profile["source_profile_id"] == "p-research"
    assert resolved.composed_profile["agent_definition_id"] == "scout"


def test_resolve_agent_from_draft(svc: AgentsService) -> None:
    handle = _Handle()
    _seed_profile(svc)
    resolved = run(svc.resolve_agent(
        ResolveAgentArgs(draft={"name": "Draft bot", "profile_id": "p-research"}),
        handle,
    ))
    assert resolved.profile["id"] == "p-research"
    assert resolved.agent["name"] == "Draft bot"


def test_resolve_agent_requires_id_or_draft(svc: AgentsService) -> None:
    handle = _Handle()
    with pytest.raises(RuntimeError, match="requires agent_id or draft"):
        run(svc.resolve_agent(ResolveAgentArgs(), handle))


def test_resolve_agent_missing_profile_raises(svc: AgentsService) -> None:
    handle = _Handle()
    run(svc.save_agent(SaveAgentArgs(name="Orphan", profile_id="ghost-profile"), handle))
    with pytest.raises(RuntimeError, match="profile not found"):
        run(svc.resolve_agent(ResolveAgentArgs(agent_id="orphan"), handle))


def test_resolve_agent_refuses_current_ref(svc: AgentsService) -> None:
    handle = _Handle()
    with pytest.raises(NotImplementedError, match="current: profile refs"):
        run(svc.resolve_agent(
            ResolveAgentArgs(draft={"name": "x", "profile_id": "current:abc"}),
            handle,
        ))
