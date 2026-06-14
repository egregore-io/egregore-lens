from lens.mcp import server as mcp_server
from lens.profile_manager import ProfileManager


def _use_profile_manager(monkeypatch, tmp_path, *, seed_default_profile=False):
    manager = ProfileManager.for_root(tmp_path)
    manager.write_scaffold_profile(
        "default",
        {
            "id": "default",
            "name": "Default Scaffolds",
            "scaffolds": ["internal_notes", "shell"],
            "scaffold_configs": {"shell": {"tool_management": "managed"}},
        },
    )
    if seed_default_profile:
        manager.write_profile(
            "default",
            {
                "id": "default",
                "name": "Default",
                "provider": "opencodego:deepseek-v4-pro",
                "scaffold_profile_id": "default",
                "scaffolds": ["internal_notes", "shell"],
                "scaffold_configs": {"shell": {"tool_management": "managed"}},
                "instructions": "",
                "call_mode": "call",
                "agent_settings": {},
                "builtin": True,
            },
        )
    import lens.profile_manager as profile_manager

    monkeypatch.setattr(profile_manager, "DEFAULT_PROFILE_MANAGER", manager)
    return manager


def test_mcp_profile_save_can_create_and_apply_named_profile(monkeypatch, tmp_path):
    manager = _use_profile_manager(monkeypatch, tmp_path)

    out = mcp_server.lens_profile_save(
        name="DS Go",
        provider="opencodego",
        model="deepseek-v4-pro",
        profile_id="ds-go",
        instructions="Use DS Go.",
        set_active=True,
    )

    assert out["created"] is True
    assert out["profile"]["id"] == "ds-go"
    assert out["profile"]["provider"] == "opencodego:deepseek-v4-pro"
    assert out["active_profile_id"] == "ds-go"
    assert manager.read_state()["active_profile_id"] == "ds-go"
    current = manager.read_current_profile()
    assert current["source_profile_id"] == "ds-go"
    assert current["name"] == "DS Go"


def test_mcp_profiles_list_surfaces_duplicate_name_provider_groups(monkeypatch, tmp_path):
    _use_profile_manager(monkeypatch, tmp_path)

    mcp_server.lens_profile_save(
        name="DS Flash",
        provider="opencodego:deepseek-v4-flash",
        profile_id="ds-flash-a",
    )
    mcp_server.lens_profile_save(
        name="DS Flash",
        provider="opencodego:deepseek-v4-flash",
        profile_id="ds-flash-b",
    )

    out = mcp_server.lens_profiles_list()

    assert out["count"] == 2
    assert ["ds-flash-a", "ds-flash-b"] in [
        sorted(group) for group in out["duplicate_groups"]
    ]


def test_mcp_profile_save_rejects_duplicate_without_overwrite(monkeypatch, tmp_path):
    manager = _use_profile_manager(monkeypatch, tmp_path)

    mcp_server.lens_profile_save(
        name="DS Go",
        provider="opencodego:deepseek-v4-pro",
        profile_id="ds-go",
    )

    try:
        mcp_server.lens_profile_save(
            name="DS Go v2",
            provider="opencodego:deepseek-v4-flash",
            profile_id="ds-go",
        )
    except FileExistsError as exc:
        assert "pass overwrite=true" in str(exc)
    else:
        raise AssertionError("duplicate profile save should require overwrite=True")

    assert manager.read_profile("ds-go")["provider"] == "opencodego:deepseek-v4-pro"


def test_mcp_profile_save_overwrite_updates_existing(monkeypatch, tmp_path):
    manager = _use_profile_manager(monkeypatch, tmp_path)

    mcp_server.lens_profile_save(
        name="DS Go",
        provider="opencodego:deepseek-v4-pro",
        profile_id="ds-go",
        instructions="old",
    )
    out = mcp_server.lens_profile_save(
        name="DS Go Renamed",
        provider="opencodego",
        model="deepseek-v4-flash",
        profile_id="ds-go",
        instructions="new",
        overwrite=True,
    )

    assert out["created"] is False
    assert out["profile"]["name"] == "DS Go Renamed"
    saved = manager.read_profile("ds-go")
    assert saved["name"] == "DS Go Renamed"
    assert saved["provider"] == "opencodego:deepseek-v4-flash"
    assert saved["instructions"] == "new"


def test_mcp_profile_save_rejects_current_profile_ids(monkeypatch, tmp_path):
    _use_profile_manager(monkeypatch, tmp_path)

    try:
        mcp_server.lens_profile_save(
            name="Current Temp",
            provider="opencodego:deepseek-v4-pro",
            profile_id="current:session-1",
        )
    except ValueError as exc:
        assert "cannot start with current:" in str(exc)
    else:
        raise AssertionError("current:* ids are virtual and must not be saved")


def test_mcp_profile_delete_active_falls_back_to_default(monkeypatch, tmp_path):
    manager = _use_profile_manager(monkeypatch, tmp_path, seed_default_profile=True)
    mcp_server.lens_profile_save(
        name="DS Go",
        provider="opencodego:deepseek-v4-pro",
        profile_id="ds-go",
        set_active=True,
    )

    out = mcp_server.lens_profile_delete("ds-go")

    assert out["deleted"] is True
    assert out["active_profile_id"] == "default"
    assert manager.read_state()["active_profile_id"] == "default"
    current = manager.read_current_profile()
    assert current["source_profile_id"] == "default"
    assert current["name"] == "Default"
