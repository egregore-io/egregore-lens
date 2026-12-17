"""Pure, deterministic aggregation engine for Lens unified proxy & ticket analytics (T-1631).

Combines:
- Body-free proxy usage counts (`logs.db` `proxy.usage.observed`)
- PACT episode spans & active turn timestamps (never wall-clock idle)
- Action Board ticket intervals, review rounds, projects, and roles
- LiteLLM-inspired model pricing, soft budgets, and alerts
"""

from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import OrderedDict, defaultdict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone as dt_timezone
import math
from pathlib import Path
import threading
import time
from typing import Any, Literal, Sequence
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from lens.domains.analytics.cache import default_analytics_cache_db_path
from lens.domains.analytics.harness_sources import (
    merge_proxy_and_harness_events,
    read_codex_harness_usage_events,
)
from lens.domains.analytics.pricing import (
    compute_request_cost_usd,
    load_analytics_config,
    resolve_model_price,
)
from lens.domains.analytics.rollups import (
    DailyRollupRow,
    default_rollup_db_path,
    read_daily_rollups,
    sync_daily_harness_rollups,
    sync_daily_rollups_with_status,
    utc_day_start_ms,
    utc_day_str,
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
    "90d": 90,
}


@dataclass(slots=True)
class RollupEntry:
    """Hydrated historical daily rollup slice with dynamic pricing and board names."""

    row: DailyRollupRow
    agent_id: str
    agent_name: str
    role: str | None
    project_id: str | None
    project_name: str | None
    ticket_ref: str | None
    cost_usd: float | None
    price_source: str  # "builtin" | "custom" | "unpriced"

    @property
    def total_tokens(self) -> int:
        return (
            self.row.input_tokens
            + self.row.output_tokens
            + self.row.cache_read_tokens
            + self.row.cache_creation_tokens
        )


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
    rollup_active_ms: int = 0
    events_for_time: list[tuple[str, int, int]] = field(default_factory=list)  # (agent_id, ts_ms, latency_ms)

    def add(self, ev: AttributedUsageEvent) -> None:
        raw = ev.raw
        lat = raw.latency_ms
        self.add_fast(
            raw.status is not None and raw.status >= 400,
            raw.input_tokens,
            raw.output_tokens,
            raw.cache_read_tokens,
            raw.cache_creation_tokens,
            ev.cost_usd,
            lat if (lat is not None and lat >= 0) else -1,
            (ev.agent_id, raw.ts_ms, lat if (lat is not None and lat > 0) else 0),
        )

    def add_fast(
        self,
        is_err: bool,
        in_tok: int,
        out_tok: int,
        cr_tok: int,
        cc_tok: int,
        cost: float | None,
        lat: int,
        time_entry: tuple[str, int, int],
    ) -> None:
        self.requests += 1
        if is_err:
            self.error_requests += 1
        self.input_tokens += in_tok
        self.output_tokens += out_tok
        self.cache_read_tokens += cr_tok
        self.cache_creation_tokens += cc_tok
        if cost is not None:
            self.cost_sum += cost
            self.priced_requests += 1
        else:
            self.unpriced_requests += 1
        if lat >= 0:
            self.latency_sum += lat
            self.latency_count += 1
        self.events_for_time.append(time_entry)

    def add_rollup(self, entry: RollupEntry) -> None:
        r = entry.row
        self.requests += r.requests
        self.error_requests += r.error_requests
        self.input_tokens += r.input_tokens
        self.output_tokens += r.output_tokens
        self.cache_read_tokens += r.cache_read_tokens
        self.cache_creation_tokens += r.cache_creation_tokens
        if entry.cost_usd is not None:
            self.cost_sum += entry.cost_usd
            self.priced_requests += r.requests
        else:
            self.unpriced_requests += r.requests
        self.latency_sum += r.latency_sum_ms
        self.latency_count += r.latency_count
        self.rollup_active_ms += r.active_time_ms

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


def _canonical_agent(
    raw_agent: str,
    board: BoardContext,
    *,
    name_hint: str | None = None,
) -> tuple[str, str, str | None, list[str]]:
    key = raw_agent.strip().lower()
    canonical_id = board.alias_to_agent_id.get(key, raw_agent.strip() or "unknown")
    entry = board.agents.get(canonical_id)
    if entry is not None:
        return entry.agent_id, entry.display_name, entry.role, list(entry.project_ids)
    return canonical_id, name_hint or canonical_id, None, []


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


@dataclass(slots=True)
class _AttrCacheEntry:
    board_fp: tuple[Any, ...]
    config_sig: Any
    episodes_ref: list[PactEpisodeSpan]
    turns_ref: list[PactTurnStamp]
    ep_sigs: dict[str, tuple[int, int, tuple[str, ...], str | None, frozenset[str]]]
    turn_len: int
    turn_last_ts: int
    turn_first_ts: int
    episodes_by_session: dict[str, tuple[list[PactEpisodeSpan], list[int], list[int]]]
    episodes_by_identity: dict[str, tuple[list[PactEpisodeSpan], list[int], list[int]]]
    turns_by_session: dict[str, tuple[list[PactTurnStamp], list[int]]]
    max_interval_end_ms: int
    attributed_by_id: dict[str, AttributedUsageEvent]
    max_attr_ts: int


_ATTR_CACHE_LOCK = threading.Lock()
_ATTR_CACHE: OrderedDict[tuple[Any, ...], _AttrCacheEntry] = OrderedDict()
MAX_ATTR_CACHE_ENTRIES = 4


def _attr_config_sig(config: AnalyticsConfig) -> tuple[Any, ...]:
    overrides = tuple(
        sorted(
            (
                k,
                v.input_per_million_usd,
                v.output_per_million_usd,
                v.cache_read_per_million_usd,
                v.cache_creation_per_million_usd,
                v.source,
            )
            for k, v in config.model_price_overrides.items()
        )
    )
    return (config.active_turn_idle_gap_ms, overrides)


def _build_ep_sigs(
    episodes: list[PactEpisodeSpan],
) -> dict[str, tuple[int, int, tuple[str, ...], str | None, frozenset[str]]]:
    return {
        ep.episode_id: (
            ep.started_at_ms,
            ep.ended_at_ms,
            tuple(ep.ticket_refs),
            ep.project,
            frozenset(ep.session_ids),
        )
        for ep in episodes
    }


def _compute_pact_dirty_cutoff(
    hit: _AttrCacheEntry,
    episodes: list[PactEpisodeSpan],
    turns: list[PactTurnStamp],
    idle_gap: int,
) -> tuple[int | None, bool]:
    """Return `(dirty_from_ts_ms, pact_changed)` for incremental attribution reuse.

    Any raw event with `ts_ms < dirty_from_ts_ms` is guaranteed mathematically identical
    to its cached attribution in `hit.attributed_by_id`. `dirty_from_ts_ms == -1` forces
    full re-attribution.
    """
    if episodes is hit.episodes_ref and turns is hit.turns_ref:
        return None, False

    min_dirty_ts: int | None = None

    # Compare episodes by exact signature map (fast: ~0.5 ms for 4k episodes).
    if episodes is not hit.episodes_ref:
        new_ep_sigs = _build_ep_sigs(episodes)
        old_ep_sigs = hit.ep_sigs
        if new_ep_sigs != old_ep_sigs:
            for eid, sig in new_ep_sigs.items():
                old = old_ep_sigs.get(eid)
                if old != sig:
                    cand = sig[0] - 60_000
                    if old is not None and old[0] - 60_000 < cand:
                        cand = old[0] - 60_000
                    if min_dirty_ts is None or cand < min_dirty_ts:
                        min_dirty_ts = cand
            for eid, old in old_ep_sigs.items():
                if eid not in new_ep_sigs:
                    cand = old[0] - 60_000
                    if min_dirty_ts is None or cand < min_dirty_ts:
                        min_dirty_ts = cand

    # Compare turns: find the earliest index where multi-DB merged turns diverge
    # (catches mid-list insertions when another agent's PACT DB flushes behind the newest turn).
    if turns is not hit.turns_ref:
        old_turns = hit.turns_ref
        n_old = len(old_turns)
        n_new = len(turns)
        min_len = n_old if n_old < n_new else n_new
        first_diff = min_len
        for idx in range(min_len):
            t_new = turns[idx]
            t_old = old_turns[idx]
            if t_new is not t_old and t_new != t_old:
                first_diff = idx
                break
        if first_diff < min_len:
            if first_diff == 0 and turns[0].timestamp_ms > old_turns[0].timestamp_ms:
                return -1, True
            t_lo = turns[first_diff].timestamp_ms
            o_lo = old_turns[first_diff].timestamp_ms
            cand = (t_lo if t_lo < o_lo else o_lo) - idle_gap
            if min_dirty_ts is None or cand < min_dirty_ts:
                min_dirty_ts = cand
        elif n_new > n_old:
            cand = turns[n_old].timestamp_ms - idle_gap
            if min_dirty_ts is None or cand < min_dirty_ts:
                min_dirty_ts = cand
        elif n_old > n_new:
            cand = old_turns[n_new].timestamp_ms - idle_gap
            if min_dirty_ts is None or cand < min_dirty_ts:
                min_dirty_ts = cand

    return min_dirty_ts, True


def _attribute_events_with_indexes(
    raw_events: Sequence[RawUsageEvent],
    *,
    episodes_by_session: dict[str, tuple[list[PactEpisodeSpan], list[int], list[int]]],
    episodes_by_identity: dict[str, tuple[list[PactEpisodeSpan], list[int], list[int]]],
    turns_by_session: dict[str, tuple[list[PactTurnStamp], list[int]]],
    intervals_by_agent: dict[str, tuple[list[TicketInterval], list[int], list[int]]],
    board: BoardContext,
    config: AnalyticsConfig,
) -> list[AttributedUsageEvent]:
    out: list[AttributedUsageEvent] = []
    idle_gap = config.active_turn_idle_gap_ms
    agent_cache: dict[tuple[str, str | None], tuple[str, str, str | None, list[str]]] = {}
    price_cache: dict[str | None, tuple[tuple[float, float, float, float] | None, Literal["builtin", "custom", "unpriced"]]] = {}
    project_cache: dict[str, tuple[str | None, str | None]] = {}
    for raw in raw_events:
        ts_ms = raw.ts_ms
        agent_key_pair = (raw.agent_id, raw.agent_name_hint)
        cached_agent = agent_cache.get(agent_key_pair)
        if cached_agent is None:
            cached_agent = _canonical_agent(
                raw.agent_id,
                board,
                name_hint=raw.agent_name_hint,
            )
            agent_cache[agent_key_pair] = cached_agent
        agent_id, agent_name, role, agent_projects = cached_agent

        cached_price = price_cache.get(raw.model)
        if cached_price is None:
            rate, p_src = resolve_model_price(raw.model, config)
            cached_price = (
                (
                    rate.input_per_million_usd,
                    rate.output_per_million_usd,
                    rate.cache_read_per_million_usd,
                    rate.cache_creation_per_million_usd,
                )
                if rate is not None
                else None,
                p_src,
            )
            price_cache[raw.model] = cached_price
        rates, price_source = cached_price
        if rates is None:
            cost_usd = None
        else:
            raw_cost = (
                (raw.input_tokens if raw.input_tokens > 0 else 0) * rates[0]
                + (raw.output_tokens if raw.output_tokens > 0 else 0) * rates[1]
                + (raw.cache_read_tokens if raw.cache_read_tokens > 0 else 0) * rates[2]
                + (raw.cache_creation_tokens if raw.cache_creation_tokens > 0 else 0) * rates[3]
            ) / 1_000_000.0
            if math.isfinite(raw_cost):
                cost_usd = round(raw_cost, 8)
            else:
                cost_usd = None
                price_source = "unpriced"

        ticket_ref: str | None = None
        ticket_id: str | None = None
        project_id: str | None = None
        project_name: str | None = None
        episode_id: str | None = None
        in_review_round = False
        attribution: AttributionSource = "unattributed"

        # 1. Precedence #1: PACT episode overlapping timestamp (strictly metadata/anchors)
        matched_ep: PactEpisodeSpan | None = None
        cand_idx: tuple[list[PactEpisodeSpan], list[int], list[int]] | None = None
        if raw.session_id and raw.session_id in episodes_by_session:
            cand_idx = episodes_by_session[raw.session_id]
        else:
            aid_l = agent_id.lower()
            if aid_l in episodes_by_identity:
                cand_idx = episodes_by_identity[aid_l]
            else:
                aname_l = agent_name.lower()
                if aname_l in episodes_by_identity:
                    cand_idx = episodes_by_identity[aname_l]

        if cand_idx is not None:
            ep_list, ep_starts, ep_max_ends = cand_idx
            min_end = ts_ms - 60_000
            hi = bisect_right(ep_starts, ts_ms + 60_000) - 1
            while hi >= 0 and ep_max_ends[hi] >= min_end:
                ep = ep_list[hi]
                if ep.ended_at_ms >= min_end:
                    # Earliest-started episode wins (identical to ascending linear scan).
                    matched_ep = ep
                hi -= 1

        if matched_ep is not None:
            episode_id = matched_ep.episode_id
            if matched_ep.ticket_refs:
                ticket_ref = matched_ep.ticket_refs[0]
                attribution = "pact_episode"
            if matched_ep.project:
                proj_pair = project_cache.get(matched_ep.project)
                if proj_pair is None:
                    proj_pair = _resolve_project_name_or_id(matched_ep.project, board)
                    project_cache[matched_ep.project] = proj_pair
                project_id, project_name = proj_pair

        # Fallback to turn-level PACT ticket anchor within active idle gap when episode had none
        if ticket_ref is None and raw.session_id and raw.session_id in turns_by_session:
            t_list, t_stamps = turns_by_session[raw.session_id]
            pos = bisect_left(t_stamps, ts_ms)
            nearest_ref: str | None = None
            nearest_dist = idle_gap + 1
            for cand_pos in (pos - 1, pos):
                if 0 <= cand_pos < len(t_list):
                    turn = t_list[cand_pos]
                    dist = abs(ts_ms - turn.timestamp_ms)
                    if dist < nearest_dist and turn.ticket_refs:
                        nearest_dist = dist
                        nearest_ref = turn.ticket_refs[0]
            if nearest_ref is not None:
                ticket_ref = nearest_ref
                attribution = "pact_episode"

        # 2. Precedence #2: Action Board active ticket interval (in_progress / in_review)
        matched_interval: TicketInterval | None = None
        agent_ivs = intervals_by_agent.get(agent_id)
        if agent_ivs is not None:
            iv_list, iv_starts, iv_max_ends = agent_ivs
            hi = bisect_right(iv_starts, ts_ms) - 1
            while hi >= 0 and iv_max_ends[hi] >= ts_ms:
                iv = iv_list[hi]
                if iv.end_ms >= ts_ms:
                    if ticket_ref is None or iv.ticket_ref == ticket_ref:
                        matched_interval = iv
                        if iv.in_review:
                            in_review_round = True
                        break
                hi -= 1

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
                if not in_review_round and agent_ivs is not None:
                    iv_list, iv_starts, iv_max_ends = agent_ivs
                    hi = bisect_right(iv_starts, ts_ms) - 1
                    while hi >= 0 and iv_max_ends[hi] >= ts_ms:
                        iv = iv_list[hi]
                        if iv.ticket_ref == ticket_ref and iv.in_review and iv.end_ms >= ts_ms:
                            in_review_round = True
                            break
                        hi -= 1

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


def _build_board_intervals_index(
    board: BoardContext,
) -> dict[str, tuple[list[TicketInterval], list[int], list[int]]]:
    # Pre-index board intervals by canonical agent ID ascending by (start_ms, end_ms)
    # with prefix-max end_ms so walking backwards from bisect_right visits newest-started first.
    intervals_by_agent_raw: dict[str, list[TicketInterval]] = defaultdict(list)
    for interval in board.intervals:
        canonical = board.alias_to_agent_id.get(interval.agent_key.strip().lower(), interval.agent_key.strip())
        intervals_by_agent_raw[canonical].append(interval)
    intervals_by_agent: dict[str, tuple[list[TicketInterval], list[int], list[int]]] = {}
    for aid, iv_list in intervals_by_agent_raw.items():
        iv_list.sort(key=lambda iv: (iv.start_ms, iv.end_ms))
        starts = []
        prefix_max_end = []
        running_max = -1
        for iv in iv_list:
            starts.append(iv.start_ms)
            if iv.end_ms > running_max:
                running_max = iv.end_ms
            prefix_max_end.append(running_max)
        intervals_by_agent[aid] = (iv_list, starts, prefix_max_end)
    return intervals_by_agent


def _build_pact_attribution_indexes(
    episodes: list[PactEpisodeSpan],
    turns: list[PactTurnStamp],
) -> tuple[
    dict[str, tuple[list[PactEpisodeSpan], list[int], list[int]]],
    dict[str, tuple[list[PactEpisodeSpan], list[int], list[int]]],
    dict[str, tuple[list[PactTurnStamp], list[int]]],
]:
    # Pre-index episodes by session_id and identity_id with prefix-max end timestamps
    # for O(log M) interval lookup instead of O(N*M) linear scans (T-1780).
    episodes_by_session_raw: dict[str, list[PactEpisodeSpan]] = defaultdict(list)
    episodes_by_identity_raw: dict[str, list[PactEpisodeSpan]] = defaultdict(list)
    for ep in episodes:
        for sid in ep.session_ids:
            episodes_by_session_raw[sid].append(ep)
        if ep.identity_id:
            episodes_by_identity_raw[ep.identity_id.lower()].append(ep)

    def _build_episode_index(
        raw_map: dict[str, list[PactEpisodeSpan]],
    ) -> dict[str, tuple[list[PactEpisodeSpan], list[int], list[int]]]:
        indexed: dict[str, tuple[list[PactEpisodeSpan], list[int], list[int]]] = {}
        for k, ep_list in raw_map.items():
            ep_list.sort(key=lambda e: e.started_at_ms)
            starts: list[int] = []
            prefix_max_end: list[int] = []
            running_max = -1
            for ep in ep_list:
                starts.append(ep.started_at_ms)
                if ep.ended_at_ms > running_max:
                    running_max = ep.ended_at_ms
                prefix_max_end.append(running_max)
            indexed[k] = (ep_list, starts, prefix_max_end)
        return indexed

    episodes_by_session = _build_episode_index(episodes_by_session_raw)
    episodes_by_identity = _build_episode_index(episodes_by_identity_raw)

    # Pre-index PACT turns by session_id sorted by timestamp for O(log M) nearest-turn lookup
    turns_by_session_raw: dict[str, list[PactTurnStamp]] = defaultdict(list)
    for t in turns:
        if t.session_id and t.ticket_refs:
            turns_by_session_raw[t.session_id].append(t)
    turns_by_session: dict[str, tuple[list[PactTurnStamp], list[int]]] = {}
    for sid, t_list in turns_by_session_raw.items():
        t_list.sort(key=lambda item: item.timestamp_ms)
        turns_by_session[sid] = (t_list, [item.timestamp_ms for item in t_list])

    return episodes_by_session, episodes_by_identity, turns_by_session


def _attribute_events(
    raw_events: list[RawUsageEvent],
    episodes: list[PactEpisodeSpan],
    turns: list[PactTurnStamp],
    board: BoardContext,
    config: AnalyticsConfig,
) -> list[AttributedUsageEvent]:
    if not raw_events:
        return []

    cache_key: tuple[Any, ...] | None = None
    cfg_sig = None
    hit: _AttrCacheEntry | None = None
    if board.cache_fp is not None:
        cfg_sig = _attr_config_sig(config)
        cache_key = (board.cache_fp, cfg_sig)
        with _ATTR_CACHE_LOCK:
            hit = _ATTR_CACHE.get(cache_key)
            if hit is not None:
                _ATTR_CACHE.move_to_end(cache_key)

    cur_max_iv_end = max((iv.end_ms for iv in board.intervals), default=0)

    if hit is not None:
        if cur_max_iv_end < hit.max_interval_end_ms:
            dirty_cutoff: int | None = -1
            pact_changed = True
        else:
            dirty_cutoff, pact_changed = _compute_pact_dirty_cutoff(
                hit, episodes, turns, config.active_turn_idle_gap_ms
            )
            # If open board intervals extended forward (T1 -> T2), any previously cached
            # event with ts_ms > T1 must be re-attributed against the extended open interval.
            if dirty_cutoff != -1 and cur_max_iv_end > hit.max_interval_end_ms:
                iv_dirty = hit.max_interval_end_ms + 1
                if dirty_cutoff is None or iv_dirty < dirty_cutoff:
                    dirty_cutoff = iv_dirty
        if dirty_cutoff != -1:
            by_id = hit.attributed_by_id
            reused: list[AttributedUsageEvent | None] = [None] * len(raw_events)
            dirty_indices: list[int] = []
            dirty_raws: list[RawUsageEvent] = []
            for idx, raw in enumerate(raw_events):
                prev = by_id.get(raw.id)
                if (
                    prev is not None
                    and prev.raw.ts_ms == raw.ts_ms
                    and prev.raw.model == raw.model
                    and prev.raw.input_tokens == raw.input_tokens
                    and prev.raw.output_tokens == raw.output_tokens
                    and (dirty_cutoff is None or raw.ts_ms < dirty_cutoff)
                ):
                    reused[idx] = prev
                else:
                    dirty_indices.append(idx)
                    dirty_raws.append(raw)

            if not dirty_raws:
                return reused  # type: ignore[return-value]

            if pact_changed:
                ep_s, ep_i, t_s = _build_pact_attribution_indexes(episodes, turns)
            else:
                ep_s, ep_i, t_s = (
                    hit.episodes_by_session,
                    hit.episodes_by_identity,
                    hit.turns_by_session,
                )
            # Always build fresh board interval index from current `board` (~0.2 ms)
            # so open intervals materialized to current `now_ms` cover new tail events.
            iv_a = _build_board_intervals_index(board)
            fresh = _attribute_events_with_indexes(
                dirty_raws,
                episodes_by_session=ep_s,
                episodes_by_identity=ep_i,
                turns_by_session=t_s,
                intervals_by_agent=iv_a,
                board=board,
                config=config,
            )
            new_by_id = dict(by_id)
            for idx, att in zip(dirty_indices, fresh):
                reused[idx] = att
                new_by_id[att.raw.id] = att
            # Bound cache dict to the current active events so memory never grows unboundedly.
            if len(new_by_id) > len(raw_events) * 2 + 1024:
                new_by_id = {att.raw.id: att for att in reused if att is not None}
            if cache_key is not None and board.cache_fp is not None:
                with _ATTR_CACHE_LOCK:
                    _ATTR_CACHE[cache_key] = _AttrCacheEntry(
                        board_fp=board.cache_fp,
                        config_sig=cfg_sig,
                        episodes_ref=episodes,
                        turns_ref=turns,
                        ep_sigs=_build_ep_sigs(episodes) if pact_changed else hit.ep_sigs,
                        turn_len=len(turns),
                        turn_last_ts=turns[-1].timestamp_ms if turns else 0,
                        turn_first_ts=turns[0].timestamp_ms if turns else 0,
                        episodes_by_session=ep_s,
                        episodes_by_identity=ep_i,
                        turns_by_session=t_s,
                        max_interval_end_ms=cur_max_iv_end,
                        attributed_by_id=new_by_id,
                        max_attr_ts=raw_events[-1].ts_ms,
                    )
                    _ATTR_CACHE.move_to_end(cache_key)
                    while len(_ATTR_CACHE) > MAX_ATTR_CACHE_ENTRIES:
                        _ATTR_CACHE.popitem(last=False)
            return reused  # type: ignore[return-value]

    episodes_by_session, episodes_by_identity, turns_by_session = (
        _build_pact_attribution_indexes(episodes, turns)
    )
    intervals_by_agent = _build_board_intervals_index(board)
    out = _attribute_events_with_indexes(
        raw_events,
        episodes_by_session=episodes_by_session,
        episodes_by_identity=episodes_by_identity,
        turns_by_session=turns_by_session,
        intervals_by_agent=intervals_by_agent,
        board=board,
        config=config,
    )
    if cache_key is not None and board.cache_fp is not None:
        with _ATTR_CACHE_LOCK:
            _ATTR_CACHE[cache_key] = _AttrCacheEntry(
                board_fp=board.cache_fp,
                config_sig=cfg_sig,
                episodes_ref=episodes,
                turns_ref=turns,
                ep_sigs=_build_ep_sigs(episodes),
                turn_len=len(turns),
                turn_last_ts=turns[-1].timestamp_ms if turns else 0,
                turn_first_ts=turns[0].timestamp_ms if turns else 0,
                episodes_by_session=episodes_by_session,
                episodes_by_identity=episodes_by_identity,
                turns_by_session=turns_by_session,
                max_interval_end_ms=cur_max_iv_end,
                attributed_by_id={att.raw.id: att for att in out},
                max_attr_ts=raw_events[-1].ts_ms,
            )
            _ATTR_CACHE.move_to_end(cache_key)
            while len(_ATTR_CACHE) > MAX_ATTR_CACHE_ENTRIES:
                _ATTR_CACHE.popitem(last=False)
    return out


class _TurnIndex:
    """Indexed O(1)/O(log N) lookup helper over a sorted `PactTurnStamp` sequence."""

    __slots__ = ("turns", "ts", "by_session", "by_session_ts", "by_ticket")

    def __init__(self, turns: list[PactTurnStamp]) -> None:
        self.turns = turns
        self.ts = [t.timestamp_ms for t in turns]
        by_session: dict[str, list[PactTurnStamp]] = defaultdict(list)
        by_session_ts: dict[str, list[int]] = defaultdict(list)
        by_ticket: dict[str, list[PactTurnStamp]] = defaultdict(list)
        for t in turns:
            if t.session_id:
                by_session[t.session_id].append(t)
                by_session_ts[t.session_id].append(t.timestamp_ms)
            for ref in t.ticket_refs:
                by_ticket[ref].append(t)
        self.by_session = by_session
        self.by_session_ts = by_session_ts
        self.by_ticket = by_ticket

    def for_sessions(self, sessions: set[str]) -> list[PactTurnStamp]:
        if not sessions:
            return []
        if len(sessions) == 1:
            sid = next(iter(sessions))
            return self.by_session.get(sid, [])
        out: list[PactTurnStamp] = []
        for sid in sessions:
            bucket = self.by_session.get(sid)
            if bucket:
                out.extend(bucket)
        return out

    def for_ticket(self, ticket_ref: str) -> list[PactTurnStamp]:
        return self.by_ticket.get(ticket_ref, [])

    def for_span_sessions(
        self,
        start_ms: int,
        end_ms: int,
        sessions: set[str],
    ) -> list[PactTurnStamp]:
        if not sessions:
            return []
        if len(sessions) == 1:
            sid = next(iter(sessions))
            bucket = self.by_session.get(sid)
            if not bucket:
                return []
            ts_arr = self.by_session_ts[sid]
            lo = bisect_left(ts_arr, start_ms)
            hi = bisect_right(ts_arr, end_ms)
            return bucket[lo:hi]
        out: list[PactTurnStamp] = []
        for sid in sessions:
            bucket = self.by_session.get(sid)
            if not bucket:
                continue
            ts_arr = self.by_session_ts[sid]
            lo = bisect_left(ts_arr, start_ms)
            hi = bisect_right(ts_arr, end_ms)
            if lo < hi:
                out.extend(bucket[lo:hi])
        return out


def _merge_sorted_spans(spans: list[tuple[int, int]], gap_ms: int) -> int:
    if len(spans) > 1:
        spans.sort()
    cur_s, cur_e = spans[0]
    total = 0
    for s, e in spans[1:]:
        if s - cur_e <= gap_ms:
            if e > cur_e:
                cur_e = e
        else:
            if cur_e > cur_s:
                total += cur_e - cur_s
            cur_s, cur_e = s, e
    if cur_e > cur_s:
        total += cur_e - cur_s
    return total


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

    gap_proxy = config.intra_turn_call_gap_ms
    total_proxy_ms = 0
    if events_for_time:
        first_agent = events_for_time[0][0]
        single_spans: list[tuple[int, int]] = []
        multi_spans: dict[str, list[tuple[int, int]]] | None = None
        for agent_id, ts_ms, latency_ms in events_for_time:
            start = (ts_ms - latency_ms) if latency_ms > 0 else ts_ms
            if start < 0:
                start = 0
            if multi_spans is None:
                if agent_id == first_agent:
                    single_spans.append((start, ts_ms))
                else:
                    multi_spans = {first_agent: single_spans, agent_id: [(start, ts_ms)]}
            else:
                bucket = multi_spans.get(agent_id)
                if bucket is None:
                    multi_spans[agent_id] = [(start, ts_ms)]
                else:
                    bucket.append((start, ts_ms))
        if multi_spans is None:
            total_proxy_ms = _merge_sorted_spans(single_spans, gap_proxy)
        else:
            for spans in multi_spans.values():
                total_proxy_ms += _merge_sorted_spans(spans, gap_proxy)

    if not pact_turns:
        if total_proxy_ms > 0:
            return total_proxy_ms, "proxy_latency"
        return 0, "none"

    # Filter relevant PACT turns when available
    relevant_turns: dict[str, list[int]] = {}
    for turn in pact_turns:
        if session_filter is not None and turn.session_id not in session_filter:
            continue
        if ticket_filter is not None and ticket_filter not in turn.ticket_refs:
            continue
        key = turn.session_id or turn.who_name or "default"
        stamps = relevant_turns.get(key)
        if stamps is None:
            relevant_turns[key] = [turn.timestamp_ms]
        else:
            stamps.append(turn.timestamp_ms)

    if not relevant_turns:
        if total_proxy_ms > 0:
            return total_proxy_ms, "proxy_latency"
        return 0, "none"

    gap_pact = config.active_turn_idle_gap_ms
    total_pact_ms = 0
    for stamps in relevant_turns.values():
        if len(stamps) > 1:
            stamps.sort()
        cur_s = stamps[0]
        cur_e = stamps[0]
        for ts in stamps[1:]:
            if ts - cur_e <= gap_pact:
                cur_e = ts
            else:
                if cur_e > cur_s:
                    total_pact_ms += cur_e - cur_s
                cur_s = ts
                cur_e = ts
        if cur_e > cur_s:
            total_pact_ms += cur_e - cur_s

    # Combine without double-counting: take the larger of active PACT turn span and proxy active burst
    active_ms = total_pact_ms if total_pact_ms >= total_proxy_ms else total_proxy_ms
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


def _resolve_rollup_db_path(
    *,
    rollup_db_path: Path | None,
    logs_db_path: Path | None,
    config_path: Path | None,
) -> Path | None:
    """Choose an isolated rollup DB path without polluting the live user dir during tests."""
    if rollup_db_path is not None:
        return rollup_db_path
    if config_path is not None:
        return default_rollup_db_path(config_path)
    if logs_db_path is not None:
        return None
    return default_rollup_db_path()


def _resolve_cache_db_path(
    *,
    cache_db_path: Path | None,
    rollup_db_path: Path | None,
    logs_db_path: Path | None,
    config_path: Path | None,
) -> Path | None:
    """Choose an isolated derived cache DB path without polluting the live user dir during tests."""
    if cache_db_path is not None:
        return cache_db_path
    if rollup_db_path is not None:
        return rollup_db_path.parent / "analytics-cache.sqlite3"
    if config_path is not None:
        return default_analytics_cache_db_path(config_path)
    if logs_db_path is not None:
        return None
    return default_analytics_cache_db_path()


def _hydrate_rollups(
    rows: list[DailyRollupRow],
    board: BoardContext,
    config: AnalyticsConfig,
) -> list[RollupEntry]:
    out: list[RollupEntry] = []
    for row in rows:
        agent_id, agent_name, board_role, agent_projects = _canonical_agent(row.agent_id, board)
        role = row.role or board_role
        proj_hint = row.project_id or (agent_projects[0] if len(agent_projects) == 1 else None)
        project_id, project_name = _resolve_project_name_or_id(proj_hint, board)
        cost_usd, price_source = compute_request_cost_usd(
            model=row.model,
            input_tokens=row.input_tokens,
            output_tokens=row.output_tokens,
            cache_read_tokens=row.cache_read_tokens,
            cache_creation_tokens=row.cache_creation_tokens,
            config=config,
        )
        out.append(
            RollupEntry(
                row=row,
                agent_id=agent_id,
                agent_name=agent_name,
                role=role,
                project_id=project_id,
                project_name=project_name,
                ticket_ref=row.ticket_ref,
                cost_usd=cost_usd,
                price_source=price_source,
            )
        )
    return out


def _matches_rollup_filters(
    entry: RollupEntry,
    *,
    project_id: str | None = None,
    agent_id: str | None = None,
    role: str | None = None,
    model: str | None = None,
    ticket_ref: str | None = None,
) -> bool:
    if project_id:
        p = project_id.strip().lower()
        if (entry.project_id or "").lower() != p and (entry.project_name or "").lower() != p:
            return False
    if agent_id:
        a = agent_id.strip().lower()
        if entry.agent_id.lower() != a and entry.agent_name.lower() != a:
            return False
    if role:
        if (entry.role or "").strip().lower() != role.strip().lower():
            return False
    if model:
        if (entry.row.model or "").strip().lower() != model.strip().lower():
            return False
    if ticket_ref:
        if (entry.ticket_ref or "").upper() != ticket_ref.strip().upper():
            return False
    return True


def _combine_active_time(
    raw_active_ms: int,
    raw_src: ActiveTimeSource,
    rollup_active_ms: int,
) -> tuple[int, ActiveTimeSource]:
    total_ms = raw_active_ms + max(0, rollup_active_ms)
    if raw_src != "none":
        return total_ms, raw_src
    if total_ms > 0:
        return total_ms, "proxy_latency"
    return 0, "none"


def _make_trend_buckets(
    window: AnalyticsWindow,
    tz: ZoneInfo,
    start_ms: int,
    end_ms: int,
) -> list[tuple[int, int, str]]:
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
    elif window == "90d":
        # 13 compact 7-day weekly buckets covering the full 90-day window (T-1662)
        start_dt = datetime.fromtimestamp(start_ms / 1000.0, tz).replace(hour=0, minute=0, second=0, microsecond=0)
        for i in range(0, WINDOW_DAYS["90d"], 7):
            b_start = start_dt + timedelta(days=i)
            b_end = start_dt + timedelta(days=min(i + 7, WINDOW_DAYS["90d"]))
            s_ms = int(b_start.timestamp() * 1000)
            e_ms = int(b_end.timestamp() * 1000)
            if s_ms > end_ms:
                break
            buckets.append((s_ms, e_ms, b_start.strftime("%d %b")))
    else:
        days = WINDOW_DAYS[window]
        start_dt = datetime.fromtimestamp(start_ms / 1000.0, tz).replace(hour=0, minute=0, second=0, microsecond=0)
        for i in range(days):
            b_start = start_dt + timedelta(days=i)
            b_end = b_start + timedelta(days=1)
            buckets.append((int(b_start.timestamp() * 1000), int(b_end.timestamp() * 1000), b_start.strftime("%d %b")))
    return buckets


def _finalize_trend_buckets(
    buckets: list[tuple[int, int, str]],
    accums: list[_TotalsAccum],
    config: AnalyticsConfig,
) -> list[TrendBucket]:
    out: list[TrendBucket] = []
    for (b_s, _, label), acc in zip(buckets, accums):
        raw_active_ms, raw_src = compute_active_time_ms(acc.events_for_time, [], config=config)
        active_ms, active_src = _combine_active_time(raw_active_ms, raw_src, acc.rollup_active_ms)
        totals = acc.to_model(active_time_ms=active_ms, active_time_source=active_src)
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


def _build_trend_series(
    events: list[AttributedUsageEvent],
    *,
    window: AnalyticsWindow,
    tz: ZoneInfo,
    start_ms: int,
    end_ms: int,
    config: AnalyticsConfig,
    rollups: list[RollupEntry] | None = None,
) -> list[TrendBucket]:
    buckets = _make_trend_buckets(window, tz, start_ms, end_ms)
    accums = [_TotalsAccum() for _ in buckets]
    bucket_starts = [b_s for b_s, _, _ in buckets]
    n_buckets = len(buckets)

    def _bucket_index_for(ts_ms: int) -> int | None:
        if not n_buckets:
            return None
        idx = bisect_right(bucket_starts, ts_ms) - 1
        if idx < 0:
            return None
        b_s, b_e, _ = buckets[idx]
        if b_s <= ts_ms < b_e or (idx == n_buckets - 1 and ts_ms == b_e):
            return idx
        return None

    for ev in events:
        idx = _bucket_index_for(ev.raw.ts_ms)
        if idx is not None:
            accums[idx].add(ev)

    if rollups:
        for entry in rollups:
            anchor_ts = max(entry.row.day_start_ms, entry.row.first_ts_ms)
            idx = _bucket_index_for(anchor_ts)
            if idx is None:
                idx = _bucket_index_for(entry.row.last_ts_ms)
            if idx is not None:
                accums[idx].add_rollup(entry)

    return _finalize_trend_buckets(buckets, accums, config)


def _evaluate_budgets(
    all_events: list[AttributedUsageEvent],
    config: AnalyticsConfig,
    *,
    tz: ZoneInfo,
    now_ms: int,
    agent_filter: str | None = None,
    rollups: list[RollupEntry] | None = None,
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
        if rollups:
            for entry in rollups:
                if entry.cost_usd is None or entry.row.last_ts_ms < w_start or entry.row.first_ts_ms > now_ms:
                    continue
                if not _rule_matches_rollup(rule, entry):
                    continue
                spent += entry.cost_usd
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


def _rule_matches_rollup(rule: BudgetRule, entry: RollupEntry) -> bool:
    sid = rule.scope_id.strip().lower()
    if rule.scope_kind in ("global", "team"):
        return True if not sid else ((entry.project_id or "").lower() == sid or (entry.project_name or "").lower() == sid)
    if rule.scope_kind == "project":
        return (entry.project_id or "").lower() == sid or (entry.project_name or "").lower() == sid
    if rule.scope_kind == "agent":
        return entry.agent_id.lower() == sid or entry.agent_name.lower() == sid
    if rule.scope_kind == "role":
        return (entry.role or "").strip().lower() == sid
    return False


def _build_model_rows(
    events: list[AttributedUsageEvent],
    config: AnalyticsConfig,
    rollups: list[RollupEntry] | None = None,
) -> list[ModelBreakdownRow]:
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
    if rollups:
        for entry in rollups:
            m = entry.row.model or "unknown"
            accums[m].add_rollup(entry)
            if entry.row.provider:
                providers[m].add(entry.row.provider)
            if entry.row.harness:
                harnesses[m].add(entry.row.harness)
            price_sources.setdefault(m, entry.price_source)

    rows: list[ModelBreakdownRow] = []
    for model_name, acc in accums.items():
        raw_active, raw_src = compute_active_time_ms(acc.events_for_time, [], config=config)
        active_ms, src = _combine_active_time(raw_active, raw_src, acc.rollup_active_ms)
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
    rollups: list[RollupEntry] | None = None,
    turn_index: _TurnIndex | None = None,
) -> list[TicketBreakdownRow]:
    t_idx = turn_index if turn_index is not None else _TurnIndex(turns)
    by_ticket: dict[str, list[AttributedUsageEvent]] = defaultdict(list)
    for ev in events:
        if ev.ticket_ref:
            by_ticket[ev.ticket_ref].append(ev)
    rollups_by_ticket: dict[str, list[RollupEntry]] = defaultdict(list)
    if rollups:
        for entry in rollups:
            if entry.ticket_ref:
                rollups_by_ticket[entry.ticket_ref].append(entry)

    all_trefs = sorted(set(by_ticket.keys()) | set(rollups_by_ticket.keys()))
    rows: list[TicketBreakdownRow] = []
    for tref in all_trefs:
        t_events = by_ticket.get(tref, [])
        t_rollups = rollups_by_ticket.get(tref, [])
        meta = board.tickets_by_ref.get(tref)
        t_acc = _TotalsAccum()
        agent_acc: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
        agent_meta: dict[str, tuple[str, str | None]] = {}
        agent_models: dict[str, set[str]] = defaultdict(set)
        agent_sessions: dict[str, set[str]] = defaultdict(set)
        sessions: set[str] = set()

        for ev in t_events:
            raw = ev.raw
            aid = ev.agent_id
            st = raw.status
            is_err = st is not None and st >= 400
            lat_raw = raw.latency_ms
            lat = lat_raw if (lat_raw is not None and lat_raw >= 0) else -1
            te = (aid, raw.ts_ms, lat if lat > 0 else 0)
            t_acc.add_fast(
                is_err, raw.input_tokens, raw.output_tokens, raw.cache_read_tokens,
                raw.cache_creation_tokens, ev.cost_usd, lat, te,
            )
            agent_acc[aid].add_fast(
                is_err, raw.input_tokens, raw.output_tokens, raw.cache_read_tokens,
                raw.cache_creation_tokens, ev.cost_usd, lat, te,
            )
            agent_meta[aid] = (ev.agent_name, ev.role)
            if raw.model:
                agent_models[aid].add(raw.model)
            if raw.session_id:
                sessions.add(raw.session_id)
                agent_sessions[aid].add(raw.session_id)
        for entry in t_rollups:
            t_acc.add_rollup(entry)
            agent_acc[entry.agent_id].add_rollup(entry)
            agent_meta.setdefault(entry.agent_id, (entry.agent_name, entry.role))
            if entry.row.model:
                agent_models[entry.agent_id].add(entry.row.model)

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

        ticket_turns = t_idx.for_ticket(tref)
        raw_active, raw_src = compute_active_time_ms(
            t_acc.events_for_time,
            ticket_turns,
            config=config,
            session_filter=sessions,
            ticket_filter=tref,
        )
        active_ms, active_src = _combine_active_time(raw_active, raw_src, t_acc.rollup_active_ms)

        agent_rows: list[TicketAgentBreakdownRow] = []
        for aid, a_acc in agent_acc.items():
            aname, arole = agent_meta[aid]
            a_raw_active, a_raw_src = compute_active_time_ms(
                a_acc.events_for_time,
                ticket_turns,
                config=config,
                session_filter=agent_sessions[aid],
                ticket_filter=tref,
            )
            a_active, a_src = _combine_active_time(a_raw_active, a_raw_src, a_acc.rollup_active_ms)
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

        fallback_project_id = (
            t_events[0].project_id if t_events else (t_rollups[0].project_id if t_rollups else None)
        )
        fallback_project_name = (
            t_events[0].project_name if t_events else (t_rollups[0].project_name if t_rollups else None)
        )
        ts_candidates = [e.raw.ts_ms for e in t_events] + [r.row.first_ts_ms for r in t_rollups]
        rows.append(
            TicketBreakdownRow(
                ticketRef=tref,
                ticketId=meta.ticket_id if meta else None,
                title=meta.title if meta else "",
                projectId=meta.project_id if meta else fallback_project_id,
                projectName=meta.project_name if meta else fallback_project_name,
                status=meta.status if meta else None,
                firstStartedAtMs=meta.first_started_at_ms if meta else (min(ts_candidates) if ts_candidates else None),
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


def _load_usage_events(
    *,
    since_ms: int,
    until_ms: int,
    board: BoardContext,
    logs_db_path: Path | None = None,
    codex_homes: Sequence[Path] | None = None,
    gateway_db_path: Path | None = None,
    nexus_db_path: Path | None = None,
    cache_db_path: Path | None = None,
) -> tuple[list[RawUsageEvent], list[RawUsageEvent], bool, bool, bool]:
    """Load proxy usage (`logs.db`) and deduplicated direct-harness usage (T-1775).

    Preserves strict test isolation: when `logs_db_path` is explicitly overridden
    without explicit harness paths (`codex_homes` / `gateway_db_path` / `nexus_db_path`),
    the live user `~/.codex` / `~/.nexus` directories are not scanned.

    Returns `(merged_events, proxy_events, logs_available, harness_available, truncated)`.
    """
    proxy_events, logs_avail, proxy_truncated = read_proxy_usage_events(
        since_ms=since_ms,
        until_ms=until_ms,
        logs_db_path=logs_db_path,
    )
    should_read_harness = (
        codex_homes is not None
        or gateway_db_path is not None
        or nexus_db_path is not None
        or logs_db_path is None
    )
    if not should_read_harness:
        return proxy_events, proxy_events, logs_avail, False, proxy_truncated

    harness_records, harness_avail, harness_truncated = read_codex_harness_usage_events(
        since_ms=since_ms,
        until_ms=until_ms,
        codex_homes=codex_homes,
        gateway_db_path=gateway_db_path,
        nexus_db_path=nexus_db_path,
        cache_db_path=cache_db_path,
    )
    merged = merge_proxy_and_harness_events(proxy_events, harness_records, board)
    return merged, proxy_events, logs_avail, harness_avail, (proxy_truncated or harness_truncated)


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
    rollup_db_path: Path | None = None,
    cache_db_path: Path | None = None,
    codex_homes: Sequence[Path] | None = None,
    gateway_db_path: Path | None = None,
    nexus_db_path: Path | None = None,
) -> AnalyticsSummaryResult:
    tz = _resolve_timezone(timezone)
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    start_ms, end_ms = _window_bounds(window, tz, now)
    config = load_analytics_config(config_path)

    # Always cover at least 7d for 7-day agent sparklines and weekly budgets
    spark_start, _ = _window_bounds("7d", tz, now)
    fetch_start = min(start_ms, spark_start, now - 7 * 86_400_000)
    eff_rollup_path = _resolve_rollup_db_path(
        rollup_db_path=rollup_db_path,
        logs_db_path=logs_db_path,
        config_path=config_path,
    )
    eff_cache_path = _resolve_cache_db_path(
        cache_db_path=cache_db_path,
        rollup_db_path=rollup_db_path,
        logs_db_path=logs_db_path,
        config_path=config_path,
    )
    board = read_board_context(now_ms=now, board_db_path=board_db_path)
    should_read_harness = (
        codex_homes is not None
        or gateway_db_path is not None
        or nexus_db_path is not None
        or logs_db_path is None
    )

    # T-1790: Maintain incremental daily totals (proxy + Codex direct-harness) so completed
    # historical UTC days `< raw_tail_day_utc` come from compact daily rollups and only the
    # active recent tail (last 24-48h) reads raw logs, Codex rollouts, and PACT deltas.
    raw_tail_day_utc = utc_day_str(max(0, now - 86_400_000))
    raw_tail_start_ms = utc_day_start_ms(raw_tail_day_utc)
    use_incremental_rollups = False
    harness_rollup_avail = False
    if eff_rollup_path is not None:
        proxy_rollup_ok, proxy_caught_up = sync_daily_rollups_with_status(
            logs_db_path=logs_db_path,
            rollup_db_path=eff_rollup_path,
            config_path=config_path,
            board=board,
            intra_turn_call_gap_ms=config.intra_turn_call_gap_ms,
            now_ms=now,
        )
        harness_rollup_ok = True
        if should_read_harness:
            harness_rollup_ok, harness_rollup_avail = sync_daily_harness_rollups(
                before_day_utc=raw_tail_day_utc,
                logs_db_path=logs_db_path,
                rollup_db_path=eff_rollup_path,
                config_path=config_path,
                cache_db_path=eff_cache_path,
                board=board,
                codex_homes=codex_homes,
                gateway_db_path=gateway_db_path,
                nexus_db_path=nexus_db_path,
                intra_turn_call_gap_ms=config.intra_turn_call_gap_ms,
                now_ms=now,
            )
        rollup_file_ready = eff_rollup_path.is_file() and not eff_rollup_path.is_symlink()
        use_incremental_rollups = rollup_file_ready and harness_rollup_ok and proxy_caught_up and (
            proxy_rollup_ok or (logs_db_path is not None and not logs_db_path.is_file())
        )

    raw_fetch_start = raw_tail_start_ms if use_incremental_rollups else fetch_start
    # On 24h view, only extend PACT lookback to 7d if a weekly budget depends on PACT project/role attribution.
    # When incremental rollups are active, always align raw & PACT lookback to `raw_tail_start_ms` so
    # switching across 24h/7d/30d/90d reuses the exact same PACT & attributed-tail caches with zero misses.
    needs_7d_pact = any(
        rule.enabled and rule.period == "weekly" and rule.scope_kind in ("project", "role")
        for rule in config.budgets
    )
    pact_base_start = fetch_start if (needs_7d_pact or start_ms <= fetch_start) else start_ms
    pact_fetch_start = raw_tail_start_ms if use_incremental_rollups else pact_base_start

    # Overlap independent read-only I/O (logs.db + Codex rollouts vs PACT SQLite DBs).
    with ThreadPoolExecutor(max_workers=2) as pool:
        usage_future = pool.submit(
            _load_usage_events,
            since_ms=raw_fetch_start,
            until_ms=end_ms,
            board=board,
            logs_db_path=logs_db_path,
            codex_homes=codex_homes,
            gateway_db_path=gateway_db_path,
            nexus_db_path=nexus_db_path,
            cache_db_path=eff_cache_path,
        )
        pact_future = pool.submit(
            read_pact_activity,
            since_ms=pact_fetch_start,
            until_ms=end_ms,
            pact_db_path=pact_db_path,
            cache_db_path=eff_cache_path,
        )
        raw_events, proxy_events, logs_avail, harness_avail, truncated = usage_future.result()
        episodes, turns, pact_avail = pact_future.result()

    if harness_rollup_avail:
        harness_avail = True

    # Read completed historical days strictly before the raw tail boundary (zero double-counting).
    in_window_rollups: list[RollupEntry] = []
    hydrated_rollups: list[RollupEntry] = []
    if eff_rollup_path is not None:
        rollup_since_day = utc_day_str(min(start_ms, fetch_start))
        before_day_utc = (
            raw_tail_day_utc
            if use_incremental_rollups
            else (utc_day_str(proxy_events[0].ts_ms) if proxy_events else None)
        )
        if before_day_utc is None or rollup_since_day < before_day_utc:
            raw_rollups, _ = read_daily_rollups(
                since_day_utc=rollup_since_day,
                before_day_utc=before_day_utc,
                rollup_db_path=eff_rollup_path,
                config_path=config_path,
                include_harness=should_read_harness and use_incremental_rollups,
            )
            hydrated_rollups = _hydrate_rollups(raw_rollups, board, config)
            in_window_rollups = [
                r
                for r in hydrated_rollups
                if r.row.last_ts_ms >= start_ms
                and r.row.first_ts_ms <= end_ms
                and _matches_rollup_filters(
                    r,
                    project_id=project_id,
                    agent_id=agent_id,
                    role=role,
                    model=model,
                    ticket_ref=ticket_ref,
                )
            ]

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

    if turns and turns[0].timestamp_ms >= start_ms and turns[-1].timestamp_ms <= end_ms:
        window_turns = turns
    else:
        window_turns = [t for t in turns if start_ms <= t.timestamp_ms <= end_ms]
    window_turn_index = _TurnIndex(window_turns)

    # Single-pass accumulation over in_window across total, trend series, model, agent, project, role, episode, and review.
    trend_buckets = _make_trend_buckets(window, tz, start_ms, end_ms)
    trend_accums = [_TotalsAccum() for _ in trend_buckets]
    trend_starts = [b[0] for b in trend_buckets]
    n_trend = len(trend_buckets)

    total_acc = _TotalsAccum()
    all_sessions: set[str] = set()
    model_accums: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
    model_providers: dict[str, set[str]] = defaultdict(set)
    model_harnesses: dict[str, set[str]] = defaultdict(set)
    model_price_sources: dict[str, str] = {}
    agent_accums: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
    agent_info: dict[str, tuple[str, str | None]] = {}
    agent_projects: dict[str, set[str]] = defaultdict(set)
    agent_harnesses: dict[str, set[str]] = defaultdict(set)
    agent_models: dict[str, set[str]] = defaultdict(set)
    agent_tickets: dict[str, set[str]] = defaultdict(set)
    agent_sessions: dict[str, set[str]] = defaultdict(set)
    agent_review_tickets: dict[str, set[str]] = defaultdict(set)
    proj_accums: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
    proj_names: dict[str, str] = {}
    proj_agents: dict[str, set[str]] = defaultdict(set)
    proj_tickets: dict[str, set[str]] = defaultdict(set)
    role_accums: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
    role_agents: dict[str, set[str]] = defaultdict(set)
    ep_accums: dict[str, _TotalsAccum] = defaultdict(_TotalsAccum)
    ep_first_ev: dict[str, AttributedUsageEvent] = {}
    review_acc = _TotalsAccum()
    ticket_events: list[AttributedUsageEvent] = []

    for ev in in_window:
        raw = ev.raw
        aid = ev.agent_id
        ts_ms = raw.ts_ms
        st = raw.status
        is_err = st is not None and st >= 400
        in_tok = raw.input_tokens
        out_tok = raw.output_tokens
        cr_tok = raw.cache_read_tokens
        cc_tok = raw.cache_creation_tokens
        cost = ev.cost_usd
        lat_raw = raw.latency_ms
        lat = lat_raw if (lat_raw is not None and lat_raw >= 0) else -1
        time_entry = (aid, ts_ms, lat if lat > 0 else 0)

        total_acc.add_fast(is_err, in_tok, out_tok, cr_tok, cc_tok, cost, lat, time_entry)
        if n_trend:
            t_idx = bisect_right(trend_starts, ts_ms) - 1
            if t_idx >= 0:
                b_s, b_e, _ = trend_buckets[t_idx]
                if b_s <= ts_ms < b_e or (t_idx == n_trend - 1 and ts_ms == b_e):
                    trend_accums[t_idx].add_fast(is_err, in_tok, out_tok, cr_tok, cc_tok, cost, lat, time_entry)
        sid = raw.session_id
        if sid:
            all_sessions.add(sid)
            agent_sessions[aid].add(sid)

        m = raw.model or "unknown"
        model_accums[m].add_fast(is_err, in_tok, out_tok, cr_tok, cc_tok, cost, lat, time_entry)
        if raw.provider:
            model_providers[m].add(raw.provider)
        if raw.harness:
            model_harnesses[m].add(raw.harness)
            agent_harnesses[aid].add(raw.harness)
        model_price_sources[m] = ev.price_source

        agent_accums[aid].add_fast(is_err, in_tok, out_tok, cr_tok, cc_tok, cost, lat, time_entry)
        agent_info[aid] = (ev.agent_name, ev.role)
        if raw.model:
            agent_models[aid].add(raw.model)

        pid = ev.project_id or "unattributed"
        pname = ev.project_name or ("Unattributed" if pid == "unattributed" else pid)
        proj_accums[pid].add_fast(is_err, in_tok, out_tok, cr_tok, cc_tok, cost, lat, time_entry)
        proj_names[pid] = pname
        proj_agents[pid].add(aid)
        if ev.project_id:
            agent_projects[aid].add(ev.project_id)

        rlabel = ev.role or "Unassigned"
        role_accums[rlabel].add_fast(is_err, in_tok, out_tok, cr_tok, cc_tok, cost, lat, time_entry)
        role_agents[rlabel].add(aid)

        tref = ev.ticket_ref
        if tref:
            ticket_events.append(ev)
            agent_tickets[aid].add(tref)
            proj_tickets[pid].add(tref)
            if ev.in_review_round:
                agent_review_tickets[aid].add(tref)

        eid = ev.episode_id
        if eid:
            ep_accums[eid].add_fast(is_err, in_tok, out_tok, cr_tok, cc_tok, cost, lat, time_entry)
            if eid not in ep_first_ev:
                ep_first_ev[eid] = ev

        if ev.in_review_round:
            review_acc.add_fast(is_err, in_tok, out_tok, cr_tok, cc_tok, cost, lat, time_entry)

    for entry in in_window_rollups:
        total_acc.add_rollup(entry)
        if n_trend:
            anchor_ts = max(entry.row.day_start_ms, entry.row.first_ts_ms)
            t_idx = bisect_right(trend_starts, anchor_ts) - 1
            if t_idx < 0 or not (
                trend_buckets[t_idx][0] <= anchor_ts < trend_buckets[t_idx][1]
                or (t_idx == n_trend - 1 and anchor_ts == trend_buckets[t_idx][1])
            ):
                t_idx = bisect_right(trend_starts, entry.row.last_ts_ms) - 1
            if t_idx >= 0:
                b_s, b_e, _ = trend_buckets[t_idx]
                if (
                    b_s <= anchor_ts < b_e
                    or (t_idx == n_trend - 1 and anchor_ts == b_e)
                    or b_s <= entry.row.last_ts_ms < b_e
                    or (t_idx == n_trend - 1 and entry.row.last_ts_ms == b_e)
                ):
                    trend_accums[t_idx].add_rollup(entry)
        m = entry.row.model or "unknown"
        model_accums[m].add_rollup(entry)
        if entry.row.provider:
            model_providers[m].add(entry.row.provider)
        if entry.row.harness:
            model_harnesses[m].add(entry.row.harness)
        model_price_sources.setdefault(m, entry.price_source)

        aid = entry.agent_id
        agent_accums[aid].add_rollup(entry)
        agent_info.setdefault(aid, (entry.agent_name, entry.role))
        if entry.project_id:
            agent_projects[aid].add(entry.project_id)
        if entry.row.harness:
            agent_harnesses[aid].add(entry.row.harness)
        if entry.row.model:
            agent_models[aid].add(entry.row.model)
        if entry.ticket_ref:
            agent_tickets[aid].add(entry.ticket_ref)

        pid = entry.project_id or "unattributed"
        pname = entry.project_name or ("Unattributed" if pid == "unattributed" else pid)
        proj_accums[pid].add_rollup(entry)
        proj_names.setdefault(pid, pname)
        proj_agents[pid].add(aid)
        if entry.ticket_ref:
            proj_tickets[pid].add(entry.ticket_ref)

        rlabel = entry.role or "Unassigned"
        role_accums[rlabel].add_rollup(entry)
        role_agents[rlabel].add(aid)

    tref_upper = ticket_ref.strip().upper() if ticket_ref else None
    total_turn_candidates = (
        window_turn_index.for_ticket(tref_upper)
        if tref_upper
        else window_turn_index.for_sessions(all_sessions)
    )
    raw_total_active_ms, raw_total_active_src = compute_active_time_ms(
        total_acc.events_for_time,
        total_turn_candidates,
        config=config,
        session_filter=all_sessions,
        ticket_filter=tref_upper,
    )
    total_active_ms, total_active_src = _combine_active_time(
        raw_total_active_ms, raw_total_active_src, total_acc.rollup_active_ms
    )
    totals = total_acc.to_model(active_time_ms=total_active_ms, active_time_source=total_active_src)

    # Trend series
    series = _finalize_trend_buckets(trend_buckets, trend_accums, config)

    # By model
    by_model: list[ModelBreakdownRow] = []
    for model_name, acc in model_accums.items():
        m_raw_active, m_raw_src = compute_active_time_ms(acc.events_for_time, [], config=config)
        m_active, m_src = _combine_active_time(m_raw_active, m_raw_src, acc.rollup_active_ms)
        by_model.append(
            ModelBreakdownRow(
                model=model_name,
                providers=sorted(model_providers[model_name]),
                harnesses=sorted(model_harnesses[model_name]),
                totals=acc.to_model(active_time_ms=m_active, active_time_source=m_src),
                priceSource=model_price_sources.get(model_name, "unpriced"),  # type: ignore[arg-type]
            )
        )
    by_model.sort(key=lambda r: (r.totals.cost_usd or 0.0, r.totals.total_tokens, r.totals.requests), reverse=True)

    # By agent + 7-day sparklines
    spark_start_ms, _ = _window_bounds("7d", tz, now)
    spark_start_dt = datetime.fromtimestamp(spark_start_ms / 1000.0, tz).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    spark_buckets: list[tuple[int, int]] = []
    for i in range(WINDOW_DAYS["7d"]):
        b_s = int((spark_start_dt + timedelta(days=i)).timestamp() * 1000)
        b_e = int((spark_start_dt + timedelta(days=i + 1)).timestamp() * 1000)
        spark_buckets.append((b_s, b_e))
    spark_starts = [b[0] for b in spark_buckets]
    n_spark = len(spark_buckets)

    def _spark_idx(ts_ms: int) -> int | None:
        idx = bisect_right(spark_starts, ts_ms) - 1
        if idx < 0:
            return None
        b_s, b_e = spark_buckets[idx]
        if b_s <= ts_ms < b_e or (idx == n_spark - 1 and ts_ms == b_e):
            return idx
        return None

    spark_tokens_by_agent: dict[str, list[int]] = {aid: [0] * n_spark for aid in agent_accums}
    spark_rollup_active_by_agent: dict[str, list[int]] = {aid: [0] * n_spark for aid in agent_accums}
    spark_spans_by_agent: dict[str, list[list[tuple[int, int]]]] = {
        aid: [[] for _ in range(n_spark)] for aid in agent_accums
    }
    has_filters = bool(project_id or agent_id or role or model or ticket_ref)
    for ev in attributed_all:
        ts_ms = ev.raw.ts_ms
        if ts_ms < spark_start_ms or ts_ms > end_ms:
            continue
        aid = ev.agent_id
        if aid not in agent_accums:
            continue
        if has_filters and not _matches_filters(
            ev,
            project_id=project_id,
            agent_id=agent_id,
            role=role,
            model=model,
            ticket_ref=ticket_ref,
        ):
            continue
        idx = _spark_idx(ts_ms)
        if idx is not None:
            raw = ev.raw
            spark_tokens_by_agent[aid][idx] += (
                raw.input_tokens + raw.output_tokens + raw.cache_read_tokens + raw.cache_creation_tokens
            )
            lat = raw.latency_ms
            start_t = (ts_ms - lat) if (lat is not None and lat > 0) else ts_ms
            spark_spans_by_agent[aid][idx].append((start_t if start_t > 0 else 0, ts_ms))

    for entry in hydrated_rollups:
        if (
            entry.row.last_ts_ms < spark_start_ms
            or entry.row.first_ts_ms > end_ms
            or entry.agent_id not in agent_accums
        ):
            continue
        if has_filters and not _matches_rollup_filters(
            entry,
            project_id=project_id,
            agent_id=agent_id,
            role=role,
            model=model,
            ticket_ref=ticket_ref,
        ):
            continue
        anchor_ts = entry.row.day_start_ms if entry.row.day_start_ms >= entry.row.first_ts_ms else entry.row.first_ts_ms
        idx = _spark_idx(anchor_ts)
        if idx is None:
            idx = _spark_idx(entry.row.last_ts_ms)
        if idx is not None:
            r = entry.row
            spark_tokens_by_agent[entry.agent_id][idx] += (
                r.input_tokens + r.output_tokens + r.cache_read_tokens + r.cache_creation_tokens
            )
            spark_rollup_active_by_agent[entry.agent_id][idx] += r.active_time_ms

    gap_proxy = config.intra_turn_call_gap_ms
    by_agent: list[AgentBreakdownRow] = []
    for aid, acc in agent_accums.items():
        aname, arole = agent_info[aid]
        a_raw_active, a_raw_src = compute_active_time_ms(
            acc.events_for_time,
            window_turn_index.for_sessions(agent_sessions[aid]),
            config=config,
            session_filter=agent_sessions[aid],
        )
        a_active, a_src = _combine_active_time(a_raw_active, a_raw_src, acc.rollup_active_ms)
        spans_per_day = spark_spans_by_agent[aid]
        rollup_act_per_day = spark_rollup_active_by_agent[aid]
        daily_active = [
            (_merge_sorted_spans(spans_per_day[i], gap_proxy) if spans_per_day[i] else 0) + rollup_act_per_day[i]
            for i in range(n_spark)
        ]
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
                dailyTokens=spark_tokens_by_agent[aid],
                dailyActiveTimeMs=daily_active,
                totals=acc.to_model(active_time_ms=a_active, active_time_source=a_src),
            )
        )
    by_agent.sort(key=lambda r: (r.totals.total_tokens, r.totals.requests), reverse=True)

    # By project
    by_project: list[ProjectBreakdownRow] = []
    for pid, acc in proj_accums.items():
        p_raw_active, p_raw_src = compute_active_time_ms(acc.events_for_time, [], config=config)
        p_active, p_src = _combine_active_time(p_raw_active, p_raw_src, acc.rollup_active_ms)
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
    by_role: list[RoleBreakdownRow] = []
    for rlabel, acc in role_accums.items():
        r_raw_active, r_raw_src = compute_active_time_ms(acc.events_for_time, [], config=config)
        r_active, r_src = _combine_active_time(r_raw_active, r_raw_src, acc.rollup_active_ms)
        by_role.append(
            RoleBreakdownRow(
                role=rlabel,
                agentCount=len(role_agents[rlabel]),
                totals=acc.to_model(active_time_ms=r_active, active_time_source=r_src),
            )
        )
    by_role.sort(key=lambda r: (r.totals.total_tokens, r.totals.requests), reverse=True)

    # By ticket
    by_ticket = _build_ticket_rows(
        ticket_events,
        window_turns,
        board,
        config,
        rollups=in_window_rollups,
        turn_index=window_turn_index,
    )

    # By episode
    ep_map = {ep.episode_id: ep for ep in episodes}
    by_episode: list[EpisodeBreakdownRow] = []
    for eid, acc in ep_accums.items():
        ep = ep_map.get(eid)
        first = ep_first_ev[eid]
        ep_turns = (
            window_turn_index.for_span_sessions(ep.started_at_ms, ep.ended_at_ms, ep.session_ids)
            if ep is not None
            else []
        )
        e_active, e_src = compute_active_time_ms(
            acc.events_for_time,
            ep_turns,
            config=config,
            session_filter=None,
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

    budgets, alerts = _evaluate_budgets(
        attributed_all,
        config,
        tz=tz,
        now_ms=now,
        rollups=hydrated_rollups,
    )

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
            harnessUsageAvailable=harness_avail,
            truncated=truncated,
            scannedEvents=len(in_window) + sum(r.row.requests for r in in_window_rollups),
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
    rollup_db_path: Path | None = None,
    cache_db_path: Path | None = None,
    codex_homes: Sequence[Path] | None = None,
    gateway_db_path: Path | None = None,
    nexus_db_path: Path | None = None,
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
    eff_rollup_path = _resolve_rollup_db_path(
        rollup_db_path=rollup_db_path,
        logs_db_path=logs_db_path,
        config_path=config_path,
    )
    eff_cache_path = _resolve_cache_db_path(
        cache_db_path=cache_db_path,
        rollup_db_path=rollup_db_path,
        logs_db_path=logs_db_path,
        config_path=config_path,
    )
    board = read_board_context(now_ms=now, board_db_path=board_db_path)
    should_read_harness = (
        codex_homes is not None
        or gateway_db_path is not None
        or nexus_db_path is not None
        or logs_db_path is None
    )

    raw_tail_day_utc = utc_day_str(max(0, now - 86_400_000))
    raw_tail_start_ms = utc_day_start_ms(raw_tail_day_utc)
    use_incremental_rollups = False
    harness_rollup_avail = False
    if eff_rollup_path is not None:
        proxy_rollup_ok, proxy_caught_up = sync_daily_rollups_with_status(
            logs_db_path=logs_db_path,
            rollup_db_path=eff_rollup_path,
            config_path=config_path,
            board=board,
            intra_turn_call_gap_ms=config.intra_turn_call_gap_ms,
            now_ms=now,
        )
        harness_rollup_ok = True
        if should_read_harness:
            harness_rollup_ok, harness_rollup_avail = sync_daily_harness_rollups(
                before_day_utc=raw_tail_day_utc,
                logs_db_path=logs_db_path,
                rollup_db_path=eff_rollup_path,
                config_path=config_path,
                cache_db_path=eff_cache_path,
                board=board,
                codex_homes=codex_homes,
                gateway_db_path=gateway_db_path,
                nexus_db_path=nexus_db_path,
                intra_turn_call_gap_ms=config.intra_turn_call_gap_ms,
                now_ms=now,
            )
        rollup_file_ready = eff_rollup_path.is_file() and not eff_rollup_path.is_symlink()
        use_incremental_rollups = rollup_file_ready and harness_rollup_ok and proxy_caught_up and (
            proxy_rollup_ok or (logs_db_path is not None and not logs_db_path.is_file())
        )

    raw_fetch_start = raw_tail_start_ms if use_incremental_rollups else fetch_start
    # On 24h view, only extend PACT lookback to 7d if a weekly budget depends on PACT project/role attribution.
    # When incremental rollups are active, always align raw & PACT lookback to `raw_tail_start_ms` so
    # switching across 24h/7d/30d/90d reuses the exact same PACT & attributed-tail caches with zero misses.
    needs_7d_pact = any(
        rule.enabled and rule.period == "weekly" and rule.scope_kind in ("project", "role")
        for rule in config.budgets
    )
    pact_base_start = fetch_start if (needs_7d_pact or start_ms <= fetch_start) else start_ms
    pact_fetch_start = raw_tail_start_ms if use_incremental_rollups else pact_base_start

    # Overlap independent read-only I/O (logs.db + Codex rollouts vs PACT SQLite DBs).
    with ThreadPoolExecutor(max_workers=2) as pool:
        usage_future = pool.submit(
            _load_usage_events,
            since_ms=raw_fetch_start,
            until_ms=end_ms,
            board=board,
            logs_db_path=logs_db_path,
            codex_homes=codex_homes,
            gateway_db_path=gateway_db_path,
            nexus_db_path=nexus_db_path,
            cache_db_path=eff_cache_path,
        )
        pact_future = pool.submit(
            read_pact_activity,
            since_ms=pact_fetch_start,
            until_ms=end_ms,
            pact_db_path=pact_db_path,
            cache_db_path=eff_cache_path,
        )
        raw_events, proxy_events, logs_avail, harness_avail, truncated = usage_future.result()
        episodes, turns, pact_avail = pact_future.result()

    if harness_rollup_avail:
        harness_avail = True

    canonical_id, display_name, role, project_ids = _canonical_agent(lookup, board)
    in_window_rollups: list[RollupEntry] = []
    hydrated_rollups: list[RollupEntry] = []
    if eff_rollup_path is not None:
        rollup_since_day = utc_day_str(min(start_ms, fetch_start))
        before_day_utc = (
            raw_tail_day_utc
            if use_incremental_rollups
            else (utc_day_str(proxy_events[0].ts_ms) if proxy_events else None)
        )
        if before_day_utc is None or rollup_since_day < before_day_utc:
            raw_rollups, _ = read_daily_rollups(
                since_day_utc=rollup_since_day,
                before_day_utc=before_day_utc,
                rollup_db_path=eff_rollup_path,
                config_path=config_path,
                include_harness=should_read_harness and use_incremental_rollups,
            )
            hydrated_rollups = _hydrate_rollups(raw_rollups, board, config)
            in_window_rollups = [
                r
                for r in hydrated_rollups
                if r.row.last_ts_ms >= start_ms
                and r.row.first_ts_ms <= end_ms
                and (
                    _match_agent_key(r.agent_id, canonical_id, display_name, board)
                    or _match_agent_key(r.agent_name, canonical_id, display_name, board)
                )
            ]

    attributed_all = _attribute_events(raw_events, episodes, turns, board, config)

    agent_events_all = [
        ev
        for ev in attributed_all
        if _match_agent_key(ev.agent_id, canonical_id, display_name, board)
        or _match_agent_key(ev.agent_name, canonical_id, display_name, board)
    ]
    if canonical_id not in board.agents and agent_events_all:
        canonical_id = agent_events_all[0].agent_id
        display_name = agent_events_all[0].agent_name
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
    for entry in in_window_rollups:
        win_acc.add_rollup(entry)
        if entry.project_id and entry.project_id not in project_ids:
            project_ids.append(entry.project_id)

    day_acc = _TotalsAccum()
    day_sessions: set[str] = set()
    for ev in in_day:
        day_acc.add(ev)
        if ev.raw.session_id:
            day_sessions.add(ev.raw.session_id)

    window_turns = [t for t in turns if start_ms <= t.timestamp_ms <= end_ms]
    day_turns = [t for t in turns if day_start <= t.timestamp_ms <= end_ms]

    win_raw_active, win_raw_src = compute_active_time_ms(
        win_acc.events_for_time,
        window_turns,
        config=config,
        session_filter=win_sessions,
    )
    win_active, win_src = _combine_active_time(win_raw_active, win_raw_src, win_acc.rollup_active_ms)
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
        rollups=hydrated_rollups,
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
            rollups=in_window_rollups,
        ),
        byModel=_build_model_rows(in_window, config, rollups=in_window_rollups),
        byTicket=_build_ticket_rows(in_window, window_turns, board, config, rollups=in_window_rollups),
        budgets=budgets,
        alerts=alerts,
        sources=AnalyticsSourcesInfo(
            nexusLogsDbAvailable=logs_avail,
            pactIndexAvailable=pact_avail,
            boardDbAvailable=board.available,
            harnessUsageAvailable=harness_avail,
            truncated=truncated,
            scannedEvents=len(in_window) + sum(r.row.requests for r in in_window_rollups),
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
    cache_db_path: Path | None = None,
    codex_homes: Sequence[Path] | None = None,
    gateway_db_path: Path | None = None,
    nexus_db_path: Path | None = None,
) -> AnalyticsTicketUsageResult:
    _resolve_timezone(timezone)
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    config = load_analytics_config(config_path)
    eff_cache_path = _resolve_cache_db_path(
        cache_db_path=cache_db_path,
        rollup_db_path=None,
        logs_db_path=logs_db_path,
        config_path=config_path,
    )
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

    raw_events, _, logs_avail, harness_avail, truncated = _load_usage_events(
        since_ms=max(0, since_ms - 3_600_000),
        until_ms=until_ms,
        board=board,
        logs_db_path=logs_db_path,
        codex_homes=codex_homes,
        gateway_db_path=gateway_db_path,
        nexus_db_path=nexus_db_path,
        cache_db_path=eff_cache_path,
    )
    episodes, turns, pact_avail = read_pact_activity(
        since_ms=max(0, since_ms - 3_600_000),
        until_ms=until_ms,
        pact_db_path=pact_db_path,
        cache_db_path=eff_cache_path,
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

    turn_index_ticket = _TurnIndex(turns)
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
            turn_index_ticket.for_span_sessions(ep.started_at_ms, ep.ended_at_ms, ep.session_ids)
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
            harnessUsageAvailable=harness_avail,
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
    cache_db_path: Path | None = None,
    codex_homes: Sequence[Path] | None = None,
    gateway_db_path: Path | None = None,
    nexus_db_path: Path | None = None,
) -> AnalyticsRequestLogResult:
    tz = _resolve_timezone(timezone)
    now = now_ms if now_ms is not None else int(time.time() * 1000)
    start_ms, end_ms = _window_bounds(window, tz, now)
    config = load_analytics_config(config_path)

    eff_cache_path = _resolve_cache_db_path(
        cache_db_path=cache_db_path,
        rollup_db_path=None,
        logs_db_path=logs_db_path,
        config_path=config_path,
    )
    board = read_board_context(now_ms=now, board_db_path=board_db_path)
    raw_events, _, logs_avail, harness_avail, truncated = _load_usage_events(
        since_ms=start_ms,
        until_ms=end_ms,
        board=board,
        logs_db_path=logs_db_path,
        codex_homes=codex_homes,
        gateway_db_path=gateway_db_path,
        nexus_db_path=nexus_db_path,
        cache_db_path=eff_cache_path,
    )

    # Fast path: when no attribution-dependent filters (project/role/ticket) are set,
    # filter and paginate raw events first so PACT and attribution run ONLY on the
    # requested page (e.g. 25 rows instead of 65,000), keeping counts 100% exact.
    if not project_id and not role and not ticket_ref:
        agent_q = agent_id.strip().lower() if agent_id else None
        model_q = model.strip().lower() if model else None
        matched_raw: list[RawUsageEvent] = []
        for raw in raw_events:
            if agent_q:
                cid, cname, _, _ = _canonical_agent(raw.agent_id, board, name_hint=raw.agent_name_hint)
                if cid.lower() != agent_q and cname.lower() != agent_q:
                    continue
            if model_q and (raw.model or "").strip().lower() != model_q:
                continue
            is_err = raw.status is not None and raw.status >= 400
            if status_class == "error" and not is_err:
                continue
            if status_class == "ok" and is_err:
                continue
            matched_raw.append(raw)
        matched_raw.reverse()
        total = len(matched_raw)
        page_raw = matched_raw[offset : offset + limit]
        if page_raw:
            page_min = min(r.ts_ms for r in page_raw)
            page_max = max(r.ts_ms for r in page_raw)
            episodes, turns, pact_avail = read_pact_activity(
                since_ms=page_min,
                until_ms=page_max,
                pact_db_path=pact_db_path,
                cache_db_path=eff_cache_path,
            )
            page = _attribute_events(page_raw, episodes, turns, board, config)
        else:
            _, _, pact_avail = read_pact_activity(
                since_ms=end_ms,
                until_ms=end_ms,
                pact_db_path=pact_db_path,
                cache_db_path=eff_cache_path,
            )
            page = []
    else:
        episodes, turns, pact_avail = read_pact_activity(
            since_ms=start_ms,
            until_ms=end_ms,
            pact_db_path=pact_db_path,
            cache_db_path=eff_cache_path,
        )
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
            source=ev.raw.source,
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
            harnessUsageAvailable=harness_avail,
            truncated=truncated,
            scannedEvents=total,
            windowStartMs=start_ms,
            windowEndMs=end_ms,
        ),
    )
