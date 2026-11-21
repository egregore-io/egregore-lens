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
        if "logo" in fixture["raw"]:
            assert manifest.logo == fixture["raw"]["logo"]
        return

    with pytest.raises(PluginGateError) as err:
        load_manifest(plugin_dir)
    message = str(err.value)
    for expected in fixture.get("errorContains", []):
        assert expected in message


def test_runtime_link_kind_rule_matches_projects_storage() -> None:
    # The manifest write declaration and the Projects storage slice must
    # accept exactly the same kind tokens; drift would let a manifest declare
    # a kind storage refuses, or the reverse.
    from lens.domains.projects.crud import _RUNTIME_LINK_TOKEN_RULE
    from lens.plugin.generated_schema import RUNTIME_LINK_KIND_PATTERN_SOURCE

    assert RUNTIME_LINK_KIND_PATTERN_SOURCE == f"^{_RUNTIME_LINK_TOKEN_RULE}$"


# Regression: every REAL bundled plugin manifest must validate against the
# backend PluginManifest Pydantic model. This catches the extra=forbid trap —
# where a new manifest field is added to the frontend + the PANE_PICKER_FIELDS
# frozenset but NOT to the hand-written Pydantic model class, so the backend
# rejects the manifest at load and the whole plugin backend silently dies
# (→ "unknown command"). The fixture corpus alone did not cover this.
_PLUGINS_DIR = Path(__file__).resolve().parents[5] / "plugins"


def _bundled_plugin_dirs() -> list[Path]:
    if not _PLUGINS_DIR.is_dir():
        return []
    return sorted(p for p in _PLUGINS_DIR.iterdir() if (p / "lens-plugin.json").is_file())


@pytest.mark.parametrize(
    "plugin_dir", _bundled_plugin_dirs(), ids=lambda p: p.name
)
def test_bundled_manifest_validates_against_backend_model(plugin_dir: Path) -> None:
    # load_manifest raises PluginGateError if the backend model rejects it.
    manifest = load_manifest(plugin_dir)
    assert manifest.id
