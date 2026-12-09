"""Bus tests own their data root and the process-wide default bus."""
import pytest

from lens.bus import reset_default_bus


@pytest.fixture(autouse=True)
def _isolate_bus(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "lens-data"))
    reset_default_bus()
    from lens.bus import default_bus

    default_bus().set_delivery("sync")   # tests observe delivery right after commit
    yield
    reset_default_bus()
