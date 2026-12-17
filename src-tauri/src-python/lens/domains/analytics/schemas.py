"""Typed schemas for Lens unified proxy & ticket analytics (T-1631 / T-1626).

Strictly counts, timestamps, pricing/budget configs, and opaque IDs — never
prompt text, response bodies, tool payloads, or credentials.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


AnalyticsWindow = Literal["24h", "7d", "14d", "30d", "90d"]
UsageSource = Literal["proxy", "harness"]
AttributionSource = Literal["pact_episode", "board_interval", "unattributed"]
ActiveTimeSource = Literal["pact_and_proxy", "proxy_latency", "none"]
BudgetScopeKind = Literal["global", "project", "agent", "role", "team"]
BudgetPeriod = Literal["daily", "weekly"]
BudgetStatus = Literal["ok", "warning", "exceeded"]
RequestStatusClass = Literal["all", "ok", "error"]


class _AnalyticsModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, serialize_by_alias=True, extra="forbid")


class ModelPriceRate(_AnalyticsModel):
    """Per-1M-token USD rates for a model family or exact model ID."""

    input_per_million_usd: float = Field(ge=0.0, alias="inputPerMillionUsd")
    output_per_million_usd: float = Field(ge=0.0, alias="outputPerMillionUsd")
    cache_read_per_million_usd: float = Field(default=0.0, ge=0.0, alias="cacheReadPerMillionUsd")
    cache_creation_per_million_usd: float = Field(
        default=0.0, ge=0.0, alias="cacheCreationPerMillionUsd"
    )
    source: Literal["builtin", "custom"] = "builtin"


class BudgetRule(_AnalyticsModel):
    """Soft spend budget rule for LiteLLM-style alerting."""

    id: str = Field(min_length=1, max_length=96)
    label: str = Field(min_length=1, max_length=120)
    scope_kind: BudgetScopeKind = Field(alias="scopeKind")
    scope_id: str = Field(default="", max_length=128, alias="scopeId")
    period: BudgetPeriod = "daily"
    limit_usd: float = Field(gt=0.0, alias="limitUsd")
    warn_at_pct: float = Field(default=80.0, ge=1.0, le=100.0, alias="warnAtPct")
    enabled: bool = True


class AnalyticsConfig(_AnalyticsModel):
    """Lightweight team-configurable pricing, budgets, and active-turn settings."""

    version: int = 1
    currency: str = Field(default="USD", max_length=8)
    active_turn_idle_gap_ms: int = Field(
        default=300_000, ge=10_000, le=3_600_000, alias="activeTurnIdleGapMs"
    )
    intra_turn_call_gap_ms: int = Field(
        default=60_000, ge=1_000, le=600_000, alias="intraTurnCallGapMs"
    )
    model_price_overrides: dict[str, ModelPriceRate] = Field(
        default_factory=dict, alias="modelPriceOverrides"
    )
    budgets: list[BudgetRule] = Field(default_factory=list)


class AnalyticsConfigResult(_AnalyticsModel):
    config: AnalyticsConfig
    config_path: str = Field(alias="configPath")
    builtin_model_prices: dict[str, ModelPriceRate] = Field(
        default_factory=dict, alias="builtinModelPrices"
    )


class AnalyticsSetConfigArgs(_AnalyticsModel):
    config: AnalyticsConfig


class UsageTotals(_AnalyticsModel):
    requests: int = 0
    error_requests: int = Field(default=0, alias="errorRequests")
    input_tokens: int = Field(default=0, alias="inputTokens")
    output_tokens: int = Field(default=0, alias="outputTokens")
    cache_read_tokens: int = Field(default=0, alias="cacheReadTokens")
    cache_creation_tokens: int = Field(default=0, alias="cacheCreationTokens")
    total_tokens: int = Field(default=0, alias="totalTokens")
    cost_usd: float | None = Field(default=None, alias="costUsd")
    priced_requests: int = Field(default=0, alias="pricedRequests")
    unpriced_requests: int = Field(default=0, alias="unpricedRequests")
    active_time_ms: int = Field(default=0, alias="activeTimeMs")
    active_time_source: ActiveTimeSource = Field(default="none", alias="activeTimeSource")
    avg_latency_ms: float | None = Field(default=None, alias="avgLatencyMs")


class TrendBucket(_AnalyticsModel):
    bucket_start_ms: int = Field(alias="bucketStartMs")
    bucket_label: str = Field(alias="bucketLabel")
    requests: int = 0
    error_requests: int = Field(default=0, alias="errorRequests")
    input_tokens: int = Field(default=0, alias="inputTokens")
    output_tokens: int = Field(default=0, alias="outputTokens")
    cache_read_tokens: int = Field(default=0, alias="cacheReadTokens")
    cache_creation_tokens: int = Field(default=0, alias="cacheCreationTokens")
    total_tokens: int = Field(default=0, alias="totalTokens")
    cost_usd: float | None = Field(default=None, alias="costUsd")
    active_time_ms: int = Field(default=0, alias="activeTimeMs")


class ModelBreakdownRow(_AnalyticsModel):
    model: str
    providers: list[str] = Field(default_factory=list)
    harnesses: list[str] = Field(default_factory=list)
    totals: UsageTotals
    price_source: Literal["builtin", "custom", "unpriced"] = Field(
        default="unpriced", alias="priceSource"
    )


class AgentBreakdownRow(_AnalyticsModel):
    agent_id: str = Field(alias="agentId")
    agent_name: str = Field(alias="agentName")
    role: str | None = None
    project_ids: list[str] = Field(default_factory=list, alias="projectIds")
    harnesses: list[str] = Field(default_factory=list)
    models: list[str] = Field(default_factory=list)
    tickets_touched: int = Field(default=0, alias="ticketsTouched")
    review_rounds: int = Field(default=0, alias="reviewRounds")
    daily_tokens: list[int] = Field(default_factory=list, alias="dailyTokens")
    daily_active_time_ms: list[int] = Field(default_factory=list, alias="dailyActiveTimeMs")
    totals: UsageTotals


class ProjectBreakdownRow(_AnalyticsModel):
    project_id: str = Field(alias="projectId")
    project_name: str = Field(alias="projectName")
    agent_count: int = Field(default=0, alias="agentCount")
    ticket_count: int = Field(default=0, alias="ticketCount")
    totals: UsageTotals


class RoleBreakdownRow(_AnalyticsModel):
    role: str
    agent_count: int = Field(default=0, alias="agentCount")
    totals: UsageTotals


class TicketAgentBreakdownRow(_AnalyticsModel):
    agent_id: str = Field(alias="agentId")
    agent_name: str = Field(alias="agentName")
    role: str | None = None
    models: list[str] = Field(default_factory=list)
    review_verdicts: int = Field(default=0, alias="reviewVerdicts")
    totals: UsageTotals


class ReviewRoundEvent(_AnalyticsModel):
    round_number: int = Field(alias="roundNumber")
    verdict: Literal["passed", "held", "in_review"]
    author: str
    at_ms: int = Field(alias="atMs")


class TicketBreakdownRow(_AnalyticsModel):
    ticket_ref: str = Field(alias="ticketRef")
    ticket_id: str | None = Field(default=None, alias="ticketId")
    title: str = ""
    project_id: str | None = Field(default=None, alias="projectId")
    project_name: str | None = Field(default=None, alias="projectName")
    status: str | None = None
    first_started_at_ms: int | None = Field(default=None, alias="firstStartedAtMs")
    completed_at_ms: int | None = Field(default=None, alias="completedAtMs")
    review_rounds: int = Field(default=0, alias="reviewRounds")
    held_rounds: int = Field(default=0, alias="heldRounds")
    passed_rounds: int = Field(default=0, alias="passedRounds")
    agents: list[TicketAgentBreakdownRow] = Field(default_factory=list)
    totals: UsageTotals


class EpisodeBreakdownRow(_AnalyticsModel):
    episode_id: str = Field(alias="episodeId")
    agent_id: str = Field(alias="agentId")
    agent_name: str = Field(alias="agentName")
    ticket_ref: str | None = Field(default=None, alias="ticketRef")
    project_id: str | None = Field(default=None, alias="projectId")
    turn_count: int = Field(default=0, alias="turnCount")
    started_at_ms: int | None = Field(default=None, alias="startedAtMs")
    ended_at_ms: int | None = Field(default=None, alias="endedAtMs")
    totals: UsageTotals


class ReviewRoundsSummary(_AnalyticsModel):
    tickets_with_reviews: int = Field(default=0, alias="ticketsWithReviews")
    total_review_rounds: int = Field(default=0, alias="totalReviewRounds")
    held_rounds: int = Field(default=0, alias="heldRounds")
    passed_rounds: int = Field(default=0, alias="passedRounds")
    review_requests: int = Field(default=0, alias="reviewRequests")
    review_tokens: int = Field(default=0, alias="reviewTokens")
    review_cost_usd: float | None = Field(default=None, alias="reviewCostUsd")
    review_active_time_ms: int = Field(default=0, alias="reviewActiveTimeMs")


class BudgetEvaluation(_AnalyticsModel):
    id: str
    label: str
    scope_kind: BudgetScopeKind = Field(alias="scopeKind")
    scope_id: str = Field(alias="scopeId")
    period: BudgetPeriod
    limit_usd: float = Field(alias="limitUsd")
    spent_usd: float = Field(alias="spentUsd")
    warn_at_pct: float = Field(alias="warnAtPct")
    utilization_pct: float = Field(alias="utilizationPct")
    status: BudgetStatus
    window_start_ms: int = Field(alias="windowStartMs")
    window_end_ms: int = Field(alias="windowEndMs")


class AnalyticsAlert(_AnalyticsModel):
    budget_id: str = Field(alias="budgetId")
    label: str
    scope_kind: BudgetScopeKind = Field(alias="scopeKind")
    scope_id: str = Field(alias="scopeId")
    period: BudgetPeriod
    severity: Literal["warning", "exceeded"]
    spent_usd: float = Field(alias="spentUsd")
    limit_usd: float = Field(alias="limitUsd")
    utilization_pct: float = Field(alias="utilizationPct")
    message: str


class AnalyticsSourcesInfo(_AnalyticsModel):
    nexus_logs_db_available: bool = Field(alias="nexusLogsDbAvailable")
    pact_index_available: bool = Field(alias="pactIndexAvailable")
    board_db_available: bool = Field(alias="boardDbAvailable")
    harness_usage_available: bool = Field(default=False, alias="harnessUsageAvailable")
    truncated: bool = False
    scanned_events: int = Field(default=0, alias="scannedEvents")
    window_start_ms: int = Field(alias="windowStartMs")
    window_end_ms: int = Field(alias="windowEndMs")


class AnalyticsSummaryArgs(_AnalyticsModel):
    window: AnalyticsWindow = "7d"
    timezone: str = "UTC"
    project_id: str | None = Field(default=None, alias="projectId")
    agent_id: str | None = Field(default=None, alias="agentId")
    role: str | None = None
    model: str | None = None
    ticket_ref: str | None = Field(default=None, alias="ticketRef")


class AnalyticsSummaryResult(_AnalyticsModel):
    window: AnalyticsWindow
    timezone: str
    totals: UsageTotals
    series: list[TrendBucket] = Field(default_factory=list)
    by_model: list[ModelBreakdownRow] = Field(default_factory=list, alias="byModel")
    by_agent: list[AgentBreakdownRow] = Field(default_factory=list, alias="byAgent")
    by_project: list[ProjectBreakdownRow] = Field(default_factory=list, alias="byProject")
    by_role: list[RoleBreakdownRow] = Field(default_factory=list, alias="byRole")
    by_ticket: list[TicketBreakdownRow] = Field(default_factory=list, alias="byTicket")
    by_episode: list[EpisodeBreakdownRow] = Field(default_factory=list, alias="byEpisode")
    review_rounds: ReviewRoundsSummary = Field(
        default_factory=ReviewRoundsSummary, alias="reviewRounds"
    )
    budgets: list[BudgetEvaluation] = Field(default_factory=list)
    alerts: list[AnalyticsAlert] = Field(default_factory=list)
    sources: AnalyticsSourcesInfo


class AnalyticsAgentUsageArgs(_AnalyticsModel):
    agent_id: str | None = Field(default=None, alias="agentId")
    agent_name: str | None = Field(default=None, alias="agentName")
    window: AnalyticsWindow = "7d"
    timezone: str = "UTC"


class AnalyticsAgentUsageResult(_AnalyticsModel):
    agent_id: str = Field(alias="agentId")
    agent_name: str = Field(alias="agentName")
    role: str | None = None
    project_ids: list[str] = Field(default_factory=list, alias="projectIds")
    window: AnalyticsWindow
    totals: UsageTotals
    day_totals: UsageTotals = Field(alias="dayTotals")
    series: list[TrendBucket] = Field(default_factory=list)
    by_model: list[ModelBreakdownRow] = Field(default_factory=list, alias="byModel")
    by_ticket: list[TicketBreakdownRow] = Field(default_factory=list, alias="byTicket")
    budgets: list[BudgetEvaluation] = Field(default_factory=list)
    alerts: list[AnalyticsAlert] = Field(default_factory=list)
    sources: AnalyticsSourcesInfo


class AnalyticsTicketUsageArgs(_AnalyticsModel):
    ticket_ref: str | None = Field(default=None, alias="ticketRef")
    ticket_id: str | None = Field(default=None, alias="ticketId")
    timezone: str = "UTC"


class AnalyticsTicketUsageResult(_AnalyticsModel):
    ticket_ref: str = Field(alias="ticketRef")
    ticket_id: str | None = Field(default=None, alias="ticketId")
    title: str = ""
    project_id: str | None = Field(default=None, alias="projectId")
    project_name: str | None = Field(default=None, alias="projectName")
    status: str | None = None
    first_started_at_ms: int | None = Field(default=None, alias="firstStartedAtMs")
    completed_at_ms: int | None = Field(default=None, alias="completedAtMs")
    review_rounds: int = Field(default=0, alias="reviewRounds")
    held_rounds: int = Field(default=0, alias="heldRounds")
    passed_rounds: int = Field(default=0, alias="passedRounds")
    review_timeline: list[ReviewRoundEvent] = Field(default_factory=list, alias="reviewTimeline")
    totals: UsageTotals
    agents: list[TicketAgentBreakdownRow] = Field(default_factory=list)
    by_model: list[ModelBreakdownRow] = Field(default_factory=list, alias="byModel")
    episodes: list[EpisodeBreakdownRow] = Field(default_factory=list)
    sources: AnalyticsSourcesInfo


class RequestLogRow(_AnalyticsModel):
    id: str
    ts_ms: int = Field(alias="tsMs")
    agent_id: str = Field(alias="agentId")
    agent_name: str = Field(alias="agentName")
    session_id: str | None = Field(default=None, alias="sessionId")
    provider: str | None = None
    harness: str | None = None
    account_ref: str | None = Field(default=None, alias="accountRef")
    model: str | None = None
    status: int | None = None
    latency_ms: int | None = Field(default=None, alias="latencyMs")
    input_tokens: int = Field(default=0, alias="inputTokens")
    output_tokens: int = Field(default=0, alias="outputTokens")
    cache_read_tokens: int = Field(default=0, alias="cacheReadTokens")
    cache_creation_tokens: int = Field(default=0, alias="cacheCreationTokens")
    total_tokens: int = Field(default=0, alias="totalTokens")
    cost_usd: float | None = Field(default=None, alias="costUsd")
    ticket_ref: str | None = Field(default=None, alias="ticketRef")
    project_id: str | None = Field(default=None, alias="projectId")
    role: str | None = None
    episode_id: str | None = Field(default=None, alias="episodeId")
    in_review_round: bool = Field(default=False, alias="inReviewRound")
    attribution_source: AttributionSource = Field(default="unattributed", alias="attributionSource")
    source: UsageSource = "proxy"


class AnalyticsRequestLogArgs(_AnalyticsModel):
    window: AnalyticsWindow = "7d"
    timezone: str = "UTC"
    project_id: str | None = Field(default=None, alias="projectId")
    agent_id: str | None = Field(default=None, alias="agentId")
    role: str | None = None
    model: str | None = None
    ticket_ref: str | None = Field(default=None, alias="ticketRef")
    status_class: RequestStatusClass = Field(default="all", alias="statusClass")
    limit: int = Field(default=100, ge=1, le=500)
    offset: int = Field(default=0, ge=0)


class AnalyticsRequestLogResult(_AnalyticsModel):
    rows: list[RequestLogRow] = Field(default_factory=list)
    total_count: int = Field(default=0, alias="totalCount")
    has_more: bool = Field(default=False, alias="hasMore")
    sources: AnalyticsSourcesInfo
