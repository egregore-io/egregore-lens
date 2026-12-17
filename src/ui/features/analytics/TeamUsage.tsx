import "./analytics.css";
import { useMemo } from "react";
import { ChevronRight } from "lucide-react";
import type { AgentBreakdownRow, LensAnalyticsRuntime } from "@/runtime";
import { formatDuration, formatTokens } from "./analyticsFormat";
import { Sparkline } from "./charts";
import { localTimezone, useAnalyticsApi, useAnalyticsQuery } from "./useAnalytics";
import { openAnalytics } from "./analyticsLink";

/** One linked agent's 7-day usage on this project (dailyTokens / dailyActiveTimeMs, oldest to today). */
export type TeamAgentUsage = {
  tokens: number;
  activeTimeMs: number;
  dailyTokens: number[];
  dailyActiveTimeMs: number[];
};

export type TeamUsage = {
  /** Look up by link target id first, then by display name. */
  forAgent: (agentId: string | null | undefined, name: string | null | undefined) => TeamAgentUsage | null;
  available: boolean;
};

const NONE: TeamUsage = { forAgent: () => null, available: false };

export function teamUsageFrom(rows: AgentBreakdownRow[]): TeamUsage {
  const byId = new Map<string, TeamAgentUsage>();
  const byName = new Map<string, TeamAgentUsage>();
  for (const row of rows) {
    const usage: TeamAgentUsage = {
      tokens: row.totals.totalTokens,
      activeTimeMs: row.totals.activeTimeMs,
      dailyTokens: row.dailyTokens,
      dailyActiveTimeMs: row.dailyActiveTimeMs,
    };
    byId.set(row.agentId.toLowerCase(), usage);
    byName.set(row.agentName.toLowerCase(), usage);
  }
  const zero: TeamAgentUsage = { tokens: 0, activeTimeMs: 0, dailyTokens: [], dailyActiveTimeMs: [] };
  return {
    available: true,
    forAgent: (agentId, name) =>
      (agentId ? byId.get(agentId.toLowerCase()) : undefined) ??
      (name ? byName.get(name.toLowerCase()) : undefined) ??
      zero,
  };
}

/** 7-day per-agent usage on one project, read once for the whole team list. */
export function useProjectTeamUsage(projectId: string | null | undefined, api?: LensAnalyticsRuntime | null): TeamUsage {
  const resolved = useAnalyticsApi(api);
  const timezone = useMemo(localTimezone, []);
  const args = { window: "7d" as const, timezone, projectId: projectId ?? null };
  const summary = useAnalyticsQuery(projectId ? resolved : null, "summary:" + JSON.stringify(args), (a) => a.summary(args));
  const rows = summary.data?.byAgent;
  const hasUsageSource = Boolean(
    summary.data?.sources.nexusLogsDbAvailable || summary.data?.sources.harnessUsageAvailable,
  );
  return useMemo(() => (rows && hasUsageSource ? teamUsageFrom(rows) : NONE), [rows, hasUsageSource]);
}

/** "7d tokens · active  Usage >" above the team list. */
export function TeamUsageHead({ projectId, projectName }: { projectId: string; projectName?: string }) {
  return (
    <span className="lens-an-team-head">
      <span>7d tokens · active</span>
      <button
        type="button"
        className="lens-an-link"
        onClick={() => openAnalytics({ tab: "spend", group: "Agent", projectId, projectName })}
      >
        Usage
        <ChevronRight aria-hidden="true" />
      </button>
    </span>
  );
}

/** Sparkline from dailyTokens, 7d tokens and active time for one team row. */
export function TeamUsageCells({ usage, name }: { usage: TeamAgentUsage; name: string }) {
  return (
    <span
      className="lens-an-team-use"
      title={`${name} · 7d · ${formatTokens(usage.tokens)} tokens · ${formatDuration(usage.activeTimeMs)} active`}
      data-testid="team-usage-cells"
    >
      <Sparkline values={usage.dailyTokens} width={56} height={18} label={`${name} tokens per day, last 7 days`} />
      <span className="lens-an-team-t lens-an-num">{formatTokens(usage.tokens)}</span>
      <span className="lens-an-team-a lens-an-num">{formatDuration(usage.activeTimeMs)}</span>
    </span>
  );
}
