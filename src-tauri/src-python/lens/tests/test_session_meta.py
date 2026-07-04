from __future__ import annotations

import json

import pytest

from lens.session_meta import SessionMetaStore


def test_read_optional_skips_missing_malformed_and_non_object(tmp_path):
    store = SessionMetaStore(tmp_path)

    assert store.read_optional("missing") is None

    bad_dir = tmp_path / "bad"
    bad_dir.mkdir()
    (bad_dir / "meta.json").write_text("{", encoding="utf-8")
    assert store.read_optional("bad") is None

    list_dir = tmp_path / "list"
    list_dir.mkdir()
    (list_dir / "meta.json").write_text("[]", encoding="utf-8")
    assert store.read_optional("list") is None


def test_read_strict_requires_existing_json_object(tmp_path):
    store = SessionMetaStore(tmp_path)

    with pytest.raises(FileNotFoundError):
        store.read_strict("missing")

    session_dir = tmp_path / "s1"
    session_dir.mkdir()
    (session_dir / "meta.json").write_text("[]", encoding="utf-8")

    with pytest.raises(ValueError, match="session meta must be a JSON object"):
        store.read_strict("s1")


def test_update_preserves_unknown_fields_and_stamps_updated_at(tmp_path):
    store = SessionMetaStore(tmp_path)
    store.write("s1", {"provider": "anthropic", "custom": {"keep": True}, "updated_at": 1})

    meta = store.update(
        "s1",
        {"provider_request_count": 2},
        touch_updated_at=True,
        now_ms=999,
    )

    assert meta == {
        "provider": "anthropic",
        "custom": {"keep": True},
        "updated_at": 999,
        "provider_request_count": 2,
    }
    assert json.loads((tmp_path / "s1" / "meta.json").read_text(encoding="utf-8")) == meta


def test_update_missing_meta_only_writes_when_create_is_enabled(tmp_path):
    store = SessionMetaStore(tmp_path)

    assert store.update("missing", {"provider": "anthropic"}) is None
    assert not (tmp_path / "missing" / "meta.json").exists()

    meta = store.update(
        "created",
        {"provider": "anthropic"},
        create=True,
        touch_updated_at=True,
        now_ms=123,
    )

    assert meta == {"provider": "anthropic", "updated_at": 123}
    assert json.loads((tmp_path / "created" / "meta.json").read_text(encoding="utf-8")) == meta
