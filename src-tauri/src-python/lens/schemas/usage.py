"""Usage / subscription rate-limit wire shapes."""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field, StrictBool, model_validator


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


class UsageSample(BaseModel):
    at: int
    percent_left: float


class UsageAccount(QuotaReading):
    provider: UsageProvider
    slot: int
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


class UsageAddProfile(BaseModel):
    provider: NativeProvider


class UsageRemoveProfile(UsageAddProfile):
    slot: int = Field(ge=2, le=2**31 - 1)


class UsageReset(BaseModel):
    confirmed: StrictBool
    request_id: UUID
