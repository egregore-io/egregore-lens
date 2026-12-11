"""Usage / subscription rate-limit wire shapes."""

from __future__ import annotations

from typing import Literal

from pydantic import UUID4, BaseModel, ConfigDict, Field, SecretStr, StrictBool, model_validator


class UsageBucket(BaseModel):
    """One subscription rate-limit window."""
    label: str
    utilization_pct: float | None = None
    resets_at: str | None = None


class UsageExtra(BaseModel):
    """Extra-usage credit balance on top of subscription buckets."""
    is_enabled: bool = False
    monthly_limit: float | None = None
    used_credits: float | None = None
    utilization_pct: float | None = None
    currency: str | None = None


class UsageArgs(BaseModel):
    provider_id: str | None = None


class UsageResult(BaseModel):
    """Subscription utilization snapshot for the active OAuth provider.
    ``available=False`` when the user isn't on a known OAuth path or
    the upstream call failed — the UI hides the pill in that case."""
    available: bool = False
    provider: str | None = None         # "claude-code" / "codex" / "gemini-cli"
    plan: str | None = None             # "Pro", "Max", "Plus" — provider-specific
    buckets: list[UsageBucket] = []
    extra: UsageExtra | None = None
    fetched_at: str | None = None       # ISO timestamp
    error: str | None = None


UsageProvider = Literal["claude", "codex", "agy", "opencode-go", "glm"]
NativeProvider = Literal["claude", "agy"]


class QuotaWindow(BaseModel):
    key: str
    label: str
    percent_left: float | None = Field(default=None, ge=0, le=100, allow_inf_nan=False)
    remaining_amount: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    resets_at: int | None = None
    # Governing weekly allowance for history and agent alerts. Model-only limits remain visible.
    weekly: bool = False


class ResetCredits(BaseModel):
    available_count: int = Field(ge=0)
    applicable_count: int | None = Field(default=None, ge=0)
    expires_at: list[int] = Field(default_factory=list)


class QuotaReading(BaseModel):
    auth_state: Literal["ok", "expired", "no_access", "not_seen"] = "not_seen"
    observed_at: int | None = None
    plan: str | None = None
    windows: list[QuotaWindow] = Field(default_factory=list)
    reset_credits: ResetCredits | None = None
    retry_after: int | None = Field(default=None, exclude=True)


class UsageSample(BaseModel):
    at: int
    percent_left: float


class UsageAccount(QuotaReading):
    account_version: str | None = None
    connected: bool = False
    provider: UsageProvider
    slot: int
    label: str | None = None
    enabled: bool
    stale: bool
    next_check_at: int | None
    capture_command: str | None = None
    history: list[UsageSample] = Field(default_factory=list)


class UsageDashboard(BaseModel):
    accounts: list[UsageAccount]
    warn: int
    alert: int


class UsageThresholds(BaseModel):
    warn: int = Field(ge=1, le=99)
    alert: int = Field(ge=1, le=99)

    @model_validator(mode="after")
    def ordered(self):
        if self.alert >= self.warn:
            raise ValueError("Alert must be below warning.")
        return self


class UsageEnabled(BaseModel):
    provider: UsageProvider
    slot: int = Field(default=1, ge=1, le=2**31 - 1)
    enabled: StrictBool


class UsageRenameAccount(BaseModel):
    provider: UsageProvider
    slot: int = Field(ge=1, le=2**31 - 1)
    label: str | None = None


class UsageAddProfile(BaseModel):
    provider: NativeProvider


class UsageRemoveProfile(UsageAddProfile):
    slot: int = Field(ge=2, le=2**31 - 1)


class UsageVendor(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True, extra="forbid")
    provider: UsageProvider


class UsageSlot(UsageVendor):
    slot: int = Field(ge=1, le=2**31 - 1)


class UsageRemoveAccount(UsageSlot):
    account_version: str | None = Field(default=None, min_length=1, max_length=128)


class UsageOAuthSlot(UsageSlot):
    provider: Literal["claude", "codex", "agy"]


class UsageLoginAttempt(UsageOAuthSlot):
    login_id: str = Field(min_length=1, max_length=128)


class UsageConnectKey(UsageSlot):
    provider: Literal["glm", "opencode-go"]
    api_key: SecretStr


class UsageLoginStatus(BaseModel):
    status: Literal["pending", "complete", "cancelled", "failed", "expired"]
    in_flight: bool = False
    step: str | None = None
    detail: str | None = None
    error: str | None = None


class UsageLoginStart(BaseModel):
    status: Literal["pending", "complete", "unconfigured"]
    login_id: str | None = None
    authorization_url: None = None
    callback_required: Literal[False] = False


class UsageNewAccount(BaseModel):
    slot: int
    dashboard: UsageDashboard


class UsageRedeem(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    slot: int = Field(ge=1, le=2**31 - 1)
    account_version: str = Field(min_length=1, max_length=128)
    request_id: UUID4
    confirmed: StrictBool


class UsageRedemption(BaseModel):
    outcome: Literal["reset", "already_redeemed", "uncertain", "refused"]
    dashboard: UsageDashboard


class UsageActiveAgent(BaseModel):
    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True, extra="forbid")

    name: str = Field(min_length=1)
    agent_id: str = Field(default="", alias="agentId")
    session_id: str = Field(default="", alias="sessionId")
    presence: str = Field(min_length=1)
    project: str = ""


class UsageActiveAgentsResult(BaseModel):
    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True, extra="forbid")

    status: Literal["available", "unavailable"] = "available"
    reason: str | None = None
    agents: list[UsageActiveAgent] = Field(default_factory=list)
