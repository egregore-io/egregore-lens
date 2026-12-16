"""Pure, deterministic aggregation engine for Lens unified proxy & ticket analytics (T-1631).

Combines:
- Body-free proxy usage counts (`logs.db` `proxy.usage.observed`)
- PACT episode spans & active turn timestamps (never wall-clock idle)
- Action Board ticket intervals, review rounds, projects, and roles
- LiteLLM-inspired model pricing, soft budgets, and alerts
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone as dt_timezone
from pathlib import Path
import time
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from lens.domains.analytics.pricing import (
    compute_request_cost_usd,
    load_analytics_config,
)
from lens.domains.analytics.schemas import (
    ActiveTimeSource,
    AgentBreakdownRow,
    AnalyticsAgentUsageResult,
    AnalyticsAlert,
    AnalyticsConfig,
    AnalyticsRequestLogResult,
    AnalyticsSourcesInfo,
    AnalyticsSummaryResult,
    AnalyticsTicketUsageResult,
    AnalyticsWindow,
    AttributionSource,
    BudgetEvaluation,
    BudgetRule,
    EpisodeBreakdownRow,
    ModelBreakdownRow,
    ProjectBreakdownRow,
    RequestLogRow,
    RequestStatusClass,
    ReviewRoundEvent,
    ReviewRoundsSummary,
    RoleBreakdownRow,
    TicketAgentBreakdownRow,
    TicketBreakdownRow,
    TrendBucket,
    UsageTotals,
)
from lens.domains.analytics.sources import (
    BoardContext,
    PactEpisodeSpan,
    PactTurnStamp,
    RawUsageEvent,
    TicketInterval,
    read_board_context,
    read_pact_activity,
    read_proxy_usage_events,
)

WINDOW_DAYS: dict[AnalyticsWindow, int] = {
    "24h": 1,
    "7d": 7,
    "14d": 14,
    "30d": 30,
}


@dataclass(slots=True)
class AttributedUsageEvent:
    raw: RawUsageEvent
    agent_id: str
    agent_name: str
    role: str | None
    project_id: str | None
    project_name: str | None
    ticket_ref: str | None
    ticket_id: str | None
    episode_id: str | None
    in_review_round: bool
    attribution_source: AttributionSource
    cost_usd: float | None
    price_source: str  # "builtin" | "custom" | "unpriced"

    @property
    def total_tokens(self) -> int:
        return (
            self.raw.input_tokens
            + self.raw.output_tokens
            + self.raw.cache_read_tokens
            + self.raw.cache_creation_tokens
        )

    @property
    def is_error(self) -> bool:
        return self.raw.status is not None and self.raw.status >= 400


@dataclass(slots=True)
class _TotalsAccum:
    requests: int = 0
    error_requests: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_creation_tokens: int = 0
    cost_sum: float = 0.0
    priced_requests: int = 0
    unpriced_requests: int = 0
    latency_sum: int = 0
    latency_count: int = 0
    events_for_time: list[tuple[str, int, int]] = field(default_factory=list)  # (agent_id, ts_ms, latency_ms)

    def add(self, ev: AttributedUsageEvent) -> None:
        self.requests += 1
        if ev.is_error:
            self.error_requests += 1
        self.input_tokens += ev.raw.input_tokens
        self.output_tokens += ev.raw.output_tokens
        self.cache_read_tokens += ev.raw.cache_read_tokens
        self.cache_creation_tokens += ev.raw.cache_creation_tokens
        if ev.cost_usd is not None:
            self.cost_sum += ev.cost_usd
            self.priced_requests += 1
        else:
            self.unpriced_requests += 1
        if ev.raw.latency_ms is not None and ev.raw.latency_ms >= 0:
            self.latency_sum += ev.raw.latency_ms
            self.latency_count += 1
        self.events_for_time.append((ev.agent_id, ev.raw.ts_ms, ev.raw.latency_ms or 0))

    def to_model(
        self,
        *,
        active_time_ms: int,
        active_time_source: ActiveTimeSource,
    ) -> UsageTotals:
        total_tokens = (
            self.input_tokens
            + self.output_tokens
            + self.cache_read_tokens
            + self.cache_creation_tokens
        )
        cost_usd = round(self.cost_sum, 6) if self.priced_requests > 0 else None
        avg_latency = (
            round(self.latency_sum / self.latency_count, 1)
            if self.latency_count > 0
            else None
        )
        return UsageTotals(
            requests=self.requests,
            errorRequests=self.error_requests,
            inputTokens=self.input_tokens,
            outputTokens=self.output_tokens,
            cacheReadTokens=self.cache_read_tokens,
            cacheCreationTokens=self.cache_creation_tokens,
            totalTokens=total_tokens,
            costUsd=cost_usd,
            pricedRequests=self.priced_requests,
            unpricedRequests=self.unpriced_requests,
            activeTimeMs=active_time_ms,
            activeTimeSource=active_time_source,
            avgLatencyMs=avg_latency,
        )


def _resolve_timezone(tz_name: str) -> ZoneInfo:
    try:
        return ZoneInfo(tz_name or "UTC")
    except (ValueError, ZoneInfoNotFoundError) as exc:
        raise ValueError(f"Unknown time zone: {tz_name}") from exc


def _window_bounds(window: AnalyticsWindow, tz: ZoneInfo, now_ms: int) -> tuple[int, int]:
    if window == "24h":
        return max(0, now_ms - 86_400_000), now_ms
    days = WINDOW_DAYS[window]
    now_dt = datetime.fromtimestamp(now_ms / 1000.0, tz)
    midnight = now_dt.replace(hour=0, minute=0, second=0, microsecond=0)
    start_dt = midnight - timedelta(days=days - 1)
    return int(start_dt.timestamp() * 1000), now_ms


def _canonical_agent(raw_agent: str, board: BoardContext) -> tuple[str, str, str | None, list[str]]:
    key = raw_agent.strip().lower()
    canonical_id = board.alias_to_agent_id.get(key, raw_agent.strip() or "unknown")
    entry = board.agents.get(canonical_id)
    if entry is not None:
        return entry.agent_id, entry.display_name, entry.role, list(entry.project_ids)
    return canonical_id, canonical_id, None, []


def _match_agent_key(candidate: str, agent_id: str, agent_name: str, board: BoardContext) -> bool:
    c = candidate.strip().lower()
    if not c:
        return False
    if c == agent_id.lower() or c == agent_name.lower():
        return True
    resolved = board.alias_to_agent_id.get(c)
    return resolved == agent_id


def _resolve_project_name_or_id(project_hint: str | None, board: BoardContext) -> tuple[str | None, str | None]:
    if not project_hint:
        return None, None
    hint = project_hint.strip()
    if hint in board.projects:
        return hint, board.projects[hint]
    lower = hint.lower()
    for pid, pname in board.projects.items():
        if pname.strip().lower() == lower:
            return pid, pname
    return hint, hint


def _attribute_events(
    raw_events: list[RawUsageEvent],
    episodes: list[PactEpisodeSpan],
    turns: list[PactTurnStamp],
    board: BoardContext,
    config: AnalyticsConfig,
) -> list[AttributedUsageEvent]:
    # Pre-index episodes by session_id and identity_id for fast matching
    episodes_by_session: dict[str, list[PactEpisodeSpan]] = defaultdict(list)
    episodes_by_identity: dict[str, list[PactEpisodeSpan]] = defaultdict(list)
    for ep in episodes:
        for sid in ep.session_ids:
            episodes_by_session[sid].append(ep)
        if ep.identity_id:
            episodes_by_identity[ep.identity_id.lower()].append(ep)

    # Pre-index PACT turns by session_id for exact turn-level ticket anchor lookup
    turns_by_session: dict[str, list[PactTurnStamp]] = defaultdict(list)
    for t in turns:
        if t.session_id and t.ticket_refs:
            turns_by_session[t.session_id].append(t)

    # Pre-index board intervals by canonical agent ID, newest-started first so
    # switching to a new ticket wins over an older still-open interval.
    intervals_by_agent: dict[str, list[TicketInterval]] = defaultdict(list)
    for interval in board.intervals:
        canonical = board.alias_to_agent_id.get(interval.agent_key.strip().lower(), interval.agent_key.strip())
        intervals_by_agent[canonical].append(interval)
    for iv_list in intervals_by_agent.values():
        iv_list.sort(key=lambda iv: (iv.start_ms, iv.end_ms), reverse=True)

    out: list[AttributedUsageEvent] = []
    for raw in raw_events:
        agent_id, agent_name, role, agent_projects = _canonical_agent(raw.agent_id, board)
        cost_usd, price_source = compute_request_cost_usd(
            model=raw.model,
            input_tokens=raw.input_tokens,
            output_tokens=raw.output_tokens,
            cache_read_tokens=raw.cache_read_tokens,
            cache_creation_tokens=raw.cache_creation_tokens,
            config=config,
        )

        ticket_ref: str | None = None
        ticket_id: str | None = None
        project_id: str | None = None
        project_name: str | None = None
        episode_id: str | None = None
        in_review_round = False
        attribution: AttributionSource = "unattributed"

        # 1. Precedence #1: PACT episode overlapping timestamp (strictly metadata/anchors)
        matched_ep: PactEpisodeSpan | None = None
        cand_eps: list[PactEpisodeSpan] = []
        if raw.session_id and raw.session_id in episodes_by_session:
            cand_eps = episodes_by_session[raw.session_id]
        else:
            for key in (agent_id.lower(), agent_name.lower()):
                if key in episodes_by_identity:
                    cand_eps = episodes_by_identity[key]
                    break

        for ep in cand_eps:
            if ep.started_at_ms - 60_000 <= raw.ts_ms <= ep.ended_at_ms + 60_000:
                matched_ep = ep
                break

        if matched_ep is not None:
            episode_id = matched_ep.episode_id
            if matched_ep.ticket_refs:
                ticket_ref = matched_ep.ticket_refs[0]
                attribution = "pact_episode"
            if matched_ep.project:
                project_id, project_name = _resolve_project_name_or_id(matched_ep.project, board)

        # Fallback to turn-level PACT ticket anchor within active idle gap when episode had none
        if ticket_ref is None and raw.session_id and raw.session_id in turns_by_session:
            nearest_ref: str | None = None
            nearest_dist = config.active_turn_idle_gap_ms + 1
            for turn in turns_by_session[raw.session_id]:
                dist = abs(raw.ts_ms - turn.timestamp_ms)
                if dist < nearest_dist and turn.ticket_refs:
                    nearest_dist = dist
                    nearest_ref = turn.ticket_refs[0]
            if nearest_ref is not None:
                ticket_ref = nearest_ref
                attribution = "pact_episode"

        # 2. Precedence #2: Action Board active ticket interval (in_progress / in_review)
        matched_interval: TicketInterval | None = None
        for iv in intervals_by_agent.get(agent_id, []):
            if iv.start_ms <= raw.ts_ms <= iv.end_ms:
                if ticket_ref is None or iv.ticket_ref == ticket_ref:
                    matched_interval = iv
                    if iv.in_review:
                        in_review_round = True
                    break

        if ticket_ref is None and matched_interval is not None:
            ticket_ref = matched_interval.ticket_ref
            ticket_id = matched_interval.ticket_id
            attribution = "board_interval"
            if matched_interval.project_id:
                project_id = matched_interval.project_id
                project_name = board.projects.get(project_id, project_id)

        # Enrich ticket metadata (id, project, review-round overlap) when ticket_ref is known
        if ticket_ref is not None:
            meta = board.tickets_by_ref.get(ticket_ref)
            if meta is not None:
                ticket_id = meta.ticket_id
                if meta.project_id:
                    project_id = meta.project_id
                    project_name = meta.project_name or board.projects.get(meta.project_id, meta.project_id)
                if not in_review_round:
                    for iv in intervals_by_agent.get(agent_id, []):
                        if iv.ticket_ref == ticket_ref and iv.in_review and iv.start_ms <= raw.ts_ms <= iv.end_ms:
                            in_review_round = True
                            break

        # If still no project, assign ONLY when agent belongs unambiguously to exactly 1 project
        if project_id is None and len(agent_projects) == 1:
            project_id = agent_projects[0]
            project_name = board.projects.get(project_id, project_id)

        out.append(
            AttributedUsageEvent(
                raw=raw,
                agent_id=agent_id,
                agent_name=agent_name,
                role=role,
                project_id=project_id,
                project_name=project_name,
                ticket_ref=ticket_ref,
                ticket_id=ticket_id,
                episode_id=episode_id,
                in_review_round=in_review_round,
                attribution_source=attribution,
                cost_usd=cost_usd,
                price_source=price_source,
            )
        )
    return out


def compute_active_time_ms(
    events_for_time: list[tuple[str, int, int]],
    pact_turns: list[PactTurnStamp],
    *,
    config: AnalyticsConfig,
    session_filter: set[str] | None = None,
    ticket_filter: str | None = None,
) -> tuple[int, ActiveTimeSource]:
    """Compute active turn time (NEVER wall-clock idle time).

    Merges per-agent active intervals formed by:
    - Proxy requests: `[ts_ms - latency_ms, ts_ms]` bridged across gaps `<= intra_turn_call_gap_ms`
    - Matching PACT turn clusters: successive turns separated by `<= active_turn_idle_gap_ms`
    """
    if not events_for_time and not pact_turns:
        return 0, "none"

    proxy_spans_by_agent: dict[str, list[tuple[int, int]]] = defaultdict(list)
    for agent_id, ts_ms, latency_ms in events_for_time:
        dur = max(0, latency_ms)
        start = max(0, ts_ms - dur)
        proxy_spans_by_agent[agent_id].append((start, ts_ms))

    # Merge proxy bursts per agent (gap <= intra_turn_call_gap_ms counts as same active turn)
    gap_proxy = config.intra_turn_call_gap_ms
    total_proxy_ms = 0
    for spans in proxy_spans_by_agent.values():
        spans.sort()
        cur_s, cur_e = spans[0]
        for s, e in spans[1:]:
            if s - cur_e <= gap_proxy:
                cur_e = max(cur_e, e)
            else:
                total_proxy_ms += max(0, cur_e - cur_s)
                cur_s, cur_e = s, e
        total_proxy_ms += max(0, cur_e - cur_s)

    # Filter relevant PACT turns when available
    relevant_turns: dict[str, list[int]] = defaultdict(list)
    for turn in pact_turns:
        if session_filter is not None and turn.session_id not in session_filter:
            continue
        if ticket_filter is not None and ticket_filter not in turn.ticket_refs:
            continue
        key = turn.session_id or turn.who_name or "default"
        relevant_turns[key].append(turn.timestamp_ms)

    if not relevant_turns:
        if total_proxy_ms > 0:
            return total_proxy_ms, "proxy_latency"
        return 0, "none"

    gap_pact = config.active_turn_idle_gap_ms
    total_pact_ms = 0
    for stamps in relevant_turns.values():
        stamps.sort()
        cur_s = stamps[0]
        cur_e = stamps[0]
        for ts in stamps[1:]:
            if ts - cur_e <= gap_pact:
                cur_e = ts
            else:
                total_pact_ms += max(0, cur_e - cur_s)
                cur_s = ts
                cur_e = ts
        total_pact_ms += max(0, cur_e - cur_s)

    # Combine without double-counting: take the larger of active PACT turn span and proxy active burst
    active_ms = max(total_pact_ms, total_proxy_ms)
    source: ActiveTimeSource = "pact_and_proxy" if total_pact_ms > 0 else ("proxy_latency" if total_proxy_ms > 0 else "none")
    return active_ms, source


def _matches_filters(
    ev: AttributedUsageEvent,
    *,
    project_id: str | None = None,
    agent_id: str | None = None,
    role: str | None = None,
    model: str | None = None,
    ticket_ref: str | None = None,
) -> bool:
    if project_id:
        p = project_id.strip().lower()
        if (ev.project_id or "").lower() != p and (ev.project_name or "").lower() != p:
            return False
    if agent_id:
        a = agent_id.strip().lower()
        if ev.agent_id.lower() != a and ev.agent_name.lower() != a:
            return False
    if role:
        if (ev.role or "").strip().lower() != role.strip().lower():
            return False
    if model:
        if (ev.raw.model or "").strip().lower() != model.strip().lower():
            return False
    if ticket_ref:
        if (ev.ticket_ref or "").upper() != ticket_ref.strip().upper():
            return False
    return True


def _build_trend_series(
    events: list[AttributedUsageEvent],
    *,
    window: AnalyticsWindow,
    tz: ZoneInfo,
    start_ms: int,
    end_ms: int,
    config: AnalyticsConfig,
) -> list[TrendBucket]:
    buckets: list[tuple[int, int, str]] = []
    if window == "24h":
        start_dt = datetime.fromtimestamp(start_ms / 1000.0, tz).replace(minute=0, second=0, microsecond=0)
        for i in range(25):
            b_start = start_dt + timedelta(hours=i)
            b_end = b_start + timedelta(hours=1)
            s_ms = int(b_start.timestamp() * 1000)
            e_ms = int(b_end.timestamp() * 1000)
            if s_ms > end_ms:
                break
            buckets.append((s_ms, e_ms, b_start.strftime("%H:00")))
    else:
        days = WINDOW_DAYS[window]
        start_dt = datetime.fromtimestamp(start_ms / 1000.0, tz).replace(hour=0, minute=0, second=0, microsecond=0)
        for i in range(days):
            b_start = start_dt + timedelta(days=i)
            b_end = b_start + timedelta(days=1)
            buckets.append((int(b_start.timestamp() * 1000), int(b_end.timestamp() * 1000), b_start.strftime("%d %b")))

    accums = [_TotalsAccum() for _ in buckets]
    for ev in events:
        for idx, (b_s, b_e, _) in enumerate(buckets):
            if b_s <= ev.raw.ts_ms < b_e or (idx == len(buckets) - 1 and ev.raw.ts_ms == b_e):
                accums[idx].add(ev)
                break

    out: list[TrendBucket] = []
    for (b_s, _, label), acc in zip(buckets, accums):
        active_ms, _ = compute_active_time_ms(acc.events_for_time, [], config=config)
        totals = acc.to_model(active_time_ms=active_ms, active_time_source="proxy_latency" if active_ms else "none")
        out.append(
            TrendBucket(
                bucketStartMs=b_s,
                bucketLabel=label,
                requests=totals.requests,
                errorRequests=totals.error_requests,
                inputTokens=totals.input_tokens,
                outputTokens=totals.output_tokens,
                cacheReadTokens=totals.cache_read_tokens,
                cacheCreationTokens=totals.cache_creation_tokens,
                totalTokens=totals.total_tokens,
                costUsd=totals.cost_usd,
                activeTimeMs=active_ms,
            )
        )
    return out


def _evaluate_budgets(
    all_events: list[AttributedUsageEvent],
    config: AnalyticsConfig,
    *,
    tz: ZoneInfo,
    now_ms: int,
    agent_filter: str | None = None,
) -> tuple[list[BudgetEvaluation], list[AnalyticsAlert]]:
    if not config.budgets:
        return [], []

    now_dt = datetime.fromtimestamp(now_ms / 1000.0, tz)
    day_start = int(now_dt.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
    week_start = int((now_dt.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=6)).timestamp() * 1000)

    evals: list[BudgetEvaluation] = []
    alerts: list[AnalyticsAlert] = []
    for rule in config.budgets:
        if not rule.enabled:
            continue
        if agent_filter:
            if rule.scope_kind == "agent" and rule.scope_id.strip().lower() != agent_filter.lower():
                continue
            if rule.scope_kind not in ("global", "agent"):
                continue
        w_start = day_start if rule.period == "daily" else week_start
        spent = 0.0
        for ev in all_events:
            if ev.raw.ts_ms < w_start or ev.raw.ts_ms > now_ms or ev.cost_usd is None:
                continue
            if not _rule_matches_event(rule, ev):
                continue
            spent += ev.cost_usd
        spent_rounded = round(spent, 6)
        util_pct = round((spent / rule.limit_usd) * 100.0, 2) if rule.limit_usd > 0 else 0.0
        if util_pct >= 100.0:
            status = "exceeded"
        elif util_pct >= rule.warn_at_pct:
            status = "warning"
        else:
            status = "ok"
        ev_model = BudgetEvaluation(
            id=rule.id,
            label=rule.label,
            scopeKind=rule.scope_kind,
            scopeId=rule.scope_id,
            period=rule.period,
            limitUsd=rule.limit_usd,
            spentUsd=spent_rounded,
            warnAtPct=rule.warn_at_pct,
            utilizationPct=util_pct,
            status=status,
            windowStartMs=w_start,
            windowEndMs=now_ms,
        )
        evals.append(ev_model)
        if status in ("warning", "exceeded"):
            alerts.append(
                AnalyticsAlert(
                    budgetId=rule.id,
                    label=rule.label,
                    scopeKind=rule.scope_kind,
                    scopeId=rule.scope_id,
                    period=rule.period,
                    severity=status,
                    spentUsd=spent_rounded,
                    limitUsd=rule.limit_usd,
                    utilizationPct=util_pct,
                    message=(
                        f"{rule.label} ({rule.period}) reached {util_pct:.1f}% "
                        f"(${spent_rounded:.4f} / ${rule.limit_usd:.2f})"
                    ),
                )
            )
    return evals, alerts


def _rule_matches_event(rule: BudgetRule, ev: AttributedUsageEvent) -> bool:
    sid = rule.scope_id.strip().lower()
    if rule.scope_kind in ("global", "team"):
        return True if not sid else ((ev.project_id or "").lower() == sid or (ev.project_name or "").lower() == sid)
    if rule.scope_kind == "project":
        return (ev.project_id or "").lower() == sid or (ev.project_name or "").lower() == sid
    if rule.scope_kind == "agent":
        return ev.agent_id.lower() == sid or ev.agent_name.lower() == sid
    if rule.scope_kind == "role":
        return (ev.role or "").strip().lower() == sid
    return False


def _build_model_rows(events: list[AttributedUsageEvent], config: AnalyticsConfig) -> list[ModelBreakdownRow]:
    accums: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
    providers: dict[str, set[str]] = defaultdict(set)
    harnesses: dict[str, set[str]] = defaultdict(set)
    price_sources: dict[str, str] = {}
    for ev in events:
        m = ev.raw.model or "unknown"
        accums[m].add(ev)
        if ev.raw.provider:
            providers[m].add(ev.raw.provider)
        if ev.raw.harness:
            harnesses[m].add(ev.raw.harness)
        price_sources[m] = ev.price_source

    rows: list[ModelBreakdownRow] = []
    for model_name, acc in accums.items():
        active_ms, src = compute_active_time_ms(acc.events_for_time, [], config=config)
        rows.append(
            ModelBreakdownRow(
                model=model_name,
                providers=sorted(providers[model_name]),
                harnesses=sorted(harnesses[model_name]),
                totals=acc.to_model(active_time_ms=active_ms, active_time_source=src),
                priceSource=price_sources.get(model_name, "unpriced"),  # type: ignore[arg-type]
            )
        )
    rows.sort(key=lambda r: (r.totals.cost_usd or 0.0, r.totals.total_tokens, r.totals.requests), reverse=True)
    return rows


def _build_ticket_rows(
    events: list[AttributedUsageEvent],
    turns: list[PactTurnStamp],
    board: BoardContext,
    config: AnalyticsConfig,
) -> list[TicketBreakdownRow]:
    by_ticket: dict[str, list[AttributedUsageEvent]] = defaultdict(list)
    for ev in events:
        if ev.ticket_ref:
            by_ticket[ev.ticket_ref].append(ev)

    rows: list[TicketBreakdownRow] = []
    for tref, t_events in by_ticket.items():
        meta = board.tickets_by_ref.get(tref)
        t_acc = _TotalsAccum()
        agent_acc: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
        agent_meta: dict[str, tuple[str, str | None]] = {}
        agent_models: dict[str, set[str]] = defaultdict(set)
        agent_sessions: dict[str, set[str]] = defaultdict(set)
        sessions: set[str] = set()

        for ev in t_events:
            t_acc.add(ev)
            agent_acc[ev.agent_id].add(ev)
            agent_meta[ev.agent_id] = (ev.agent_name, ev.role)
            if ev.raw.model:
                agent_models[ev.agent_id].add(ev.raw.model)
            if ev.raw.session_id:
                sessions.add(ev.raw.session_id)
                agent_sessions[ev.agent_id].add(ev.raw.session_id)

        verdicts_by_agent: dict[str, int] = defaultdict(int)
        held_rounds = 0
        passed_rounds = 0
        review_rounds = 0
        if meta is not None:
            for rv in meta.review_events:
                if rv.verdict == "held":
                    held_rounds += 1
                    canonical = board.alias_to_agent_id.get(rv.author.lower(), rv.author)
                    verdicts_by_agent[canonical] += 1
                elif rv.verdict == "passed":
                    passed_rounds += 1
                    canonical = board.alias_to_agent_id.get(rv.author.lower(), rv.author)
                    verdicts_by_agent[canonical] += 1
            review_rounds = held_rounds + passed_rounds
            if review_rounds == 0:
                review_rounds = sum(1 for rv in meta.review_events if rv.verdict == "in_review")

        active_ms, active_src = compute_active_time_ms(
            t_acc.events_for_time,
            turns,
            config=config,
            session_filter=sessions,
            ticket_filter=tref,
        )

        agent_rows: list[TicketAgentBreakdownRow] = []
        for aid, a_acc in agent_acc.items():
            aname, arole = agent_meta[aid]
            a_active, a_src = compute_active_time_ms(
                a_acc.events_for_time,
                turns,
                config=config,
                session_filter=agent_sessions[aid],
                ticket_filter=tref,
            )
            agent_rows.append(
                TicketAgentBreakdownRow(
                    agentId=aid,
                    agentName=aname,
                    role=arole,
                    models=sorted(agent_models[aid]),
                    reviewVerdicts=verdicts_by_agent.get(aid, 0),
                    totals=a_acc.to_model(active_time_ms=a_active, active_time_source=a_src),
                )
            )
        agent_rows.sort(key=lambda r: (r.totals.total_tokens, r.totals.requests), reverse=True)

        rows.append(
            TicketBreakdownRow(
                ticketRef=tref,
                ticketId=meta.ticket_id if meta else None,
                title=meta.title if meta else "",
                projectId=meta.project_id if meta else t_events[0].project_id,
                projectName=meta.project_name if meta else t_events[0].project_name,
                status=meta.status if meta else None,
                firstStartedAtMs=meta.first_started_at_ms if meta else min(e.raw.ts_ms for e in t_events),
                completedAtMs=meta.completed_at_ms if meta else None,
                reviewRounds=review_rounds,
                heldRounds=held_rounds,
                passedRounds=passed_rounds,
                agents=agent_rows,
                totals=t_acc.to_model(active_time_ms=active_ms, active_time_source=active_src),
            )
        )
    rows.sort(key=lambda r: (r.totals.total_tokens, r.totals.requests), reverse=True)
    return rows


def compute_analytics_summary(
    *,
    window: AnalyticsWindow = "7d",
    timezone: str = "UTC",
    project_id: str | None = None,
    agent_id: str | None = None,
    role: str | None = None,
    model: str | None = None,
    ticket_ref: str | None = None,
    now_ms: int | None = None,
    logs_db_path: Path | None = None,
    pact_db_path: Path | None = None,
    board_db_path: Path | None = None,
    config_path: Path | None = None,
) -> AnalyticsSummaryResult:
    tz = _resolve_timezone(timezone)
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    start_ms, end_ms = _window_bounds(window, tz, now)
    config = load_analytics_config(config_path)

    # Always cover at least 7d for 7-day agent sparklines and weekly budgets
    spark_start, _ = _window_bounds("7d", tz, now)
    fetch_start = min(start_ms, spark_start, now - 7 * 86_400_000)
    raw_events, logs_avail, truncated = read_proxy_usage_events(
        since_ms=fetch_start,
        until_ms=end_ms,
        logs_db_path=logs_db_path,
    )
    episodes, turns, pact_avail = read_pact_activity(
        since_ms=fetch_start,
        until_ms=end_ms,
        pact_db_path=pact_db_path,
    )
    board = read_board_context(now_ms=now, board_db_path=board_db_path)

    attributed_all = _attribute_events(raw_events, episodes, turns, board, config)
    in_window = [
        ev
        for ev in attributed_all
        if start_ms <= ev.raw.ts_ms <= end_ms
        and _matches_filters(
            ev,
            project_id=project_id,
            agent_id=agent_id,
            role=role,
            model=model,
            ticket_ref=ticket_ref,
        )
    ]

    window_turns = [t for t in turns if start_ms <= t.timestamp_ms <= end_ms]

    # Totals
    total_acc = _TotalsAccum()
    all_sessions: set[str] = set()
    for ev in in_window:
        total_acc.add(ev)
        if ev.raw.session_id:
            all_sessions.add(ev.raw.session_id)
    total_active_ms, total_active_src = compute_active_time_ms(
        total_acc.events_for_time,
        window_turns,
        config=config,
        session_filter=all_sessions,
        ticket_filter=ticket_ref.strip().upper() if ticket_ref else None,
    )
    totals = total_acc.to_model(active_time_ms=total_active_ms, active_time_source=total_active_src)

    # Trend series
    series = _build_trend_series(
        in_window,
        window=window,
        tz=tz,
        start_ms=start_ms,
        end_ms=end_ms,
        config=config,
    )

    # By model
    by_model = _build_model_rows(in_window, config)

    # By agent
    agent_accums: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
    agent_events: dict[str, list[AttributedUsageEvent]] = defaultdict(list)
    agent_info: dict[str, tuple[str, str | None]] = {}
    agent_projects: dict[str, set[str]] = defaultdict(set)
    agent_harnesses: dict[str, set[str]] = defaultdict(set)
    agent_models: dict[str, set[str]] = defaultdict(set)
    agent_tickets: dict[str, set[str]] = defaultdict(set)
    agent_sessions: dict[str, set[str]] = defaultdict(set)
    agent_review_tickets: dict[str, set[str]] = defaultdict(set)

    for ev in in_window:
        aid = ev.agent_id
        agent_accums[aid].add(ev)
        agent_events[aid].append(ev)
        agent_info[aid] = (ev.agent_name, ev.role)
        if ev.project_id:
            agent_projects[aid].add(ev.project_id)
        if ev.raw.harness:
            agent_harnesses[aid].add(ev.raw.harness)
        if ev.raw.model:
            agent_models[aid].add(ev.raw.model)
        if ev.ticket_ref:
            agent_tickets[aid].add(ev.ticket_ref)
            if ev.in_review_round:
                agent_review_tickets[aid].add(ev.ticket_ref)
        if ev.raw.session_id:
            agent_sessions[aid].add(ev.raw.session_id)

    spark_start_ms, _ = _window_bounds("7d", tz, now)
    agent_events_7d: dict[str, list[AttributedUsageEvent]] = defaultdict(list)
    for ev in attributed_all:
        if spark_start_ms <= ev.raw.ts_ms <= end_ms and ev.agent_id in agent_accums:
            if _matches_filters(
                ev,
                project_id=project_id,
                agent_id=agent_id,
                role=role,
                model=model,
                ticket_ref=ticket_ref,
            ):
                agent_events_7d[ev.agent_id].append(ev)

    by_agent: list[AgentBreakdownRow] = []
    for aid, acc in agent_accums.items():
        aname, arole = agent_info[aid]
        a_active, a_src = compute_active_time_ms(
            acc.events_for_time,
            window_turns,
            config=config,
            session_filter=agent_sessions[aid],
        )
        spark_series = _build_trend_series(
            agent_events_7d.get(aid, agent_events[aid]),
            window="7d",
            tz=tz,
            start_ms=spark_start_ms,
            end_ms=end_ms,
            config=config,
        )
        by_agent.append(
            AgentBreakdownRow(
                agentId=aid,
                agentName=aname,
                role=arole,
                projectIds=sorted(agent_projects[aid]),
                harnesses=sorted(agent_harnesses[aid]),
                models=sorted(agent_models[aid]),
                ticketsTouched=len(agent_tickets[aid]),
                reviewRounds=len(agent_review_tickets[aid]),
                dailyTokens=[b.total_tokens for b in spark_series],
                dailyActiveTimeMs=[b.active_time_ms for b in spark_series],
                totals=acc.to_model(active_time_ms=a_active, active_time_source=a_src),
            )
        )
    by_agent.sort(key=lambda r: (r.totals.total_tokens, r.totals.requests), reverse=True)

    # By project
    proj_accums: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
    proj_names: dict[str, str] = {}
    proj_agents: dict[str, set[str]] = defaultdict(set)
    proj_tickets: dict[str, set[str]] = defaultdict(set)
    for ev in in_window:
        pid = ev.project_id or "unattributed"
        pname = ev.project_name or ("Unattributed" if pid == "unattributed" else pid)
        proj_accums[pid].add(ev)
        proj_names[pid] = pname
        proj_agents[pid].add(ev.agent_id)
        if ev.ticket_ref:
            proj_tickets[pid].add(ev.ticket_ref)
    by_project: list[ProjectBreakdownRow] = []
    for pid, acc in proj_accums.items():
        p_active, p_src = compute_active_time_ms(acc.events_for_time, [], config=config)
        by_project.append(
            ProjectBreakdownRow(
                projectId=pid,
                projectName=proj_names[pid],
                agentCount=len(proj_agents[pid]),
                ticketCount=len(proj_tickets[pid]),
                totals=acc.to_model(active_time_ms=p_active, active_time_source=p_src),
            )
        )
    by_project.sort(key=lambda r: (r.totals.total_tokens, r.totals.requests), reverse=True)

    # By role
    role_accums: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
    role_agents: dict[str, set[str]] = defaultdict(set)
    for ev in in_window:
        rlabel = ev.role or "Unassigned"
        role_accums[rlabel].add(ev)
        role_agents[rlabel].add(ev.agent_id)
    by_role: list[RoleBreakdownRow] = []
    for rlabel, acc in role_accums.items():
        r_active, r_src = compute_active_time_ms(acc.events_for_time, [], config=config)
        by_role.append(
            RoleBreakdownRow(
                role=rlabel,
                agentCount=len(role_agents[rlabel]),
                totals=acc.to_model(active_time_ms=r_active, active_time_source=r_src),
            )
        )
    by_role.sort(key=lambda r: (r.totals.total_tokens, r.totals.requests), reverse=True)

    # By ticket
    by_ticket = _build_ticket_rows(in_window, window_turns, board, config)

    # By episode
    ep_map = {ep.episode_id: ep for ep in episodes}
    ep_accums: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
    ep_first_ev: dict[str, AttributedUsageEvent] = {}
    for ev in in_window:
        if ev.episode_id:
            ep_accums[ev.episode_id].add(ev)
            ep_first_ev.setdefault(ev.episode_id, ev)
    by_episode: list[EpisodeBreakdownRow] = []
    for eid, acc in ep_accums.items():
        ep = ep_map.get(eid)
        first = ep_first_ev[eid]
        ep_turns = (
            [t for t in window_turns if ep.started_at_ms <= t.timestamp_ms <= ep.ended_at_ms]
            if ep is not None
            else []
        )
        e_active, e_src = compute_active_time_ms(
            acc.events_for_time,
            ep_turns,
            config=config,
            session_filter=ep.session_ids if ep is not None else set(),
        )
        by_episode.append(
            EpisodeBreakdownRow(
                episodeId=eid,
                agentId=first.agent_id,
                agentName=first.agent_name,
                ticketRef=first.ticket_ref,
                projectId=first.project_id,
                turnCount=ep.turn_count if ep else acc.requests,
                startedAtMs=ep.started_at_ms if ep else None,
                endedAtMs=ep.ended_at_ms if ep else None,
                totals=acc.to_model(active_time_ms=e_active, active_time_source=e_src),
            )
        )
    by_episode.sort(key=lambda r: (r.totals.total_tokens, r.totals.requests), reverse=True)

    # Review rounds aggregate
    review_acc = _TotalsAccum()
    for ev in in_window:
        if ev.in_review_round:
            review_acc.add(ev)
    rev_active, _ = compute_active_time_ms(review_acc.events_for_time, [], config=config)
    review_totals = review_acc.to_model(
        active_time_ms=rev_active,
        active_time_source="proxy_latency" if rev_active else "none",
    )
    tickets_with_reviews = sum(1 for t in by_ticket if t.review_rounds > 0)
    review_summary = ReviewRoundsSummary(
        ticketsWithReviews=tickets_with_reviews,
        totalReviewRounds=sum(t.review_rounds for t in by_ticket),
        heldRounds=sum(t.held_rounds for t in by_ticket),
        passedRounds=sum(t.passed_rounds for t in by_ticket),
        reviewRequests=review_totals.requests,
        reviewTokens=review_totals.total_tokens,
        reviewCostUsd=review_totals.cost_usd,
        reviewActiveTimeMs=rev_active,
    )

    budgets, alerts = _evaluate_budgets(attributed_all, config, tz=tz, now_ms=now)

    return AnalyticsSummaryResult(
        window=window,
        timezone=timezone,
        totals=totals,
        series=series,
        byModel=by_model,
        byAgent=by_agent,
        byProject=by_project,
        byRole=by_role,
        byTicket=by_ticket,
        byEpisode=by_episode,
        reviewRounds=review_summary,
        budgets=budgets,
        alerts=alerts,
        sources=AnalyticsSourcesInfo(
            nexusLogsDbAvailable=logs_avail,
            pactIndexAvailable=pact_avail,
            boardDbAvailable=board.available,
            truncated=truncated,
            scannedEvents=len(in_window),
            windowStartMs=start_ms,
            windowEndMs=end_ms,
        ),
    )


def compute_agent_usage(
    *,
    agent_id: str | None = None,
    agent_name: str | None = None,
    window: AnalyticsWindow = "7d",
    timezone: str = "UTC",
    now_ms: int | None = None,
    logs_db_path: Path | None = None,
    pact_db_path: Path | None = None,
    board_db_path: Path | None = None,
    config_path: Path | None = None,
) -> AnalyticsAgentUsageResult:
    lookup = (agent_id or agent_name or "").strip()
    if not lookup:
        raise ValueError("Provide agentId or agentName.")

    tz = _resolve_timezone(timezone)
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    start_ms, end_ms = _window_bounds(window, tz, now)
    day_start, _ = _window_bounds("24h", tz, now)
    config = load_analytics_config(config_path)

    fetch_start = min(start_ms, day_start, now - 7 * 86_400_000 if config.budgets else start_ms)
    raw_events, logs_avail, truncated = read_proxy_usage_events(
        since_ms=fetch_start,
        until_ms=end_ms,
        logs_db_path=logs_db_path,
    )
    episodes, turns, pact_avail = read_pact_activity(
        since_ms=fetch_start,
        until_ms=end_ms,
        pact_db_path=pact_db_path,
    )
    board = read_board_context(now_ms=now, board_db_path=board_db_path)

    canonical_id, display_name, role, project_ids = _canonical_agent(lookup, board)
    attributed_all = _attribute_events(raw_events, episodes, turns, board, config)

    agent_events_all = [
        ev
        for ev in attributed_all
        if _match_agent_key(ev.agent_id, canonical_id, display_name, board)
        or _match_agent_key(ev.agent_name, canonical_id, display_name, board)
    ]
    in_window = [ev for ev in agent_events_all if start_ms <= ev.raw.ts_ms <= end_ms]
    in_day = [ev for ev in agent_events_all if day_start <= ev.raw.ts_ms <= end_ms]

    win_acc = _TotalsAccum()
    win_sessions: set[str] = set()
    for ev in in_window:
        win_acc.add(ev)
        if ev.raw.session_id:
            win_sessions.add(ev.raw.session_id)
        if ev.project_id and ev.project_id not in project_ids:
            project_ids.append(ev.project_id)

    day_acc = _TotalsAccum()
    day_sessions: set[str] = set()
    for ev in in_day:
        day_acc.add(ev)
        if ev.raw.session_id:
            day_sessions.add(ev.raw.session_id)

    window_turns = [t for t in turns if start_ms <= t.timestamp_ms <= end_ms]
    day_turns = [t for t in turns if day_start <= t.timestamp_ms <= end_ms]

    win_active, win_src = compute_active_time_ms(
        win_acc.events_for_time,
        window_turns,
        config=config,
        session_filter=win_sessions,
    )
    day_active, day_src = compute_active_time_ms(
        day_acc.events_for_time,
        day_turns,
        config=config,
        session_filter=day_sessions,
    )

    budgets, alerts = _evaluate_budgets(
        attributed_all,
        config,
        tz=tz,
        now_ms=now,
        agent_filter=canonical_id,
    )

    return AnalyticsAgentUsageResult(
        agentId=canonical_id,
        agentName=display_name,
        role=role,
        projectIds=sorted(set(project_ids)),
        window=window,
        totals=win_acc.to_model(active_time_ms=win_active, active_time_source=win_src),
        dayTotals=day_acc.to_model(active_time_ms=day_active, active_time_source=day_src),
        series=_build_trend_series(
            in_window,
            window=window,
            tz=tz,
            start_ms=start_ms,
            end_ms=end_ms,
            config=config,
        ),
        byModel=_build_model_rows(in_window, config),
        byTicket=_build_ticket_rows(in_window, window_turns, board, config),
        budgets=budgets,
        alerts=alerts,
        sources=AnalyticsSourcesInfo(
            nexusLogsDbAvailable=logs_avail,
            pactIndexAvailable=pact_avail,
            boardDbAvailable=board.available,
            truncated=truncated,
            scannedEvents=len(in_window),
            windowStartMs=start_ms,
            windowEndMs=end_ms,
        ),
    )


def compute_ticket_usage(
    *,
    ticket_ref: str | None = None,
    ticket_id: str | None = None,
    timezone: str = "UTC",
    now_ms: int | None = None,
    logs_db_path: Path | None = None,
    pact_db_path: Path | None = None,
    board_db_path: Path | None = None,
    config_path: Path | None = None,
) -> AnalyticsTicketUsageResult:
    _resolve_timezone(timezone)
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    config = load_analytics_config(config_path)
    board = read_board_context(now_ms=now, board_db_path=board_db_path)

    meta = None
    if ticket_id and ticket_id.strip() in board.tickets_by_id:
        meta = board.tickets_by_id[ticket_id.strip()]
    elif ticket_ref and ticket_ref.strip().upper() in board.tickets_by_ref:
        meta = board.tickets_by_ref[ticket_ref.strip().upper()]

    resolved_ref = (meta.ticket_ref if meta else (ticket_ref or "")).strip().upper()
    if not resolved_ref:
        raise ValueError("Provide ticketRef or a known ticketId.")

    # Full lifecycle span: from ticket creation/first start (or 30d default) through completion/now
    since_ms = (
        (meta.first_started_at_ms if meta else None)
        or (meta.created_at_ms if meta else None)
        or max(0, now - 30 * 86_400_000)
    )
    if meta and meta.created_at_ms:
        since_ms = min(since_ms, meta.created_at_ms)
    until_ms = now

    raw_events, logs_avail, truncated = read_proxy_usage_events(
        since_ms=max(0, since_ms - 3_600_000),
        until_ms=until_ms,
        logs_db_path=logs_db_path,
    )
    episodes, turns, pact_avail = read_pact_activity(
        since_ms=max(0, since_ms - 3_600_000),
        until_ms=until_ms,
        pact_db_path=pact_db_path,
    )
    attributed = _attribute_events(raw_events, episodes, turns, board, config)
    t_events = [ev for ev in attributed if ev.ticket_ref == resolved_ref]

    ticket_rows = _build_ticket_rows(t_events, turns, board, config)
    row = ticket_rows[0] if ticket_rows else None

    timeline: list[ReviewRoundEvent] = []
    round_num = 0
    if meta is not None:
        for rv in meta.review_events:
            if rv.verdict in ("held", "passed"):
                round_num += 1
            timeline.append(
                ReviewRoundEvent(
                    roundNumber=max(1, round_num),
                    verdict=rv.verdict,  # type: ignore[arg-type]
                    author=rv.author,
                    atMs=rv.at_ms,
                )
            )

    ep_map = {ep.episode_id: ep for ep in episodes}
    ep_accums: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
    ep_first: dict[str, AttributedUsageEvent] = {}
    for ev in t_events:
        if ev.episode_id:
            ep_accums[ev.episode_id].add(ev)
            ep_first.setdefault(ev.episode_id, ev)
    ep_rows: list[EpisodeBreakdownRow] = []
    for eid, acc in ep_accums.items():
        ep = ep_map.get(eid)
        first = ep_first[eid]
        ep_turns = (
            [t for t in turns if ep.started_at_ms <= t.timestamp_ms <= ep.ended_at_ms]
            if ep is not None
            else []
        )
        e_active, e_src = compute_active_time_ms(
            acc.events_for_time,
            ep_turns,
            config=config,
            session_filter=ep.session_ids if ep is not None else set(),
            ticket_filter=resolved_ref,
        )
        ep_rows.append(
            EpisodeBreakdownRow(
                episodeId=eid,
                agentId=first.agent_id,
                agentName=first.agent_name,
                ticketRef=resolved_ref,
                projectId=first.project_id,
                turnCount=ep.turn_count if ep else acc.requests,
                startedAtMs=ep.started_at_ms if ep else None,
                endedAtMs=ep.ended_at_ms if ep else None,
                totals=acc.to_model(active_time_ms=e_active, active_time_source=e_src),
            )
        )

    held = sum(1 for rv in timeline if rv.verdict == "held")
    passed = sum(1 for rv in timeline if rv.verdict == "passed")
    review_rounds = held + passed if (held + passed) > 0 else sum(1 for rv in timeline if rv.verdict == "in_review")

    return AnalyticsTicketUsageResult(
        ticketRef=resolved_ref,
        ticketId=meta.ticket_id if meta else ticket_id,
        title=meta.title if meta else "",
        projectId=meta.project_id if meta else (row.project_id if row else None),
        projectName=meta.project_name if meta else (row.project_name if row else None),
        status=meta.status if meta else None,
        firstStartedAtMs=(meta.first_started_at_ms if meta else None) or (row.first_started_at_ms if row else None),
        completedAtMs=meta.completed_at_ms if meta else None,
        reviewRounds=review_rounds,
        heldRounds=held,
        passedRounds=passed,
        reviewTimeline=timeline,
        totals=row.totals if row else UsageTotals(),
        agents=row.agents if row else [],
        byModel=_build_model_rows(t_events, config),
        episodes=ep_rows,
        sources=AnalyticsSourcesInfo(
            nexusLogsDbAvailable=logs_avail,
            pactIndexAvailable=pact_avail,
            boardDbAvailable=board.available,
            truncated=truncated,
            scannedEvents=len(t_events),
            windowStartMs=since_ms,
            windowEndMs=until_ms,
        ),
    )


def compute_request_log(
    *,
    window: AnalyticsWindow = "7d",
    timezone: str = "UTC",
    project_id: str | None = None,
    agent_id: str | None = None,
    role: str | None = None,
    model: str | None = None,
    ticket_ref: str | None = None,
    status_class: RequestStatusClass = "all",
    limit: int = 100,
    offset: int = 0,
    now_ms: int | None = None,
    logs_db_path: Path | None = None,
    pact_db_path: Path | None = None,
    board_db_path: Path | None = None,
    config_path: Path | None = None,
) -> AnalyticsRequestLogResult:
    tz = _resolve_timezone(timezone)
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    start_ms, end_ms = _window_bounds(window, tz, now)
    config = load_analytics_config(config_path)

    raw_events, logs_avail, truncated = read_proxy_usage_events(
        since_ms=start_ms,
        until_ms=end_ms,
        logs_db_path=logs_db_path,
    )
    episodes, turns, pact_avail = read_pact_activity(
        since_ms=start_ms,
        until_ms=end_ms,
        pact_db_path=pact_db_path,
    )
    board = read_board_context(now_ms=now, board_db_path=board_db_path)

    attributed = _attribute_events(raw_events, episodes, turns, board, config)
    filtered = [
        ev
        for ev in attributed
        if _matches_filters(
            ev,
            project_id=project_id,
            agent_id=agent_id,
            role=role,
            model=model,
            ticket_ref=ticket_ref,
        )
        and (
            status_class == "all"
            or (status_class == "error" and ev.is_error)
            or (status_class == "ok" and not ev.is_error)
        )
    ]
    # Newest first for request log inspection
    filtered.reverse()
    total = len(filtered)
    page = filtered[offset : offset + limit]

    rows = [
        RequestLogRow(
            id=ev.raw.id,
            tsMs=ev.raw.ts_ms,
            agentId=ev.agent_id,
            agentName=ev.agent_name,
            sessionId=ev.raw.session_id,
            provider=ev.raw.provider,
            harness=ev.raw.harness,
            accountRef=ev.raw.account_ref,
            model=ev.raw.model,
            status=ev.raw.status,
            latencyMs=ev.raw.latency_ms,
            inputTokens=ev.raw.input_tokens,
            outputTokens=ev.raw.output_tokens,
            cacheReadTokens=ev.raw.cache_read_tokens,
            cacheCreationTokens=ev.raw.cache_creation_tokens,
            totalTokens=ev.total_tokens,
            costUsd=ev.cost_usd,
            ticketRef=ev.ticket_ref,
            projectId=ev.project_id,
            role=ev.role,
            episodeId=ev.episode_id,
            inReviewRound=ev.in_review_round,
            attributionSource=ev.attribution_source,
        )
        for ev in page
    ]
    return AnalyticsRequestLogResult(
        rows=rows,
        totalCount=total,
        hasMore=(offset + len(rows)) < total,
        sources=AnalyticsSourcesInfo(
            nexusLogsDbAvailable=logs_avail,
            pactIndexAvailable=pact_avail,
            boardDbAvailable=board.available,
            truncated=truncated,
            scannedEvents=total,
            windowStartMs=start_ms,
            windowEndMs=end_ms,
        ),
    )
