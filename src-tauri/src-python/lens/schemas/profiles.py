"""Profile wire shapes.

A profile is a reusable bundle of agent boot config: name, provider,
system instructions, scaffold ids + per-scaffold configs, and any
agent params. Apply = parameterized new_session — fresh agent built
from the bundle, conversation starts clean. Profiles persist in
$XDG_DATA_HOME/egregore-lens/profiles/{id}.json.

Also covers overseer profiles and the profile-manager snapshot that
aggregates the whole profiles/agents/scaffolds surface.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel

from lens.schemas.agents import AgentMeta
from lens.schemas.common import ProviderGroup, ScaffoldInfo
from lens.schemas.scaffolds import ScaffoldProfileMeta, ScaffoldSchema


PROFILE_METADATA_ORG = "egregore-lens.v1"

ProfileOrigin = Literal["user", "extension", "system"]


class ProfileProvenance(BaseModel):
    """Typed provenance stamped on a profile, stored under the profile's `extra`
    bag (egregore `ProfileBase.extra`), e.g.

        extra = {"org": "egregore-lens.v1", "origin": "extension", "owner": "action-board"}

    Namespaced + versioned by `org` so the struct can evolve. `origin` is the
    load-bearing field: only `user` profiles are user-selectable; everything else
    is machine-owned (the Action Board assistant, the concierge, ...). Parse via
    `from_extra` so the raw `Any` bag never leaves this gate.
    """

    org: str = PROFILE_METADATA_ORG
    origin: ProfileOrigin = "user"
    owner: str | None = None

    @classmethod
    def from_extra(cls, extra: dict[str, Any] | None) -> "ProfileProvenance | None":
        """Parse stored provenance. Returns None when no `origin` is recorded
        (a legacy profile) so the caller can backfill from the id heuristic."""
        data = extra or {}
        origin = data.get("origin")
        if origin not in ("user", "extension", "system"):
            return None
        return cls(
            org=str(data.get("org") or PROFILE_METADATA_ORG),
            origin=origin,
            owner=data.get("owner"),
        )

    def to_extra(self) -> dict[str, Any]:
        return {"org": self.org, "origin": self.origin, "owner": self.owner}


class ProfileMeta(BaseModel):
    id: str
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    scaffolds: list[str]
    # Provenance: who owns this profile. Only "user" profiles are user-selectable
    # in the picker; "extension"/"system" are machine-owned. Defaults to "user";
    # the resolver backfills legacy profiles from the id heuristic.
    origin: ProfileOrigin = "user"
    created_at: int
    updated_at: int


class ProfileListResult(BaseModel):
    profiles: list[ProfileMeta]


class ProfileBundle(BaseModel):
    """Full profile contents — what gets serialized to disk and applied.

    On disk: each profile is a directory `profiles/<id>/` containing
    `profile.json` (everything except `instructions`) and `instructions.md`
    (the long-form markdown system prompt). The two-file split mirrors how
    the data is shaped — small structured config vs. prose. Wire-shape over
    IPC keeps both halves combined in one ProfileBundle for simplicity.
    """
    id: str
    source_profile_id: str | None = None
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    instructions: str = ""
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    # Default send mode for sessions booted from this profile. UI-facing
    # values are "call" | "stream"; Egregore aliases "acall" / "astream"
    # are accepted and normalized before dispatch.
    call_mode: str = "call"
    # Agent-level mutable settings — keyed by LensAgent.SETTINGS_FIELDS
    # name (max_tool_hops, tool_retention, etc). Empty dict = use the
    # LensAgent built-in defaults. Persisted into the profile so the
    # full agent config travels with it.
    agent_settings: dict[str, Any] = {}
    # True for the auto-bootstrapped default profile. Frontend treats it
    # as undeletable / unrenameable so the system always has a profile.
    builtin: bool = False
    # Open metadata bag mirroring egregore `ProfileBase.extra`; round-trips
    # unknown keys to egregore on sync. Holds typed provenance (org/origin/owner)
    # read via `ProfileProvenance.from_extra`, never raw.
    extra: dict[str, Any] = {}
    created_at: int
    updated_at: int


class ActiveProfileResult(BaseModel):
    profile_id: str
    bundle: ProfileBundle
    source_profile_id: str | None = None
    matched_profile_id: str | None = None
    is_saved_match: bool = False


class SaveProfileArgs(BaseModel):
    """Persist the running agent's current config as a named profile.
    Reuses an existing profile_id (overwrite) or mints a new one."""
    name: str
    profile_id: str | None = None


class SaveProfileBundleArgs(BaseModel):
    """Persist a profile from a complete bundle — used by the editor
    modal to save without touching the running agent. id may be omitted
    on create (mints one) or supplied to overwrite an existing profile.
    """
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    instructions: str = ""
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    call_mode: str = "call"
    agent_settings: dict[str, Any] = {}
    profile_id: str | None = None
    session_id: str | None = None
    # Who is creating this profile. Omitted by the user editor (→ a user
    # profile); set by extension/system creators (the Action Board assistant
    # passes origin="extension", owner="action-board").
    provenance: ProfileProvenance | None = None


class GetProfileArgs(BaseModel):
    profile_id: str


class ApplyProfileArgs(BaseModel):
    profile_id: str
    session_id: str | None = None


class RenameProfileArgs(BaseModel):
    profile_id: str
    name: str


class DeleteProfileArgs(BaseModel):
    profile_id: str


class ProfileManagerSnapshotResult(BaseModel):
    active: ActiveProfileResult
    profiles: list[ProfileMeta]
    scaffold_profiles: list[ScaffoldProfileMeta]
    provider_groups: list[ProviderGroup]
    agents: list[AgentMeta] = []
    scaffolds: list[ScaffoldInfo] = []
    scaffold_schemas: list[ScaffoldSchema] = []
