/**
 * Typed IPC contract for Lens unified proxy & ticket analytics (`analytics.*`, T-1631 / T-1626).
 *
 * Strictly counts, timestamps, pricing/budget configs, and opaque identifiers —
 * never prompt text, response bodies, tool outputs, or credentials.
 */
import { invokeBackend } from "../transports/nativeBackend";

export type AnalyticsWindow = "24h" | "7d" | "14d" | "30d" | "90d";
export type UsageSource = "proxy" | "harness";
export type AttributionSource = "pact_episode" | "board_interval" | "unattributed";
export type ActiveTimeSource = "pact_and_proxy" | "proxy_latency" | "none";
export type BudgetScopeKind = "global" | "project" | "agent" | "role" | "team";
export type BudgetPeriod = "daily" | "weekly";
export type BudgetStatus = "ok" | "warning" | "exceeded";
export type RequestStatusClass = "all" | "ok" | "error";

export interface ModelPriceRate {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cacheReadPerMillionUsd: number;
  cacheCreationPerMillionUsd: number;
  source?: "builtin" | "custom";
}

export interface BudgetRule {
  id: string;
  label: string;
  scopeKind: BudgetScopeKind;
  scopeId: string;
  period: BudgetPeriod;
  limitUsd: number;
  warnAtPct: number;
  enabled: boolean;
}

export interface AnalyticsConfig {
  version: number;
  currency: string;
  activeTurnIdleGapMs: number;
  intraTurnCallGapMs: number;
  modelPriceOverrides: Record<string, ModelPriceRate>;
  budgets: BudgetRule[];
}

export interface AnalyticsConfigResult {
  config: AnalyticsConfig;
  configPath: string;
  builtinModelPrices: Record<string, ModelPriceRate>;
}

export interface UsageTotals {
  requests: number;
  errorRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  /** Estimated USD spend, or null when no priced requests exist in this slice. */
  costUsd: number | null;
  pricedRequests: number;
  unpricedRequests: number;
  /** Active turn time in ms (never idle wall-clock time). */
  activeTimeMs: number;
  activeTimeSource: ActiveTimeSource;
  avgLatencyMs: number | null;
}

export interface TrendBucket {
  bucketStartMs: number;
  bucketLabel: string;
  requests: number;
  errorRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  costUsd: number | null;
  activeTimeMs: number;
}

export interface ModelBreakdownRow {
  model: string;
  providers: string[];
  harnesses: string[];
  totals: UsageTotals;
  priceSource: "builtin" | "custom" | "unpriced";
}

export interface AgentBreakdownRow {
  agentId: string;
  agentName: string;
  role: string | null;
  projectIds: string[];
  harnesses: string[];
  models: string[];
  ticketsTouched: number;
  reviewRounds: number;
  /** Compact 7-day per-day sparkline buckets (oldest -> today) in requested timezone. */
  dailyTokens: number[];
  /** Compact 7-day per-day active turn time buckets in ms (oldest -> today). */
  dailyActiveTimeMs: number[];
  totals: UsageTotals;
}

export interface ProjectBreakdownRow {
  projectId: string;
  projectName: string;
  agentCount: number;
  ticketCount: number;
  totals: UsageTotals;
}

export interface RoleBreakdownRow {
  role: string;
  agentCount: number;
  totals: UsageTotals;
}

export interface TicketAgentBreakdownRow {
  agentId: string;
  agentName: string;
  role: string | null;
  models: string[];
  reviewVerdicts: number;
  totals: UsageTotals;
}

export interface ReviewRoundEvent {
  roundNumber: number;
  verdict: "passed" | "held" | "in_review";
  author: string;
  atMs: number;
}

export interface TicketBreakdownRow {
  ticketRef: string;
  ticketId: string | null;
  title: string;
  projectId: string | null;
  projectName: string | null;
  status: string | null;
  firstStartedAtMs: number | null;
  completedAtMs: number | null;
  reviewRounds: number;
  heldRounds: number;
  passedRounds: number;
  agents: TicketAgentBreakdownRow[];
  totals: UsageTotals;
}

export interface EpisodeBreakdownRow {
  episodeId: string;
  agentId: string;
  agentName: string;
  ticketRef: string | null;
  projectId: string | null;
  turnCount: number;
  startedAtMs: number | null;
  endedAtMs: number | null;
  totals: UsageTotals;
}

export interface ReviewRoundsSummary {
  ticketsWithReviews: number;
  totalReviewRounds: number;
  heldRounds: number;
  passedRounds: number;
  reviewRequests: number;
  reviewTokens: number;
  reviewCostUsd: number | null;
  reviewActiveTimeMs: number;
}

export interface BudgetEvaluation {
  id: string;
  label: string;
  scopeKind: BudgetScopeKind;
  scopeId: string;
  period: BudgetPeriod;
  limitUsd: number;
  spentUsd: number;
  warnAtPct: number;
  utilizationPct: number;
  status: BudgetStatus;
  windowStartMs: number;
  windowEndMs: number;
}

export interface AnalyticsAlert {
  budgetId: string;
  label: string;
  scopeKind: BudgetScopeKind;
  scopeId: string;
  period: BudgetPeriod;
  severity: "warning" | "exceeded";
  spentUsd: number;
  limitUsd: number;
  utilizationPct: number;
  message: string;
}

export interface AnalyticsSourcesInfo {
  nexusLogsDbAvailable: boolean;
  pactIndexAvailable: boolean;
  boardDbAvailable: boolean;
  harnessUsageAvailable?: boolean;
  truncated: boolean;
  scannedEvents: number;
  windowStartMs: number;
  windowEndMs: number;
}

export interface AnalyticsSummaryArgs {
  window?: AnalyticsWindow;
  timezone?: string;
  projectId?: string | null;
  agentId?: string | null;
  role?: string | null;
  model?: string | null;
  ticketRef?: string | null;
}

export interface AnalyticsSummaryResult {
  window: AnalyticsWindow;
  timezone: string;
  totals: UsageTotals;
  series: TrendBucket[];
  byModel: ModelBreakdownRow[];
  byAgent: AgentBreakdownRow[];
  byProject: ProjectBreakdownRow[];
  byRole: RoleBreakdownRow[];
  byTicket: TicketBreakdownRow[];
  byEpisode: EpisodeBreakdownRow[];
  reviewRounds: ReviewRoundsSummary;
  budgets: BudgetEvaluation[];
  alerts: AnalyticsAlert[];
  sources: AnalyticsSourcesInfo;
}

export interface AnalyticsAgentUsageArgs {
  agentId?: string | null;
  agentName?: string | null;
  window?: AnalyticsWindow;
  timezone?: string;
}

export interface AnalyticsAgentUsageResult {
  agentId: string;
  agentName: string;
  role: string | null;
  projectIds: string[];
  window: AnalyticsWindow;
  totals: UsageTotals;
  dayTotals: UsageTotals;
  series: TrendBucket[];
  byModel: ModelBreakdownRow[];
  byTicket: TicketBreakdownRow[];
  budgets: BudgetEvaluation[];
  alerts: AnalyticsAlert[];
  sources: AnalyticsSourcesInfo;
}

export interface AnalyticsTicketUsageArgs {
  ticketRef?: string | null;
  ticketId?: string | null;
  timezone?: string;
}

export interface AnalyticsTicketUsageResult {
  ticketRef: string;
  ticketId: string | null;
  title: string;
  projectId: string | null;
  projectName: string | null;
  status: string | null;
  firstStartedAtMs: number | null;
  completedAtMs: number | null;
  reviewRounds: number;
  heldRounds: number;
  passedRounds: number;
  reviewTimeline: ReviewRoundEvent[];
  totals: UsageTotals;
  agents: TicketAgentBreakdownRow[];
  byModel: ModelBreakdownRow[];
  episodes: EpisodeBreakdownRow[];
  sources: AnalyticsSourcesInfo;
}

export interface RequestLogRow {
  id: string;
  tsMs: number;
  agentId: string;
  agentName: string;
  sessionId: string | null;
  provider: string | null;
  harness: string | null;
  accountRef: string | null;
  model: string | null;
  status: number | null;
  latencyMs: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  costUsd: number | null;
  ticketRef: string | null;
  projectId: string | null;
  role: string | null;
  episodeId: string | null;
  inReviewRound: boolean;
  attributionSource: AttributionSource;
  source?: UsageSource;
}

export interface AnalyticsRequestLogArgs {
  window?: AnalyticsWindow;
  timezone?: string;
  projectId?: string | null;
  agentId?: string | null;
  role?: string | null;
  model?: string | null;
  ticketRef?: string | null;
  statusClass?: RequestStatusClass;
  limit?: number;
  offset?: number;
}

export interface AnalyticsRequestLogResult {
  rows: RequestLogRow[];
  totalCount: number;
  hasMore: boolean;
  sources: AnalyticsSourcesInfo;
}

function stripUndefined<T extends object>(input: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

export function getAnalyticsSummary(
  input: AnalyticsSummaryArgs = {},
): Promise<AnalyticsSummaryResult> {
  return invokeBackend<AnalyticsSummaryResult>("analytics.summary", stripUndefined(input));
}

export function getAnalyticsAgentUsage(
  input: AnalyticsAgentUsageArgs,
): Promise<AnalyticsAgentUsageResult> {
  return invokeBackend<AnalyticsAgentUsageResult>("analytics.agent_usage", stripUndefined(input));
}

export function getAnalyticsTicketUsage(
  input: AnalyticsTicketUsageArgs,
): Promise<AnalyticsTicketUsageResult> {
  return invokeBackend<AnalyticsTicketUsageResult>("analytics.ticket_usage", stripUndefined(input));
}

export function getAnalyticsRequestLog(
  input: AnalyticsRequestLogArgs = {},
): Promise<AnalyticsRequestLogResult> {
  return invokeBackend<AnalyticsRequestLogResult>("analytics.request_log", stripUndefined(input));
}

export function getAnalyticsConfig(): Promise<AnalyticsConfigResult> {
  return invokeBackend<AnalyticsConfigResult>("analytics.get_config", {});
}

export function setAnalyticsConfig(config: AnalyticsConfig): Promise<AnalyticsConfigResult> {
  return invokeBackend<AnalyticsConfigResult>("analytics.set_config", { config });
}
