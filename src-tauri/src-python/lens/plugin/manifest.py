"""``lens-plugin.json`` loader.

The manifest contract is generated from the language-neutral schema in
``src/plugin/schema``. This module keeps the historical Python import path
stable while delegating validation/model shape to the generated artifact.
"""

from __future__ import annotations

import json
from pathlib import Path

from pydantic import ValidationError

from lens.plugin.gate import PluginGateError
from lens.plugin.generated_schema import (
    AgentToolContribution,
    BackendDecl,
    CommandContribution,
    Contributions,
    FileEditorContribution,
    GateViolation,
    PluginManifest,
    RailContribution,
    SidecarDecl,
    SidecarHealth,
    SurfaceContribution,
    schema_violation_for_raw,
)

MANIFEST_FILENAME = "lens-plugin.json"


def _raise_gate(violation: GateViolation) -> None:
    raise PluginGateError(
        violation.plugin_id,
        violation.locus,
        violation.problem,
        violation.fix,
    )
    # Chrome presentation contract (frontend-only semantics, but the strict
    # manifest model must accept the field or the whole plugin fails to load).
    presentation: Literal["chat", "view"] | None = None


def _validation_locus(err: ValidationError) -> str:
    first = err.errors()[0]
    parts = []
    for part in first["loc"]:
        if isinstance(part, int) and parts:
            parts[-1] = f"{parts[-1]}[{part}]"
        else:
            parts.append(str(part))
    return f"{MANIFEST_FILENAME}#{'.'.join(parts)}"


def load_manifest(plugin_dir: Path) -> PluginManifest:
    """Load + validate a plugin's manifest, gate error contract on failure."""
    path = plugin_dir / MANIFEST_FILENAME
    plugin_id = plugin_dir.name
    if not path.is_file():
        raise PluginGateError(
            plugin_id,
            str(path),
            "manifest not found",
            f"Create {MANIFEST_FILENAME} at the plugin root",
        )
    try:
        # Preserve signed integer zero until the interop gate can reject it;
        # Python's default parse_int would silently turn JSON -0 into +0.
        raw = json.loads(path.read_text(), parse_int=lambda value: -0.0 if value == "-0" else int(value))
    except json.JSONDecodeError as err:
        raise PluginGateError(
            plugin_id,
            f"{MANIFEST_FILENAME}:{err.lineno}",
            f"invalid JSON ({err.msg})",
            "Fix the JSON syntax",
        ) from err

    violation = schema_violation_for_raw(plugin_id, raw)
    if violation is not None:
        _raise_gate(violation)

    try:
        manifest = PluginManifest.model_validate(raw)
    except ValidationError as err:
        first = err.errors()[0]
        raise PluginGateError(
            plugin_id,
            _validation_locus(err),
            first["msg"],
            "Match the manifest schema in src/plugin/schema",
        ) from err
    # T-1170: lane declarations and uses are gated here, with the exact fix.
    from lens.bus.declarations import parse_manifest_lanes

    parse_manifest_lanes(manifest.id, manifest.lanes, manifest.lane_uses)
    # T-1326 / C24: plugin data declarations are gated here with the same contract.
    if manifest.data is not None:
        from lens.plugin.data.declarations import parse_manifest_data

        parse_manifest_data(manifest.id, manifest.data, manifest.capabilities, manifest.requires)
    return manifest
