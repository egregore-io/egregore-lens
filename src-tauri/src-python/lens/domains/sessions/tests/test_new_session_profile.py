"""new_session(profile_id=...) seeds the session meta from that profile.

So the first send builds the session bound to a specific profile (provider +
scaffolds + instructions + agent_settings) without changing the global default.
"""
import json

from lens.domains.sessions import session_admin
from lens.schemas import InitArgs


class _Cache:
    def upsert_state(self, *a, **k):
        pass


class _Events:
    def append(self, *a, **k):
        pass


def test_new_session_seeds_meta_from_profile(monkeypatch, tmp_path):
    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", tmp_path)
    monkeypatch.setattr(session_admin, "_write_session_ui_title", lambda *a, **k: None)

    class _Store:
        def read_profile(self, pid):
            if pid != "aba":
                return None
            return {
                "id": "aba",
                "name": "Profile A",
                "provider": "anthropic:haiku",
                "scaffolds": ["notes"],
                "scaffold_configs": {"shell": {"tool_management": "managed"}},
                "instructions": "capture",
                "agent_settings": {"max_tool_hops": 0},
            }

        def read_scaffold_profile(self, pid):
            return None

    monkeypatch.setattr("lens.domains.profiles.store.ProfileStore", _Store)
    monkeypatch.setattr(
        "lens.domains.profiles.normalize.normalise_profile_bundle",
        lambda pid, data, reader: data,
    )

    new_id, _ = session_admin.new_session(
        InitArgs(provider="", profile_id="aba"), _Cache(), _Events(), None
    )
    meta = json.loads((tmp_path / new_id / "meta.json").read_text())
    assert meta["provider"] == "anthropic:haiku"
    assert meta["scaffolds"] == ["notes"]
    assert meta["profile_id"] == "aba"
    assert meta["scaffold_configs"] == {"shell": {"tool_management": "managed"}}
    assert meta["instructions"] == "capture"
    assert meta["agent_settings"] == {"max_tool_hops": 0}


def test_new_session_without_profile_uses_body(monkeypatch, tmp_path):
    monkeypatch.setattr("lens.domains.sessions.session_admin.SESSIONS_ROOT", tmp_path)
    monkeypatch.setattr(session_admin, "_write_session_ui_title", lambda *a, **k: None)
    new_id, _ = session_admin.new_session(
        InitArgs(provider="openai:gpt", scaffolds=["x"]), _Cache(), _Events(), None
    )
    meta = json.loads((tmp_path / new_id / "meta.json").read_text())
    assert meta["provider"] == "openai:gpt"
    assert meta["scaffolds"] == ["x"]
    assert meta["agent_settings"] == {}
