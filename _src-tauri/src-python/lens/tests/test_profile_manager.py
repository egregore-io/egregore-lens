import json

import pytest

from lens.profile_manager import ProfileManager


@pytest.fixture(autouse=True)
def _reset_egregore_appspace():
    """Each test assumes a fresh appspace global; without this, a prior
    test's explicit init makes later agent mounts raise 'already
    initialized' (order-dependent failures)."""
    from egregore import appspace as egregore_appspace

    egregore_appspace.reset()
    yield
    egregore_appspace.reset()


def test_profile_manager_reads_and_writes_split_profile(tmp_path):
    manager = ProfileManager.for_root(tmp_path)

    manager.write_profile(
        "dev",
        {
            "name": "Dev",
            "provider": "openai-oauth:gpt-5.5",
            "instructions": "Use the appspace.",
            "scaffolds": ["shell"],
            "created_at": 1,
            "updated_at": 2,
        },
    )

    profile_json = tmp_path / "profiles" / "dev" / "profile.json"
    instructions_md = tmp_path / "profiles" / "dev" / "instructions.md"
    saved = json.loads(profile_json.read_text())

    assert saved["id"] == "dev"
    assert "instructions" not in saved
    assert instructions_md.read_text() == "Use the appspace."
    assert manager.read_profile("dev")["instructions"] == "Use the appspace."
    assert manager.profile_ids() == ["dev"]


def test_profile_manager_bridges_agent_profile_to_egregore_appspace(monkeypatch, tmp_path):
    from egregore import appspace as egregore_appspace

    monkeypatch.setenv("EGREGORE_DEBUG_LOG", "0")
    egregore_appspace.reset()
    manager = ProfileManager.for_root(tmp_path, sync_to_egregore=True)
    manager.write_scaffold_profile(
        "dev-scaffolds",
        {
            "name": "Dev Scaffolds",
            "scaffolds": ["shell"],
            "scaffold_configs": {"shell": {"tool_management": "managed"}},
        },
        sync_to_egregore=False,
    )

    manager.write_profile(
        "dev",
        {
            "name": "Dev Agent",
            "provider": "openai-oauth:gpt-5.5",
            "call_mode": "call",
            "instructions": "Persist me.",
            "scaffold_profile_id": "dev-scaffolds",
            "agent_settings": {
                "reasoning_effort": "high",
                "auxiliaries": {"overseer": "overseer-default"},
            },
            "created_at": 1,
            "updated_at": 2,
        },
    )

    projected = json.loads(
        (tmp_path / "egregore" / "config" / "profiles" / "agents" / "dev.json")
        .read_text()
    )

    assert projected["id"] == "dev"
    assert projected["provider_profile"] == "openai-oauth"
    assert projected["model"] == "gpt-5.5"
    assert projected["scaffold_profile"] == "dev-scaffolds"
    assert projected["auxiliaries"] == {"overseer": "overseer-default"}

    projected_scaffolds = json.loads(
        (
            tmp_path
            / "egregore"
            / "config"
            / "profiles"
            / "scaffolds"
            / "dev-scaffolds.json"
        ).read_text()
    )
    assert projected_scaffolds["scaffolds"]["shell"]["settings"]["tool_management"] == "managed"


def test_profile_manager_round_trips_builtin_pager_auxiliary(monkeypatch, tmp_path):
    from egregore import appspace as egregore_appspace

    from lens.profile_settings import profile_auxiliaries

    monkeypatch.setenv("EGREGORE_DEBUG_LOG", "0")
    egregore_appspace.reset()
    manager = ProfileManager.for_root(tmp_path, sync_to_egregore=True)

    manager.write_profile(
        "dev",
        {
            "name": "Dev Agent",
            "provider": "openai-oauth:gpt-5.5",
            "scaffold_profile_id": "default",
            # Compact list form from the split-view plan; canonical storage
            # is the map form, builtins map to themselves.
            "auxiliaries": ["pager"],
            "created_at": 1,
            "updated_at": 2,
        },
    )

    assert profile_auxiliaries(manager.read_profile("dev")) == {"pager": "pager"}

    projected = json.loads(
        (tmp_path / "egregore" / "config" / "profiles" / "agents" / "dev.json")
        .read_text()
    )
    assert projected["auxiliaries"] == {"pager": "pager"}


def test_profile_manager_bridges_unknown_provider_profile_to_egregore_appspace(monkeypatch, tmp_path):
    from egregore import appspace as egregore_appspace

    monkeypatch.setenv("EGREGORE_DEBUG_LOG", "0")
    egregore_appspace.reset()
    manager = ProfileManager.for_root(tmp_path, sync_to_egregore=True)

    manager.write_profile(
        "dev",
        {
            "name": "Dev Agent",
            "provider": "opencodego:deepseek-v4-flash",
            "scaffold_profile_id": "default",
        },
    )

    projected = json.loads(
        (tmp_path / "egregore" / "config" / "profiles" / "providers" / "opencodego.json")
        .read_text()
    )

    assert projected["id"] == "opencodego"
    assert projected["provider"] == "opencodego"
    assert projected["default_model"] == "deepseek-v4-flash"


def test_profile_manager_never_bridges_current_profile_to_egregore(monkeypatch, tmp_path):
    from egregore import appspace as egregore_appspace

    monkeypatch.setenv("EGREGORE_DEBUG_LOG", "0")
    egregore_appspace.reset()
    manager = ProfileManager.for_root(tmp_path, sync_to_egregore=True)

    manager.write_current_profile(
        {
            "id": "current:abc123",
            "source_profile_id": "default",
            "name": "Unsaved Draft",
            "provider": "openai-oauth:gpt-5.5",
            "instructions": "This is runtime draft state.",
            "created_at": 1,
            "updated_at": 2,
        },
    )

    current = manager.read_current_profile()
    assert current is not None
    assert current["id"] == "current:abc123"
    assert current["name"] == "Unsaved Draft"
    assert not (tmp_path / "current" / "profile.json").exists()
    assert not (
        tmp_path / "egregore" / "config" / "profiles" / "agents" / "current:abc123.json"
    ).exists()
    assert not (
        tmp_path / "egregore" / "config" / "profiles" / "agents" / "default.json"
    ).exists()


def test_profile_manager_detects_current_profile_stale_after_saved_preset_update(tmp_path):
    manager = ProfileManager.for_root(tmp_path)

    manager.write_profile(
        "dev",
        {
            "name": "Dev",
            "provider": "opencodego:deepseek-v4-flash",
            "scaffold_profile_id": "managed-shell",
            "created_at": 10,
            "updated_at": 300,
        },
    )

    assert manager.current_profile_stale_for_source(
        "dev",
        {
            "source_profile_id": "dev",
            "scaffold_profile_id": "default",
            "updated_at": 100,
            "loaded_at": 200,
        },
    )
    assert not manager.current_profile_stale_for_source(
        "dev",
        {
            "source_profile_id": "dev",
            "scaffold_profile_id": "custom-unsaved",
            "updated_at": 400,
            "loaded_at": 200,
        },
    )


def test_profile_manager_does_not_list_leaked_current_profile_dirs(tmp_path):
    manager = ProfileManager.for_root(tmp_path)

    manager.write_profile(
        "saved",
        {
            "name": "Saved",
            "provider": "openai-oauth:gpt-5.5",
            "created_at": 1,
            "updated_at": 2,
        },
    )
    with pytest.raises(ValueError, match="current profiles are virtual"):
        manager.write_profile(
            "current:abc123",
            {
                "name": "Leaked Current",
                "provider": "openai-oauth:gpt-5.5",
                "created_at": 1,
                "updated_at": 3,
            },
            sync_to_egregore=False,
        )

    assert manager.profile_ids() == ["saved"]
    assert not (tmp_path / "profiles" / "current:abc123" / "profile.json").exists()


def test_profile_manager_cleans_legacy_current_artifacts(tmp_path):
    current_root = tmp_path / "current"
    current_root.mkdir(parents=True)
    (current_root / "profile.json").write_text("{}")
    (current_root / "instructions.md").write_text("legacy")
    leaked = tmp_path / "profiles" / "current:abc123"
    leaked.mkdir(parents=True)
    (leaked / "profile.json").write_text("{}")

    manager = ProfileManager.for_root(tmp_path)
    manager.ensure_roots()

    assert not (tmp_path / "current" / "profile.json").exists()
    assert not (tmp_path / "current" / "instructions.md").exists()
    assert not leaked.exists()


def test_profile_manager_bridges_scaffold_profile_to_egregore_appspace(monkeypatch, tmp_path):
    from egregore import appspace as egregore_appspace

    monkeypatch.setenv("EGREGORE_DEBUG_LOG", "0")
    egregore_appspace.reset()
    manager = ProfileManager.for_root(tmp_path, sync_to_egregore=True)

    manager.write_scaffold_profile(
        "dev-scaffolds",
        {
            "name": "Dev Scaffolds",
            "scaffolds": ["shell", "file_manager"],
            "scaffold_configs": {
                "shell": {"viewport_mode": "managed"},
                "file_manager": {"max_files": 3},
            },
        },
    )

    projected = json.loads(
        (
            tmp_path
            / "egregore"
            / "config"
            / "profiles"
            / "scaffolds"
            / "dev-scaffolds.json"
        ).read_text()
    )

    assert projected["id"] == "dev-scaffolds"
    assert projected["scaffolds"]["shell"]["settings"]["viewport_mode"] == "managed"
    assert projected["scaffolds"]["file_manager"]["settings"]["max_files"] == 3


def test_profile_mount_fingerprint_rejects_unmarked_configured_agent(monkeypatch):
    monkeypatch.setenv("EGREGORE_DEBUG_LOG", "0")
    import lens.bridge as bridge

    profile = {
        "provider": "opencodego:deepseek-v4-flash",
        "scaffolds": ["shell"],
        "scaffold_profile_id": "managed-shell",
        "scaffold_configs": {"shell": {"tool_management": "managed"}},
        "agent_settings": {"auxiliaries": {}},
    }
    scaffolds = bridge._instantiate_scaffolds(
        ["shell"],
        configs=profile["scaffold_configs"],
        session_id="profile-fingerprint-test",
    )
    agent = bridge.LensAgent(
        provider=profile["provider"],
        scaffolds=scaffolds,
        instructions="",
        session_id="profile-fingerprint-test",
    )

    assert not bridge._agent_matches_profile_mount(agent, "managed-shell-agent", profile)
    bridge._mark_agent_profile_mount(agent, "managed-shell-agent", profile)
    assert bridge._agent_matches_profile_mount(agent, "managed-shell-agent", profile)
    assert getattr(agent.get_scaffold("shell"), "_tool_management") == "managed"


def test_shell_mount_adds_hidden_control_scaffold(monkeypatch):
    monkeypatch.setenv("EGREGORE_DEBUG_LOG", "0")
    import lens.bridge as bridge

    scaffolds = bridge._instantiate_scaffolds(
        ["shell"],
        configs={},
        session_id="hidden-control-test",
    )

    # Lens registry id is "egregore_control"; the instantiated scaffold
    # self-reports egregore-v2's renamed type "system_control".
    types = [getattr(scaffold, "type", type(scaffold).__name__) for scaffold in scaffolds]
    assert types == ["shell", "system_control"]

    agent = bridge.LensAgent(
        provider="opencodego:deepseek-v4-flash",
        scaffolds=scaffolds,
        instructions="",
        session_id="hidden-control-test",
    )

    assert agent.scaffold_types == ["shell"]
    assert agent.get_scaffold("system_control") is not None
    assert agent._agent.control_router.has_handler("shell_task_patience")
