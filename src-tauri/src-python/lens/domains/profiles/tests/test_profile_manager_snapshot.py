"""get_profile_manager_snapshot — aggregates the profile-manager index in one call.

The cross-domain pieces (scaffolds / agents / provider catalog) are faked so the
test needs no egregore, no network, and no real stores. The behavioral contract
under test: every list is threaded from its owning source, overseers are dropped
(empty), and provider groups come from the offline catalog helper.
"""
import asyncio

import pytest

from lens.domains.profiles.manager import ProfileManager
from lens.runtime.command import _REGISTRY
from lens.schemas import (
    ActiveProfileResult,
    AgentListResult,
    AgentMeta,
    ProfileBundle,
    ProfileListResult,
    ProfileMeta,
    ProviderGroup,
    ScaffoldInfo,
    ScaffoldListResult,
    ScaffoldProfileListResult,
    ScaffoldProfileMeta,
    ScaffoldSchema,
    ScaffoldSchemasResult,
)


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def _active() -> ActiveProfileResult:
    return ActiveProfileResult(
        profile_id="p1",
        bundle=ProfileBundle(id="p1", name="P1", provider="anthropic", created_at=0, updated_at=0),
        source_profile_id="p1",
        matched_profile_id="p1",
        is_saved_match=True,
    )


@pytest.fixture(autouse=True)
def _quiet(monkeypatch):
    monkeypatch.setattr(
        "lens.domains.profiles.manager.install_frontend_log_handler", lambda *a, **k: None
    )


def test_registers_snapshot_wire_name():
    ProfileManager()
    assert "profile.get_profile_manager_snapshot" in _REGISTRY


def test_snapshot_aggregates_and_drops_overseers(monkeypatch):
    svc = ProfileManager()

    # Stub this manager's own pieces.
    async def _fake_active(_app):
        return _active()

    async def _fake_list(_app):
        return ProfileListResult(profiles=[
            ProfileMeta(id="p1", name="P1", provider="anthropic", scaffolds=[], created_at=0, updated_at=0),
        ])

    monkeypatch.setattr(svc, "get_active_profile", _fake_active)
    monkeypatch.setattr(svc, "list", _fake_list)
    monkeypatch.setattr(
        ProfileManager,
        "_provider_groups_snapshot",
        staticmethod(lambda: [ProviderGroup(provider="anthropic", available=True, models=[])]),
    )

    # Stub the cross-domain services at the class level (consumed, not re-derived).
    async def _fake_scaffold_profiles(_self, _app):
        return ScaffoldProfileListResult(profiles=[
            ScaffoldProfileMeta(id="sp1", name="SP1", scaffolds=["notes"], created_at=0, updated_at=0),
        ])

    async def _fake_scaffolds(_self, _app):
        return ScaffoldListResult(scaffolds=[ScaffoldInfo(id="notes", label="Notes", description="")])

    async def _fake_schemas(_self, _app):
        return ScaffoldSchemasResult(
            scaffolds=[ScaffoldSchema(scaffold_id="notes", label="Notes", description="", fields=[])]
        )

    async def _fake_agents(_self, _app):
        return AgentListResult(agents=[
            AgentMeta(id="a1", name="Agent", profile_id="p1", created_at=0, updated_at=0),
        ])

    from lens.domains.scaffolds.service import ScaffoldsService
    from lens.domains.agents.service import AgentsService

    monkeypatch.setattr(ScaffoldsService, "list_scaffold_profiles", _fake_scaffold_profiles)
    monkeypatch.setattr(ScaffoldsService, "list", _fake_scaffolds)
    monkeypatch.setattr(ScaffoldsService, "get_scaffold_schemas", _fake_schemas)
    monkeypatch.setattr(AgentsService, "list_agents", _fake_agents)

    snap = _run(svc.get_profile_manager_snapshot(object()))

    # Overseers dropped entirely — empty, no machinery invoked.
    assert snap.overseer_profiles == []
    # Each list threaded from its owning source.
    assert [p.id for p in snap.profiles] == ["p1"]
    assert [sp.id for sp in snap.scaffold_profiles] == ["sp1"]
    assert [a.id for a in snap.agents] == ["a1"]
    assert [s.id for s in snap.scaffolds] == ["notes"]
    assert [s.scaffold_id for s in snap.scaffold_schemas] == ["notes"]
    assert [g.provider for g in snap.provider_groups] == ["anthropic"]
    assert snap.active.profile_id == "p1"


def test_provider_groups_snapshot_is_offline_and_guarded(monkeypatch):
    # The helper must not raise even when the catalog blows up — page stays usable.
    monkeypatch.setattr(
        "lens.provider_catalog.build_catalog",
        lambda: (_ for _ in ()).throw(RuntimeError("catalog down")),
    )
    monkeypatch.setattr(
        "lens.domains.profiles.manager.logger.exception", lambda *a, **k: None
    )
    assert ProfileManager._provider_groups_snapshot() == []
