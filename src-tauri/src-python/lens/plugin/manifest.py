"""``lens-plugin.json`` — the manifest: declarative, validated at load.

The manifest declares EXISTENCE (ids, slots, capabilities, backend, sidecars);
code binds BEHAVIOR at activation. Validation errors follow the gate error
contract and name the file, the field, and the exact fix.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from lens.plugin.gate import KNOWN_CAPABILITIES, PluginGateError

MANIFEST_FILENAME = "lens-plugin.json"

_ID_PATTERN = re.compile(r"^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$")
_PLUGIN_OPEN_CAP = re.compile(r"^plugin:[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+:open$")


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class SurfaceContribution(_Model):
    id: str
    label: str | None = None
    slot: Literal["main", "right", "left", "bottom"] = "main"
    chrome: Literal["main", "inspector", "rail"] = "main"
    header_inset: Literal["offset", "under"] | None = Field(
        default=None, alias="headerInset"
    )
    region_claim: Literal["shared", "exclusive"] | None = Field(
        default=None, alias="regionClaim"
    )
    companion_of: str | None = Field(default=None, alias="companionOf")
    listed: bool = True
    restorable_params: list[str] | None = Field(
        default=None, alias="restorableParams"
    )


class RailContribution(_Model):
    id: str
    placement: Literal["section", "item"] = "section"
    label: str


class CommandContribution(_Model):
    id: str
    title: str


class AgentToolContribution(_Model):
    id: str
    description: str | None = None


class Contributions(_Model):
    surfaces: list[SurfaceContribution] = []
    rail: list[RailContribution] = []
    commands: list[CommandContribution] = []
    agent_tools: list[AgentToolContribution] = Field(
        default=[], alias="agentTools"
    )
    settings: list[dict] = []


class BackendDecl(_Model):
    kind: Literal["python", "process"]
    module: str | None = None               # python import path
    command: list[str] | None = None        # process launch


class SidecarHealth(_Model):
    kind: Literal["http"] = "http"
    url: str


class SidecarDecl(_Model):
    id: str
    command: list[str]
    health: SidecarHealth | None = None
    restart: Literal["backoff", "never"] = "backoff"
    env: dict[str, str] = {}


class PluginManifest(_Model):
    id: str
    name: str
    version: str
    description: str | None = None
    kernel: str | None = None
    contributes: Contributions = Contributions()
    capabilities: list[str] = []
    frontend: dict | None = None
    backend: BackendDecl | None = None
    sidecars: list[SidecarDecl] = []
    activation: list[str] = []

    @property
    def namespace(self) -> str:
        """Wire namespace = the id's LAST SEGMENT (`lens.nexus` → `nexus`)."""
        return self.id.rsplit(".", 1)[-1]


def load_manifest(plugin_dir: Path) -> PluginManifest:
    """Load + validate a plugin's manifest, gate error contract on failure."""
    path = plugin_dir / MANIFEST_FILENAME
    plugin_id = plugin_dir.name
    if not path.is_file():
        raise PluginGateError(
            plugin_id, str(path), "manifest not found",
            f"Create {MANIFEST_FILENAME} at the plugin root",
        )
    try:
        raw = json.loads(path.read_text())
    except json.JSONDecodeError as err:
        raise PluginGateError(
            plugin_id, f"{MANIFEST_FILENAME}:{err.lineno}",
            f"invalid JSON ({err.msg})", "Fix the JSON syntax",
        ) from err
    try:
        manifest = PluginManifest.model_validate(raw)
    except ValidationError as err:
        first = err.errors()[0]
        locus = f"{MANIFEST_FILENAME}#{'.'.join(str(p) for p in first['loc'])}"
        raise PluginGateError(
            plugin_id, locus, first["msg"],
            "Match the manifest schema in internal/design/plugin-contracts-v1.md",
        ) from err
    _validate(manifest, plugin_dir)
    return manifest


def _validate(manifest: PluginManifest, plugin_dir: Path) -> None:
    mid = manifest.id
    if not _ID_PATTERN.match(mid):
        raise PluginGateError(
            mid, f"{MANIFEST_FILENAME}#id",
            f'"{mid}" is not a valid plugin id',
            'Use reverse-DNS lowercase, e.g. "lens.nexus"',
        )
    if plugin_dir.name != mid:
        raise PluginGateError(
            mid, str(plugin_dir),
            f'plugin folder "{plugin_dir.name}" must match the manifest id',
            f'Rename the folder to "{mid}"',
        )
    for capability in manifest.capabilities:
        if capability in KNOWN_CAPABILITIES or _PLUGIN_OPEN_CAP.match(capability):
            continue
        raise PluginGateError(
            mid, f"{MANIFEST_FILENAME}#capabilities",
            f'unknown capability "{capability}"',
            f"Use one of: {', '.join(sorted(KNOWN_CAPABILITIES))},"
            f" or plugin:<id>:open",
        )
    for index, surface in enumerate(manifest.contributes.surfaces):
        if surface.slot == "main" and surface.header_inset not in ("offset", "under"):
            raise PluginGateError(
                mid, f"{MANIFEST_FILENAME}#contributes.surfaces[{index}]",
                f'surface "{surface.id}" declares slot "main" without headerInset',
                'Add "headerInset": "offset" | "under"',
            )
    if manifest.sidecars and "sidecar" not in manifest.capabilities:
        raise PluginGateError(
            mid, f"{MANIFEST_FILENAME}#sidecars",
            "sidecars declared without the sidecar capability",
            'Add "sidecar" to capabilities',
        )
    if manifest.backend is not None:
        if manifest.backend.kind == "python" and not manifest.backend.module:
            raise PluginGateError(
                mid, f"{MANIFEST_FILENAME}#backend",
                'backend kind "python" requires a module',
                'Add "module": "<import path>", e.g. "lens_nexus.backend"',
            )
        if manifest.backend.kind == "process" and not manifest.backend.command:
            raise PluginGateError(
                mid, f"{MANIFEST_FILENAME}#backend",
                'backend kind "process" requires a command',
                'Add "command": ["<executable>", ...]',
            )
