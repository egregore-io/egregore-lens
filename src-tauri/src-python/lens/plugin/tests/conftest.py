"""Plugin tests own their data root and never reuse the host's default broker."""
import pytest

from lens.plugin import interop_commands


@pytest.fixture(autouse=True)
def _isolate_plugin_data(tmp_path, monkeypatch):
    previous_default = interop_commands._DEFAULT
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "lens-data"))
    monkeypatch.setattr(interop_commands, "_DEFAULT", None)
    try:
        yield
    finally:
        owned_default = interop_commands._DEFAULT
        if owned_default is not None and owned_default is not previous_default:
            owned_default.close()
        # The shared monkeypatch fixture restores env/singleton mutations in
        # reverse order, including overrides made by individual tests. Never
        # close, inspect, reconcile, or delete the previous host-owned store.
