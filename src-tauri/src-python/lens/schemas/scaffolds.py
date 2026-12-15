"""Scaffold wire shapes — runtime scaffold state/invocation plus the
scaffold-settings panel (introspected fields, schemas, configs) and
scaffold profiles."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field

_SCHEMA_WIRE_CONFIG = ConfigDict(populate_by_name=True, serialize_by_alias=True)


# --- Runtime scaffold state / invocation -----------------------------------

class ScaffoldStateArgs(BaseModel):
    session_id: str
    scaffold_key: str


class ScaffoldStateMetadata(BaseModel):
    source: str = "appspace_state_manager"
    runtime_attached: bool = False
    revision: int | None = None


class ScaffoldStateRecord(BaseModel):
    scaffold_key: str
    scaffold_type: str | None = None
    state: dict[str, Any] = Field(default_factory=dict)
    metadata: ScaffoldStateMetadata = Field(default_factory=ScaffoldStateMetadata)


class ScaffoldStateResult(BaseModel):
    model_config = _SCHEMA_WIRE_CONFIG
    schema_version: str = Field(default="lens.scaffold_state.v1", alias="schema")
    session_id: str
    appspace: str = "egregore"
    scaffold_key: str
    state: dict[str, Any] = Field(default_factory=dict)
    metadata: ScaffoldStateMetadata = Field(default_factory=ScaffoldStateMetadata)


class ScaffoldStatesResult(BaseModel):
    model_config = _SCHEMA_WIRE_CONFIG
    schema_version: str = Field(default="lens.scaffold_states.v1", alias="schema")
    session_id: str
    appspace: str = "egregore"
    scaffolds: list[ScaffoldStateRecord] = Field(default_factory=list)


class InvokeScaffoldArgs(BaseModel):
    scaffold_type: str | None = None
    scaffold_key: str | None = None
    operation: str
    params: dict[str, Any] = {}
    session_id: str | None = None
    agent_id: str | None = None
    action_id: str | None = Field(default=None, min_length=1, max_length=160)


class InvokeScaffoldResult(BaseModel):
    model_config = _SCHEMA_WIRE_CONFIG
    ok: bool
    schema_version: str = Field(default="lens.scaffold_control_result.v1", alias="schema")
    session_id: str | None = None
    scaffold_key: str | None = None
    result: Any = None
    operation: str | None = None
    agent_id: str | None = None
    state_invalidated: bool = True
    snapshot: dict[str, Any] | None = None


# --- Scaffold settings -----------------------------------------------------
#
# Settings panel = per-scaffold params introspected from each scaffold's
# __init__. Each field gets a type kind so the UI can render the right
# input (number / checkbox / text / select / json textarea).

class ScaffoldField(BaseModel):
    name: str
    kind: str       # "int" | "float" | "bool" | "str" | "select" | "json"
    default: Any = None
    description: str = ""
    optional: bool = False
    # Populated only when kind == "select" (Literal types).
    choices: list[str] | None = None


class ScaffoldSchema(BaseModel):
    scaffold_id: str            # "shell" | "file_manager" | …
    label: str                  # display name
    description: str
    fields: list[ScaffoldField]
    # @operation method names exposed by this scaffold. Lets the UI
    # render disabled_operations as a checkbox picker instead of a JSON
    # textarea (typing operation names is error-prone).
    operations: list[str] = []
    # Field names hoisted out of `fields` and into the global "Agent"
    # section in the UI. Hidden from per-scaffold rendering, but still
    # applied per-scaffold on save.
    agent_section_fields: list[str] = []


class ScaffoldSchemasResult(BaseModel):
    scaffolds: list[ScaffoldSchema]


class ScaffoldConfigsResult(BaseModel):
    # Map scaffold_id → user-set kwargs dict. Empty dict for scaffolds
    # never explicitly configured (they boot with defaults).
    configs: dict[str, dict[str, Any]]


class UpdateScaffoldConfigsArgs(BaseModel):
    # Replace the entire per-scaffold config map atomically. Apply
    # rebuilds the agent and reloads the current session's history so
    # conversation continuity is preserved.
    configs: dict[str, dict[str, Any]]


class ScaffoldProfileMeta(BaseModel):
    id: str
    name: str
    scaffolds: list[str]
    instruction_profile_name: str | None = None
    created_at: int
    updated_at: int
    builtin: bool = False


class ScaffoldProfileListResult(BaseModel):
    profiles: list[ScaffoldProfileMeta]


class ScaffoldProfileBundle(BaseModel):
    id: str
    name: str
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    instruction_profile_name: str | None = None
    instructions: str = ""
    builtin: bool = False
    created_at: int
    updated_at: int


class ActiveScaffoldProfileResult(BaseModel):
    profile_id: str
    bundle: ScaffoldProfileBundle


class SaveScaffoldProfileBundleArgs(BaseModel):
    name: str
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    instruction_profile_name: str | None = None
    instructions: str = ""
    profile_id: str | None = None


class GetScaffoldProfileArgs(BaseModel):
    profile_id: str


class ApplyScaffoldProfileArgs(BaseModel):
    profile_id: str


class InstructionsResult(BaseModel):
    content: str
    path: str           # absolute path to the .md file backing this


class UpdateInstructionsArgs(BaseModel):
    content: str
