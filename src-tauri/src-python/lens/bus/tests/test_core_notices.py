"""T-1170 audit step 1, defect 1 (D4): profile, agent, scaffold, instruction,
agent-setting and display-shape changes reach windows on Lens core's lanes.

Before: each service called ``emit_change`` (an AG-UI custom event on the
global ``agui`` channel), but the pages listened on raw native channels that
nothing emits any more, and the agui bridge maps only sessions, projects,
board and thread notices. So those pages never refreshed. Now each change is a
notice on ``lens.core/settings`` (or ``lens.core/sessions`` for display shape).
"""
from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens.bus import default_bus

APP = object()


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def seen():
    got: list = []
    bus = default_bus()
    for lane in ("lens.core/settings", "lens.core/sessions"):
        bus.subscribe("lens.core", lane, got.append, live_only=True)
    return got


def _types(seen):
    return [(e.lane, e.type, e.key) for e in seen]


def _seed_profile(store, profile_id: str) -> None:
    store.write_profile(profile_id, {
        "id": profile_id, "name": profile_id, "provider": "openai", "scaffold_profile_id": "default",
        "instructions": "", "scaffolds": [], "scaffold_configs": {}, "call_mode": "call",
        "agent_settings": {}, "builtin": False, "created_at": 1, "updated_at": 1,
    })


def test_profile_rename_publishes_profile_changed(tmp_path: Path, seen) -> None:
    from lens.domains.profiles.manager import ProfileManager
    from lens.domains.profiles.store import ProfileStore
    from lens.schemas import RenameProfileArgs

    store = ProfileStore.for_root(tmp_path)
    _seed_profile(store, "p1")
    _run(ProfileManager(store=store).rename(RenameProfileArgs(profile_id="p1", name="New"), APP))
    assert _types(seen) == [("lens.core/settings", "profile.changed", "p1")]
    assert seen[0].payload["id"] == "p1"


def test_agent_save_and_delete_publish_agent_changed(tmp_path: Path, seen) -> None:
    from lens.domains.agents.service import AgentsService
    from lens.domains.profiles.store import ProfileStore
    from lens.schemas import DeleteAgentArgs, SaveAgentArgs

    svc = AgentsService(agents_root=tmp_path / "agents", profile_store=ProfileStore.for_root(tmp_path / "p"))
    _run(svc.save_agent(SaveAgentArgs(name="bot", profile_id="p1"), APP))
    _run(svc.delete_agent(DeleteAgentArgs(agent_id="bot"), APP))
    assert _types(seen) == [("lens.core/settings", "agent.changed", "bot")] * 2
    assert seen[1].payload.get("deleted") is True


def test_scaffold_configs_update_publishes(tmp_path: Path, seen) -> None:
    from lens.domains.profiles.store import ProfileStore
    from lens.domains.scaffolds.service import ScaffoldsService
    from lens.schemas import UpdateScaffoldConfigsArgs

    store = ProfileStore.for_root(tmp_path, sync_to_egregore=False)
    svc = ScaffoldsService()
    svc._profile_store = lambda: store  # type: ignore[method-assign]
    _run(svc.update_scaffold_configs(UpdateScaffoldConfigsArgs(configs={"x": {"a": 1}}), APP))
    assert [(lane, t) for lane, t, _k in _types(seen)] == [("lens.core/settings", "scaffold_configs.changed")]


def test_live_instructions_and_agent_settings_publish_keyed_by_session(seen, monkeypatch) -> None:
    from lens.domains.scaffolds.service import ScaffoldsService
    from lens.schemas.agents import UpdateAgentSettingsArgs
    from lens.schemas.scaffolds import UpdateInstructionsArgs

    agent = SimpleNamespace(settings=SimpleNamespace(update=lambda updates: dict(updates)))
    svc = ScaffoldsService()
    monkeypatch.setattr(ScaffoldsService, "store", property(lambda self: {"current_session_id": "s1"}))
    monkeypatch.setattr(svc, "_live_agent", lambda: agent)
    _run(svc.update_instructions(UpdateInstructionsArgs(content="be brief"), APP))
    _run(svc.update_agent_settings(UpdateAgentSettingsArgs(updates={"temperature": 0.2}), APP))
    assert _types(seen) == [
        ("lens.core/settings", "instructions.changed", "s1"),
        ("lens.core/settings", "agent_settings.changed", "s1"),
    ]


def test_display_shape_index_publishes_on_the_sessions_lane(seen, monkeypatch) -> None:
    from lens.domains.display_shape.service import DisplayShapeService
    from lens.schemas import IndexDisplayShapeArgs

    svc = DisplayShapeService.__new__(DisplayShapeService)
    summary = {"shape_revision": "r2", "pact_head_id": "h", "pact_revision": None, "row_count": 3,
               "indexed_at_ms": 1, "reused": False}
    monkeypatch.setattr(svc, "_session_id", lambda sid: "s9", raising=False)
    monkeypatch.setattr(svc, "_index_for_session", lambda sid, force=False: summary, raising=False)
    _run(svc.index(IndexDisplayShapeArgs(session_id="s9"), APP))
    assert _types(seen) == [("lens.core/sessions", "display_shape.updated", "s9")]
    assert seen[0].payload["shape_revision"] == "r2"


def test_these_kinds_no_longer_ride_the_agui_channel(tmp_path: Path, seen, monkeypatch) -> None:
    """The retired path is gone in the same story (REUSE: one way, not two)."""
    import lens.bridge_events as bridge
    from lens.domains.profiles.manager import ProfileManager
    from lens.domains.profiles.store import ProfileStore
    from lens.schemas import RenameProfileArgs

    sent: list = []
    monkeypatch.setattr(bridge, "emit_change", lambda *a, **k: sent.append(a[1]))
    store = ProfileStore.for_root(tmp_path)
    _seed_profile(store, "p2")
    _run(ProfileManager(store=store).rename(RenameProfileArgs(profile_id="p2", name="N"), APP))
    for module in ("lens.domains.profiles.manager", "lens.domains.agents.service",
                   "lens.domains.scaffolds.service", "lens.domains.display_shape.service"):
        mod = __import__(module, fromlist=["x"])
        assert not hasattr(mod, "emit_change"), f"{module} still imports emit_change"
    assert sent == []
