import json


def test_electron_startup_sync_repairs_profile_projection(monkeypatch, tmp_path):
    from egregore import appspace as egregore_appspace
    from lens import electron_bridge
    from lens import profile_manager
    from lens.profile_manager import ProfileManager

    monkeypatch.setenv("EGREGORE_DEBUG_LOG", "0")
    egregore_appspace.reset()
    manager = ProfileManager.for_root(tmp_path, sync_to_egregore=False)
    monkeypatch.setattr(profile_manager, "DEFAULT_PROFILE_MANAGER", manager)

    manager.write_scaffold_profile(
        "managed-shell",
        {
            "name": "Managed Shell",
            "scaffolds": ["shell"],
            "scaffold_configs": {"shell": {"tool_management": "managed"}},
        },
        sync_to_egregore=False,
    )
    manager.write_profile(
        "ds-flash",
        {
            "name": "DS Flash",
            "provider": "opencodego:deepseek-v4-flash",
            "scaffold_profile_id": "managed-shell",
        },
        sync_to_egregore=False,
    )

    electron_bridge.sync_profile_projection_for_electron_startup()

    provider = json.loads(
        (tmp_path / "egregore" / "config" / "profiles" / "providers" / "opencodego.json")
        .read_text()
    )
    scaffold = json.loads(
        (tmp_path / "egregore" / "config" / "profiles" / "scaffolds" / "managed-shell.json")
        .read_text()
    )

    assert provider["default_model"] == "deepseek-v4-flash"
    assert scaffold["scaffolds"]["shell"]["settings"]["tool_management"] == "managed"
