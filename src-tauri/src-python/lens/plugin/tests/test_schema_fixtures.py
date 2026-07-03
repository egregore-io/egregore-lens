"""Shared plugin manifest fixture corpus for Python.

The TypeScript loader and Python plugin host must produce the same pass/fail
result over these files. The fixtures live with the neutral schema source.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from lens.plugin.gate import PluginGateError
from lens.plugin.manifest import load_manifest

FIXTURES_DIR = (
    Path(__file__).resolve().parents[5]
    / "src"
    / "plugin"
    / "schema"
    / "fixtures"
)


def _fixtures() -> list[dict]:
    rows = []
    for path in sorted(FIXTURES_DIR.glob("*.json")):
        rows.append(json.loads(path.read_text()))
    return rows


@pytest.mark.parametrize("fixture", _fixtures(), ids=lambda f: f["name"])
def test_shared_schema_fixture_corpus(tmp_path: Path, fixture: dict) -> None:
    plugin_dir = tmp_path / fixture["folder"]
    plugin_dir.mkdir(parents=True)
    (plugin_dir / "lens-plugin.json").write_text(json.dumps(fixture["raw"]))

    if fixture["valid"]:
        manifest = load_manifest(plugin_dir)
        assert manifest.id == fixture["folder"]
        return

    with pytest.raises(PluginGateError) as err:
        load_manifest(plugin_dir)
    message = str(err.value)
    for expected in fixture.get("errorContains", []):
        assert expected in message
