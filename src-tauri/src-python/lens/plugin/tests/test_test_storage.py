"""Safety controls: never construct a default broker before proving isolation."""
import os
from pathlib import Path
import sqlite3

import pytest

from lens.plugin import interop_commands
from lens.plugin.interop import InteropBroker


def test_default_broker_root_is_pytest_owned_before_construction(tmp_path):
    # This guard must fail before default_broker() could open an ambient DB.
    root = os.environ.get("LENS_DATA_HOME")
    assert root is not None and Path(root).is_relative_to(tmp_path)
    assert interop_commands._DEFAULT is None
    broker = interop_commands.default_broker()
    database = Path(broker.store.db.execute("PRAGMA database_list").fetchone()[2])
    assert database.is_relative_to(tmp_path)
    assert database == Path(root) / "plugin-interop/authority.sqlite3"


def test_explicit_custom_broker_does_not_become_default(tmp_path):
    from lens.plugin.loader import load_bundled_plugins
    custom = InteropBroker(tmp_path / "explicit.sqlite3")
    try:
        registry = load_bundled_plugins(tmp_path / "empty-plugins", interop=custom)
        assert registry.interop is custom
        assert interop_commands._DEFAULT is None
        assert custom.store.db.execute("SELECT 1").fetchone() == (1,)
    finally:
        custom.close()


def test_fixture_closes_its_default_and_restores_previous_state(tmp_path, monkeypatch):
    from lens.plugin.tests.conftest import _isolate_plugin_data
    previous_root = os.environ["LENS_DATA_HOME"]
    previous = InteropBroker(tmp_path / "previous.sqlite3")
    monkeypatch.setattr(interop_commands, "_DEFAULT", previous)
    nested_patch = pytest.MonkeyPatch()
    fixture = _isolate_plugin_data.__wrapped__(tmp_path / "nested", nested_patch)
    try:
        next(fixture)
        assert Path(os.environ["LENS_DATA_HOME"]).is_relative_to(tmp_path / "nested")
        assert interop_commands._DEFAULT is None
        owned = interop_commands.default_broker()
        with pytest.raises(StopIteration):
            next(fixture)
        nested_patch.undo()
        assert interop_commands._DEFAULT is previous
        assert os.environ["LENS_DATA_HOME"] == previous_root
        with pytest.raises(sqlite3.ProgrammingError, match="closed"):
            owned.store.db.execute("SELECT 1")
        assert previous.store.db.execute("SELECT 1").fetchone() == (1,)
    finally:
        fixture.close()
        nested_patch.undo()
        previous.close()
        monkeypatch.setattr(interop_commands, "_DEFAULT", None)
