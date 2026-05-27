import json

from lens.profile_manager import ProfileManager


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

    assert (tmp_path / "current" / "profile.json").exists()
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
