import pytest


@pytest.fixture(autouse=True)
def isolated_native_quota_home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path / "user"))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "native-data"))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "native-codex"))
