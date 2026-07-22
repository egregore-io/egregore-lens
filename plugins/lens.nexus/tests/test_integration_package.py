from __future__ import annotations

import json
from pathlib import Path


PLUGIN_ROOT = Path(__file__).parents[1]


def test_lens_integration_has_its_own_backend_entrypoint() -> None:
    from lens_nexus_plugin.backend import NexusBackend, register

    assert NexusBackend.__module__ == "lens_nexus_plugin.backend"
    assert register.__module__ == "lens_nexus_plugin.backend"


def test_manifest_activates_only_the_integration_package() -> None:
    manifest = json.loads((PLUGIN_ROOT / "lens-plugin.json").read_text())
    assert manifest["backend"] == {
        "kind": "python",
        "module": "lens_nexus_plugin.backend",
    }
    assert [
        path.name
        for path in (
            PLUGIN_ROOT / "lens_nexus" / "backend.py",
            PLUGIN_ROOT / "lens_nexus" / "observe.py",
            PLUGIN_ROOT / "lens_nexus" / "schemas.py",
        )
        if path.exists()
    ] == []
