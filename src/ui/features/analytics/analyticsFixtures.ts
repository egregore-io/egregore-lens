/**
 * Sample readings in the exact `analytics.*` shapes, for tests and the
 * fixture screenshots. Never used by the running app.
 */
import type {
  AgentBreakdownRow,
  AnalyticsAgentUsageResult,
  AnalyticsConfig,
  AnalyticsConfigResult,
  AnalyticsRequestLogArgs,
  AnalyticsRequestLogResult,
  AnalyticsSourcesInfo,
  AnalyticsSummaryArgs,
  AnalyticsSummaryResult,
  AnalyticsTicketUsageResult,
  AnalyticsWindow,
  BudgetEvaluation,
  LensAnalyticsRuntime,
  ModelBreakdownRow,
  RequestLogRow,
  TrendBucket,
  UsageTotals,
} from "@/runtime";

const MIN = 60_000;
const FACTOR: Record<AnalyticsWindow, number> = { "24h": 0.15, "7d": 1, "14d": 2, "30d": 4.1, "90d": 12.2 };

type Seed = { inT: number; outT: number; cr: number; cw: number; req: number; err?: number; act: number; cost: number | null; unpriced?: number };

export function totalsOf(s: Seed, k = 1, latency: number | null = 4100): UsageTotals {
  const inputTokens = Math.round(s.inT * k);
  const outputTokens = Math.round(s.outT * k);
  const cacheReadTokens = Math.round(s.cr * k);
  const cacheCreationTokens = Math.round(s.cw * k);
  const requests = Math.round(s.req * k);
  const unpricedRequests = s.cost == null ? requests : Math.round((s.unpriced ?? 0) * k);
  return {
    requests,
    errorRequests: Math.round((s.err ?? s.req * 0.019) * k),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
    costUsd: s.cost == null ? null : Math.round(s.cost * k * 100) / 100,
    pricedRequests: requests - unpricedRequests,
    unpricedRequests,
    activeTimeMs: Math.round(s.act * k) * MIN,
    activeTimeSource: "pact_and_proxy",
    avgLatencyMs: latency,
  };
}

const ZERO: Seed = { inT: 0, outT: 0, cr: 0, cw: 0, req: 0, err: 0, act: 0, cost: 0 };

type AgentSeed = Seed & { id: string; name: string; role: string; models: Array<[string, number]>; spark: number[]; project: string };

export const AGENTS: AgentSeed[] = [
  { id: "a_journalist", name: "journalist", role: "Builder", project: "p_lens", inT: 720e3, outT: 310e3, cr: 11.2e6, cw: 510e3, req: 1610, act: 665, cost: 118.2, models: [["claude-opus-4-8", 0.86], ["gpt-5.5", 0.14]], spark: [12, 15, 9, 4, 17, 19, 8] },
  { id: "a_orator", name: "Orator", role: "UI builder", project: "p_lens", inT: 610e3, outT: 290e3, cr: 9.8e6, cw: 420e3, req: 1380, act: 580, cost: 96.4, models: [["claude-opus-4-8", 0.82], ["gpt-5.5", 0.18]], spark: [9, 12, 11, 3, 14, 16, 13] },
  { id: "a_translator", name: "translator", role: "Project manager", project: "p_lens", inT: 450e3, outT: 160e3, cr: 7.4e6, cw: 300e3, req: 1020, act: 440, cost: 71.3, models: [["claude-opus-4-8", 1]], spark: [10, 9, 10, 6, 11, 12, 9] },
  { id: "a_smith", name: "smith", role: "Reviewer", project: "p_lens", inT: 380e3, outT: 120e3, cr: 6.9e6, cw: 230e3, req: 820, act: 310, cost: 64.9, models: [["gpt-5.5", 0.7], ["claude-sonnet-4-6", 0.3]], spark: [6, 8, 7, 2, 9, 11, 10] },
  { id: "a_clerk", name: "Clerk", role: "UI builder", project: "p_lens", inT: 340e3, outT: 210e3, cr: 5.1e6, cw: 190e3, req: 690, act: 285, cost: 38.6, models: [["gemini-3-pro", 0.9], ["claude-sonnet-4-6", 0.1]], spark: [4, 6, 5, 1, 7, 6, 6] },
  { id: "a_moderator", name: "moderator", role: "Core builder", project: "p_nexus", inT: 410e3, outT: 230e3, cr: 2.6e6, cw: 120e3, req: 1120, act: 200, cost: 23.4, unpriced: 448, models: [["claude-sonnet-4-6", 0.6], ["qwen3-coder", 0.4]], spark: [5, 4, 6, 2, 5, 6, 4] },
  { id: "a_proctor", name: "proctor", role: "Reviewer", project: "p_nexus", inT: 200e3, outT: 80e3, cr: 0.7e6, cw: 40e3, req: 274, err: 2, act: 120, cost: null, models: [["qwen3-coder", 1]], spark: [1, 2, 1, 0, 2, 3, 2] },
];

const MODELS: Array<{ id: string; prov: string; tok: number; req: number; cost: number | null }> = [
  { id: "claude-opus-4-8", prov: "anthropic", tok: 28.1e6, req: 3410, cost: 268.3 },
  { id: "gpt-5.5", prov: "openai", tok: 9.6e6, req: 1520, cost: 84.7 },
  { id: "gemini-3-pro", prov: "google", tok: 5.2e6, req: 890, cost: 36.4 },
  { id: "claude-sonnet-4-6", prov: "anthropic", tok: 3.9e6, req: 760, cost: 23.4 },
  { id: "qwen3-coder", prov: "local", tok: 1.4e6, req: 334, cost: null },
];

function sum(seeds: Seed[]): Seed {
  const priced = seeds.some((s) => s.cost != null);
  const total = seeds.reduce<Seed>(
    (a, s) => ({
      inT: a.inT + s.inT,
      outT: a.outT + s.outT,
      cr: a.cr + s.cr,
      cw: a.cw + s.cw,
      req: a.req + s.req,
      err: (a.err ?? 0) + (s.err ?? s.req * 0.019),
      act: a.act + s.act,
      cost: (a.cost ?? 0) + (s.cost ?? 0),
      unpriced: (a.unpriced ?? 0) + (s.cost == null ? s.req : s.unpriced ?? 0),
    }),
    { ...ZERO, unpriced: 0 },
  );
  // A slice with no priced request has no cost at all (null), never $0.
  return priced ? total : { ...total, cost: null };
}

function dayStart(offsetDays: number): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - offsetDays);
  return d.getTime();
}

const WEEK_SHAPE = [0.2, 0.19, 0.07, 0.065, 0.17, 0.18, 0.105];

export function seriesFor(seed: Seed, window: AnalyticsWindow, shape: number[] = WEEK_SHAPE): TrendBucket[] {
  const t = totalsOf(seed, FACTOR[window]);
  const hourly = window === "24h";
  const weekly = window === "90d";
  const n = hourly ? 24 : weekly ? 13 : window === "7d" ? 7 : window === "14d" ? 14 : 30;
  const weights = Array.from({ length: n }, (_, i) => {
    if (weekly) return (0.8 + 0.2 * Math.sin(i * 1.3) ** 2) * (i === n - 1 ? 0.6 : 1);
    if (hourly) return (i < 7 ? 0.25 : 1) * (0.7 + 0.3 * Math.sin(i * 1.7) ** 2) * (i === n - 1 ? 0.5 : 1);
    const s = shape[(i + 7 - (n % 7)) % 7] ?? 1 / 7;
    return s * (0.85 + 0.15 * Math.cos(i));
  });
  const wsum = weights.reduce((a, b) => a + b, 0);
  const now = new Date();
  return weights.map((w, i) => {
    const f = w / wsum;
    const start = hourly
      ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() - (n - 1 - i)).getTime()
      : weekly
        ? dayStart(7 * (n - 1 - i))
        : dayStart(n - 1 - i);
    return {
      bucketStartMs: start,
      bucketLabel: hourly ? `${String(new Date(start).getHours()).padStart(2, "0")}:00` : new Date(start).toDateString(),
      requests: Math.round(t.requests * f),
      errorRequests: Math.round(t.errorRequests * f),
      inputTokens: Math.round(t.inputTokens * f),
      outputTokens: Math.round(t.outputTokens * f),
      cacheReadTokens: Math.round(t.cacheReadTokens * f),
      cacheCreationTokens: Math.round(t.cacheCreationTokens * f),
      totalTokens: Math.round(t.totalTokens * f),
      costUsd: t.costUsd == null ? null : Math.round(t.costUsd * f * 100) / 100,
      activeTimeMs: Math.round(t.activeTimeMs * f),
    };
  });
}

export function sources(over: Partial<AnalyticsSourcesInfo> = {}): AnalyticsSourcesInfo {
  return {
    nexusLogsDbAvailable: true,
    pactIndexAvailable: true,
    boardDbAvailable: true,
    truncated: false,
    scannedEvents: 6914,
    windowStartMs: dayStart(6),
    windowEndMs: Date.now(),
    ...over,
  };
}

function modelRows(k: number, only?: AgentSeed): ModelBreakdownRow[] {
  if (only) {
    return only.models.map(([id, share]) => {
      const m = MODELS.find((x) => x.id === id)!;
      const t = totalsOf(
        { inT: only.inT * share, outT: only.outT * share, cr: only.cr * share, cw: only.cw * share, req: only.req * share, act: only.act * share, cost: m.cost == null || only.cost == null ? null : only.cost * share },
        k,
      );
      return { model: id, providers: [m.prov], harnesses: [], totals: t, priceSource: m.cost == null ? "unpriced" : "builtin" };
    });
  }
  return MODELS.map((m) => {
    const tok = m.tok;
    const t = totalsOf({ inT: tok * 0.064, outT: tok * 0.029, cr: tok * 0.87, cw: tok * 0.037, req: m.req, act: m.req * 0.38, cost: m.cost }, k);
    return { model: m.id, providers: [m.prov], harnesses: [], totals: t, priceSource: m.cost == null ? "unpriced" : "builtin" };
  });
}

function agentRow(a: AgentSeed, k: number): AgentBreakdownRow {
  const max = Math.max(...a.spark) || 1;
  const t = totalsOf(a, k);
  const ssum = a.spark.reduce((x, y) => x + y, 0) || 1;
  return {
    agentId: a.id,
    agentName: a.name,
    role: a.role,
    projectIds: [a.project],
    harnesses: ["claude-code"],
    models: a.models.map((m) => m[0]),
    ticketsTouched: 3,
    reviewRounds: a.role === "Reviewer" ? 4 : 0,
    dailyTokens: a.spark.map((v) => Math.round((t.totalTokens * v) / ssum)),
    dailyActiveTimeMs: a.spark.map((v) => Math.round((t.activeTimeMs * v) / max / 7)),
    totals: t,
  };
}

const BUDGETS: BudgetEvaluation[] = [
  { id: "b1", label: "Lens UI", scopeKind: "team", scopeId: "Lens UI", period: "weekly", limitUsd: 120, spentUsd: 135, warnAtPct: 80, utilizationPct: 112.5, status: "exceeded", windowStartMs: dayStart(6), windowEndMs: Date.now() },
  { id: "b2", label: "smith", scopeKind: "agent", scopeId: "a_smith", period: "daily", limitUsd: 25, spentUsd: 21.8, warnAtPct: 80, utilizationPct: 87.2, status: "warning", windowStartMs: dayStart(0), windowEndMs: Date.now() },
  { id: "b3", label: "Egregore Lens", scopeKind: "project", scopeId: "p_lens", period: "weekly", limitUsd: 500, spentUsd: 356.2, warnAtPct: 80, utilizationPct: 71.2, status: "ok", windowStartMs: dayStart(6), windowEndMs: Date.now() },
  { id: "b4", label: "Reviewer", scopeKind: "role", scopeId: "Reviewer", period: "daily", limitUsd: 60, spentUsd: 29.1, warnAtPct: 80, utilizationPct: 48.5, status: "ok", windowStartMs: dayStart(0), windowEndMs: Date.now() },
  { id: "b5", label: "Orator", scopeKind: "agent", scopeId: "a_orator", period: "daily", limitUsd: 25, spentUsd: 14.1, warnAtPct: 80, utilizationPct: 56.4, status: "ok", windowStartMs: dayStart(0), windowEndMs: Date.now() },
];

export type FixtureOptions = {
  empty?: boolean;
  proxyMissing?: boolean;
  boardMissing?: boolean;
  /** Never resolve: the loading state. */
  pending?: boolean;
  logRows?: number;
};

export function fixtureSummary(args: AnalyticsSummaryArgs = {}, opts: FixtureOptions = {}): AnalyticsSummaryResult {
  const window = args.window ?? "7d";
  const k = FACTOR[window];
  const src = sources({ nexusLogsDbAvailable: !opts.proxyMissing, boardDbAvailable: !opts.boardMissing });
  if (opts.empty || opts.proxyMissing) {
    return {
      window,
      timezone: args.timezone ?? "UTC",
      totals: totalsOf(ZERO, 1, null),
      series: seriesFor(ZERO, window),
      byModel: [],
      byAgent: [],
      byProject: [],
      byRole: [],
      byTicket: [],
      byEpisode: [],
      reviewRounds: { ticketsWithReviews: 0, totalReviewRounds: 0, heldRounds: 0, passedRounds: 0, reviewRequests: 0, reviewTokens: 0, reviewCostUsd: 0, reviewActiveTimeMs: 0 },
      budgets: [],
      alerts: [],
      sources: { ...src, scannedEvents: 0 },
    };
  }
  const agentFilter = args.agentId ? AGENTS.find((a) => a.id === args.agentId || a.name === args.agentId) : undefined;
  const projectAgents = args.projectId ? AGENTS.filter((a) => a.project === args.projectId) : AGENTS;
  const pool = agentFilter ? [agentFilter] : projectAgents;
  const all = sum(pool);
  const totals = totalsOf(all, k, agentFilter ? 4400 : 4100);
  if (agentFilter) totals.errorRequests = Math.round(totals.requests * 0.008);
  const byAgent = pool.map((a) => agentRow(a, k));
  return {
    window,
    timezone: args.timezone ?? "UTC",
    totals,
    series: seriesFor(all, window),
    byModel: agentFilter ? modelRows(k, agentFilter) : args.projectId ? modelRows(k * 0.62) : modelRows(k),
    byAgent,
    byProject: [
      { projectId: "p_lens", projectName: "Egregore Lens", agentCount: 5, ticketCount: 12, totals: totalsOf({ inT: 2e6, outT: 0.9e6, cr: 27.2e6, cw: 1.1e6, req: 4376, act: 1880, cost: 268.1 }, k) },
      { projectId: "p_nexus", projectName: "Egregore Nexus", agentCount: 3, ticketCount: 6, totals: totalsOf({ inT: 0.52e6, outT: 0.24e6, cr: 7.04e6, cw: 0.3e6, req: 1298, act: 410, cost: 41.3 }, k) },
      { projectId: "p_nerve", projectName: "Nerve Center", agentCount: 1, ticketCount: 2, totals: totalsOf({ inT: 0.19e6, outT: 0.09e6, cr: 2.6e6, cw: 0.12e6, req: 518, act: 150, cost: 23.3 }, k) },
      { projectId: "unattributed", projectName: "Unattributed", agentCount: 4, ticketCount: 0, totals: totalsOf({ inT: 0.38e6, outT: 0.17e6, cr: 5.2e6, cw: 0.25e6, req: 722, act: 360, cost: 60.1 }, k) },
    ],
    byRole: [
      { role: "Builder", agentCount: 4, totals: totalsOf({ inT: 2.03e6, outT: 0.92e6, cr: 27.6e6, cw: 1.17e6, req: 4800, act: 1730, cost: 276.6 }, k) },
      { role: "Project manager", agentCount: 1, totals: totalsOf(AGENTS[2], k) },
      { role: "Reviewer", agentCount: 2, totals: totalsOf({ inT: 0.58e6, outT: 0.2e6, cr: 7.6e6, cw: 0.27e6, req: 1094, act: 430, cost: 64.9 }, k) },
    ],
    byTicket: [
      ticketRow("T-1626", "Per-agent and per-ticket analytics from proxy usage", ["journalist", "smith", "Orator"], "in_progress", 0, 0, { inT: 0.44e6, outT: 0.2e6, cr: 5.9e6, cw: 0.26e6, req: 980, act: 470, cost: 58.1 }, k),
      ticketRow("T-1580", "Load gallery images at full size before the thumbnail reader", ["Orator", "smith"], "done", 2, 1, { inT: 0.25e6, outT: 0.11e6, cr: 3.4e6, cw: 0.14e6, req: 560, act: 250, cost: 34.2 }, k),
      ticketRow("T-1544", "Event bus push lanes and polling removal", ["journalist", "proctor"], "in_review", 1, 0, { inT: 0.2e6, outT: 0.09e6, cr: 2.7e6, cw: 0.11e6, req: 470, act: 205, cost: 21.7 }, k),
      ticketRow("T-1561", "Mock-ups pane compares versions", ["Clerk", "smith"], "done", 0, 1, { inT: 0.15e6, outT: 0.07e6, cr: 2.09e6, cw: 0.09e6, req: 350, act: 160, cost: 16.9 }, k),
    ],
    byEpisode: [
      episodeRow("ep_8f2a4c1e", "a_journalist", "journalist", 38, { inT: 0.14e6, outT: 0.06e6, cr: 1.92e6, cw: 0.08e6, req: 330, act: 140, cost: 19.8 }, k),
      episodeRow("ep_31bd9a07", "a_orator", "Orator", 31, { inT: 0.12e6, outT: 0.05e6, cr: 1.66e6, cw: 0.07e6, req: 290, act: 120, cost: 16.4 }, k),
      episodeRow("ep_77c02d55", "a_proctor", "proctor", 19, { inT: 0.07e6, outT: 0.03e6, cr: 0.96e6, cw: 0.04e6, req: 160, act: 75, cost: null }, k),
      episodeRow("ep_0e5961f2", "a_clerk", "Clerk", 14, { inT: 0.06e6, outT: 0.03e6, cr: 0.78e6, cw: 0.03e6, req: 130, act: 58, cost: 6.2 }, k),
    ],
    reviewRounds: {
      ticketsWithReviews: 9,
      totalReviewRounds: 18,
      heldRounds: 6,
      passedRounds: 12,
      reviewRequests: Math.round(1410 * k),
      reviewTokens: Math.round(9.4e6 * k),
      reviewCostUsd: Math.round(74.5 * k * 100) / 100,
      reviewActiveTimeMs: Math.round(520 * k) * MIN,
    },
    budgets: BUDGETS,
    alerts: [
      { budgetId: "b1", label: "Lens UI", scopeKind: "team", scopeId: "Lens UI", period: "weekly", severity: "exceeded", spentUsd: 135, limitUsd: 120, utilizationPct: 112.5, message: "Lens UI exceeded its weekly budget" },
      { budgetId: "b2", label: "smith", scopeKind: "agent", scopeId: "a_smith", period: "daily", severity: "warning", spentUsd: 21.8, limitUsd: 25, utilizationPct: 87.2, message: "smith reached the daily alert line" },
    ],
    sources: src,
  };
}

function ticketRow(ref: string, title: string, agents: string[], status: string, held: number, passed: number, seed: Seed, k: number) {
  return {
    ticketRef: ref,
    ticketId: ref.toLowerCase(),
    title,
    projectId: "p_lens",
    projectName: "Egregore Lens",
    status,
    firstStartedAtMs: dayStart(5),
    completedAtMs: status === "done" ? dayStart(1) : null,
    reviewRounds: held + passed,
    heldRounds: held,
    passedRounds: passed,
    agents: agents.map((name) => {
      const a = AGENTS.find((x) => x.name === name)!;
      return { agentId: a.id, agentName: a.name, role: a.role, models: a.models.map((m) => m[0]), reviewVerdicts: 0, totals: totalsOf(seed, k / agents.length) };
    }),
    totals: totalsOf(seed, k),
  };
}

function episodeRow(id: string, agentId: string, agentName: string, turns: number, seed: Seed, k: number) {
  return { episodeId: id, agentId, agentName, ticketRef: null, projectId: "p_lens", turnCount: turns, startedAtMs: dayStart(2), endedAtMs: dayStart(1), totals: totalsOf(seed, k) };
}

const DAY_INTEGRATOR: Seed = { inT: 96e3, outT: 44e3, cr: 1.52e6, cw: 61e3, req: 212, act: 94, cost: 14.1 };
const DAY_RESEARCHER: Seed = { inT: 31e3, outT: 12e3, cr: 96e3, cw: 5e3, req: 41, act: 17, cost: null };

export function fixtureAgentUsage(agentId: string, window: AnalyticsWindow, opts: FixtureOptions = {}): AnalyticsAgentUsageResult {
  const a = AGENTS.find((x) => x.id === agentId || x.name === agentId) ?? AGENTS[1];
  const day = window === "24h";
  const seed = day ? (a.cost == null ? DAY_RESEARCHER : DAY_INTEGRATOR) : a;
  const k = day ? 1 : FACTOR[window];
  const t = opts.empty || opts.proxyMissing ? totalsOf(ZERO, 1, null) : totalsOf(seed, k, 4400);
  const series = seriesFor(opts.empty || opts.proxyMissing ? ZERO : seed, window, a.spark.map((v) => v + 0.5));
  if (day) {
    // agent_usage's 24h series is hourly; scale to the day seed.
    const s = series.reduce((x, b) => x + b.totalTokens, 0) || 1;
    series.forEach((b) => (b.totalTokens = Math.round((b.totalTokens / s) * t.totalTokens)));
  }
  return {
    agentId: a.id,
    agentName: a.name,
    role: a.role,
    projectIds: [a.project],
    window,
    totals: t,
    dayTotals: totalsOf(seed, day ? 1 : 0.15),
    series,
    byModel: opts.empty ? [] : modelRows(k, { ...a, ...seed, models: a.models } as AgentSeed),
    byTicket: [],
    budgets: BUDGETS.filter((b) => b.scopeId === a.id),
    alerts: [],
    sources: sources({ nexusLogsDbAvailable: !opts.proxyMissing }),
  };
}

export function fixtureTicketUsage(): AnalyticsTicketUsageResult {
  const agent = (name: string, role: string, seed: Seed, verdicts: number, models: string[]) => {
    const a = AGENTS.find((x) => x.name === name)!;
    return { agentId: a.id, agentName: name, role, models, reviewVerdicts: verdicts, totals: totalsOf(seed) };
  };
  return {
    ticketRef: "T-1626",
    ticketId: "t-1626",
    title: "Per-agent and per-ticket analytics from proxy usage",
    projectId: "p_lens",
    projectName: "Egregore Lens",
    status: "done",
    firstStartedAtMs: dayStart(5),
    completedAtMs: dayStart(0),
    reviewRounds: 2,
    heldRounds: 1,
    passedRounds: 1,
    reviewTimeline: [
      { roundNumber: 2, verdict: "passed", author: "smith", atMs: dayStart(0) },
      { roundNumber: 1, verdict: "held", author: "smith", atMs: dayStart(2) },
    ],
    totals: totalsOf({ inT: 0.44e6, outT: 0.2e6, cr: 5.9e6, cw: 0.26e6, req: 980, act: 470, cost: 58.1 }),
    agents: [
      agent("journalist", "Builder", { inT: 0.27e6, outT: 0.12e6, cr: 3.55e6, cw: 0.16e6, req: 590, act: 286, cost: 39.2 }, 0, ["claude-opus-4-8", "gpt-5.5"]),
      agent("smith", "Reviewer", { inT: 0.12e6, outT: 0.06e6, cr: 1.65e6, cw: 0.07e6, req: 270, act: 118, cost: 12.6 }, 2, ["gpt-5.5", "claude-sonnet-4-6"]),
      agent("Orator", "UI builder", { inT: 0.05e6, outT: 0.02e6, cr: 0.7e6, cw: 0.03e6, req: 120, act: 66, cost: 6.3 }, 0, ["claude-opus-4-8"]),
    ],
    byModel: [],
    episodes: [],
    sources: sources(),
  };
}

const LOG_BASE: Array<[string, string, number, number, number, number, number, number | null, number | null]> = [
  ["Orator", "claude-opus-4-8", 18412, 912, 212880, 0, 4200, 200, 0.62],
  ["journalist", "claude-opus-4-8", 9120, 2410, 188004, 6120, 7900, 200, 0.73],
  ["smith", "gpt-5.5", 22310, 604, 96112, 0, 3100, 200, 0.17],
  ["proctor", "qwen3-coder", 4210, 388, 0, 0, 1200, 200, null],
  ["translator", "claude-opus-4-8", 6020, 310, 141220, 0, 2800, 200, 0.33],
  ["Clerk", "gemini-3-pro", 15004, 1820, 62110, 0, 5500, 429, 0],
  ["moderator", "claude-sonnet-4-6", 3310, 2240, 48802, 2410, 6000, 200, 0.07],
  ["journalist", "gpt-5.5", 11800, 1060, 0, 0, 9400, 529, 0],
];

const HEX = ["7f3a9c21", "61b0e7d4", "0c9e14aa", "a52d7710", "33f812ce", "be71093f", "19ac40e2", "d4002b9a"];

export function fixtureRequestLog(args: AnalyticsRequestLogArgs = {}, opts: FixtureOptions = {}): AnalyticsRequestLogResult {
  const total = opts.logRows ?? 60;
  const now = new Date();
  now.setHours(16, 4, 12, 0);
  const rows: RequestLogRow[] = Array.from({ length: total }, (_, i) => {
    const b = LOG_BASE[i % LOG_BASE.length];
    const a = AGENTS.find((x) => x.name === b[0])!;
    return {
      id: `req_${HEX[i % HEX.length].slice(0, 6)}${String(i).padStart(2, "0")}`,
      tsMs: now.getTime() - i * 14_000,
      agentId: a.id,
      agentName: a.name,
      sessionId: `s_${HEX[(i + 3) % HEX.length].slice(0, 6)}`,
      provider: null,
      harness: "claude-code",
      accountRef: null,
      model: b[1],
      status: b[7],
      latencyMs: b[6],
      inputTokens: b[2],
      outputTokens: b[3],
      cacheReadTokens: b[4],
      cacheCreationTokens: b[5],
      totalTokens: b[2] + b[3] + b[4] + b[5],
      costUsd: b[8],
      ticketRef: null,
      projectId: a.project,
      role: a.role,
      episodeId: null,
      inReviewRound: false,
      attributionSource: "board_interval" as const,
    };
  }).filter(
    (r) =>
      (!args.agentId || r.agentId === args.agentId) &&
      (!args.model || r.model === args.model) &&
      (!args.statusClass || args.statusClass === "all" || (args.statusClass === "ok") === (r.status != null && r.status < 400)),
  );
  const offset = args.offset ?? 0;
  const limit = args.limit ?? 50;
  const page = rows.slice(offset, offset + limit);
  return { rows: page, totalCount: rows.length, hasMore: offset + limit < rows.length, sources: sources({ nexusLogsDbAvailable: !opts.proxyMissing }) };
}

export function fixtureConfig(): AnalyticsConfigResult {
  const config: AnalyticsConfig = {
    version: 1,
    currency: "USD",
    activeTurnIdleGapMs: 300000,
    intraTurnCallGapMs: 120000,
    modelPriceOverrides: {},
    budgets: [
      { id: "b1", label: "Lens UI", scopeKind: "team", scopeId: "Lens UI", period: "weekly", limitUsd: 120, warnAtPct: 80, enabled: true },
      { id: "b2", label: "smith", scopeKind: "agent", scopeId: "a_smith", period: "daily", limitUsd: 25, warnAtPct: 80, enabled: true },
      { id: "b3", label: "Egregore Lens", scopeKind: "project", scopeId: "p_lens", period: "weekly", limitUsd: 500, warnAtPct: 80, enabled: true },
    ],
  };
  return {
    config,
    configPath: "~/.egregore/lens/analytics.json",
    builtinModelPrices: {
      "claude-opus-4-8": { inputPerMillionUsd: 15, outputPerMillionUsd: 75, cacheReadPerMillionUsd: 1.5, cacheCreationPerMillionUsd: 18.75, source: "builtin" },
      "gpt-5.5": { inputPerMillionUsd: 5, outputPerMillionUsd: 20, cacheReadPerMillionUsd: 0.5, cacheCreationPerMillionUsd: 0, source: "builtin" },
      "gemini-3-pro": { inputPerMillionUsd: 2.5, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.25, cacheCreationPerMillionUsd: 0, source: "builtin" },
    },
  };
}

/** A whole analytics runtime over the fixtures. */
export function createFixtureAnalytics(opts: FixtureOptions = {}): LensAnalyticsRuntime {
  const wait = <T,>(value: () => T): Promise<T> => (opts.pending ? new Promise<T>(() => {}) : Promise.resolve().then(value));
  let config = fixtureConfig();
  return {
    summary: (args = {}) => wait(() => fixtureSummary(args, opts)),
    agentUsage: (args) => wait(() => fixtureAgentUsage(args.agentId ?? "a_orator", args.window ?? "7d", opts)),
    ticketUsage: () =>
      wait(() =>
        opts.empty || opts.proxyMissing
          ? { ...fixtureTicketUsage(), totals: totalsOf(ZERO), agents: [], reviewTimeline: [], sources: sources({ nexusLogsDbAvailable: !opts.proxyMissing }) }
          : fixtureTicketUsage(),
      ),
    requestLog: (args = {}) => wait(() => fixtureRequestLog(args, opts)),
    getConfig: () => wait(() => config),
    setConfig: (next) =>
      wait(() => {
        config = { ...config, config: next };
        return config;
      }),
  };
}
