import "./analytics.css";
import { useMemo, useState, type CSSProperties } from "react";
import type { AnalyticsAgentUsageResult, AnalyticsWindow, BudgetEvaluation, LensAnalyticsRuntime } from "@/runtime";
import {
  activeTimeValue,
  formatCount,
  formatTokens,
  formatUsd,
  periodLabel,
  shares,
  budgetTone,
} from "./analyticsFormat";
import { SERIES_COLORS, Sparkline } from "./charts";
import { LinkButton, StatusPill, WindowSegmented } from "./parts";
import { localTimezone, useAnalyticsApi, useAnalyticsQuery } from "./useAnalytics";
import { openAnalytics } from "./analyticsLink";

/**
 * Per-agent usage for the Session Brief: tokens in/out/cache, active
 * time, requests, top models, estimated spend and the agent's budget, from
 * `analytics.agent_usage`. Standalone: mounting it in the brief waits for the
 * Agent Brief rebuild. No Nexus role is shown here.
 */
export function AgentUsageCard({
  agentId,
  agentName,
  api: apiOverride,
  initialWindow = "24h",
}: {
  agentId: string;
  agentName?: string;
  api?: LensAnalyticsRuntime | null;
  initialWindow?: AnalyticsWindow;
}) {
  const api = useAnalyticsApi(apiOverride);
  const [range, setRange] = useState<AnalyticsWindow>(initialWindow);
  const timezone = useMemo(localTimezone, []);
  const args = { agentId, window: range, timezone };
  const usage = useAnalyticsQuery(api, "agentUsage:" + JSON.stringify(args), (a) => a.agentUsage(args));
  if (!api) return null;
  const data = usage.data;
  return (
    <section className="lens-an-card" aria-label="Usage" data-testid="agent-usage-card">
      <div className="lens-an-card-head">
        <h3>Usage</h3>
        <WindowSegmented value={range} onChange={setRange} />
      </div>
      {!data ? (
        usage.status === "error" ? (
          <p className="lens-an-muted" role="alert">
            Couldn't read usage. {usage.error}
          </p>
        ) : (
          <div className="lens-an-card-loading" data-lens-opening-pending="" aria-busy="true">
            <div className="lens-an-sk" style={{ height: 30, width: "45%" }} />
            <div className="lens-an-sk" style={{ height: 12, width: "80%" }} />
          </div>
        )
      ) : !data.sources.nexusLogsDbAvailable && !data.sources.harnessUsageAvailable ? (
        <p className="lens-an-muted" role="status">
          Proxy log unavailable. Lens can't read Nexus Proxy usage for this agent.
        </p>
      ) : data.totals.requests === 0 ? (
        <p className="lens-an-muted" role="status">
          No proxy requests from {agentName ?? data.agentName} in this range.
        </p>
      ) : (
        <AgentUsageBody data={data} range={range} />
      )}
      {data && (data.sources.nexusLogsDbAvailable || data.sources.harnessUsageAvailable) ? (
        <div className="lens-an-card-foot">
          <CardBudget data={data} range={range} />
          <LinkButton
            onClick={() =>
              openAnalytics({ tab: "overview", agentId: data.agentId, agentName: agentName ?? data.agentName })
            }
          >
            View in analytics
          </LinkButton>
        </div>
      ) : null}
    </section>
  );
}

function AgentUsageBody({ data, range }: { data: AnalyticsAgentUsageResult; range: AnalyticsWindow }) {
  const t = data.totals;
  const models = shares(data.byModel, (m) => m.totals.totalTokens).slice(0, 3);
  return (
    <>
      <div className="lens-an-headline">
        <div>
          <small>Total tokens</small>
          <strong>{formatTokens(t.totalTokens)}</strong>
        </div>
        <div className="lens-an-headline-trend">
          <Sparkline
            values={data.series.map((b) => b.totalTokens)}
            width={114}
            height={34}
            color="var(--lens-chart-1)"
            label={`Tokens per ${range === "24h" ? "hour" : range === "90d" ? "week" : "day"}`}
          />
          <small>{range === "24h" ? "Hourly" : range === "90d" ? "Weekly" : "Daily"}</small>
        </div>
      </div>
      <div className="lens-an-cells">
        <Cell label="In" color="var(--lens-chart-1)" value={formatTokens(t.inputTokens)} />
        <Cell label="Out" color="var(--lens-chart-2)" value={formatTokens(t.outputTokens)} />
        <Cell
          label="Cache"
          color="var(--lens-chart-3)"
          value={formatTokens(t.cacheReadTokens + t.cacheCreationTokens)}
          title={`Read ${formatTokens(t.cacheReadTokens)} · Write ${formatTokens(t.cacheCreationTokens)}`}
        />
      </div>
      <div className="lens-an-cells">
        <Cell label="Active" value={activeTimeValue(t)} />
        <Cell label="Requests" value={formatCount(t.requests)} />
        <Cell
          label="Est. spend"
          value={formatUsd(t.costUsd)}
          title={t.costUsd == null ? "No price set for this agent's models" : undefined}
          testId="agent-usage-spend"
        />
      </div>
      {models.length ? (
        <div className="lens-an-models">
          {models.map(({ row, share }, i) => (
            <div className="lens-an-model-row" key={row.model}>
              <span>{row.model}</span>
              <i>
                <b style={{ width: `${share * 100}%`, background: SERIES_COLORS[i === 1 ? 2 : i === 2 ? 3 : 0] }} />
              </i>
              <span className="lens-an-num">{Math.round(share * 100)}%</span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

function Cell({
  label,
  value,
  color,
  title,
  testId,
}: {
  label: string;
  value: string;
  color?: string;
  title?: string;
  testId?: string;
}) {
  return (
    <div className="lens-an-cell" title={title} data-testid={testId}>
      <small data-key={color ? "true" : undefined} style={color ? ({ "--an-key": color } as CSSProperties) : undefined}>
        {label}
      </small>
      <b>{value}</b>
    </div>
  );
}

/** The agent's own budget for the period this range sits in. */
export function agentBudget(data: AnalyticsAgentUsageResult, range: AnalyticsWindow): BudgetEvaluation | undefined {
  const period = range === "24h" ? "daily" : "weekly";
  const own = data.budgets.filter(
    (b) =>
      b.scopeKind === "agent" &&
      [data.agentId, data.agentName].some((v) => v.toLowerCase() === b.scopeId.toLowerCase()),
  );
  return own.find((b) => b.period === period) ?? own[0];
}

function CardBudget({ data, range }: { data: AnalyticsAgentUsageResult; range: AnalyticsWindow }) {
  if (data.totals.requests > 0 && data.totals.costUsd == null) return <StatusPill tone="none">No price</StatusPill>;
  const budget = agentBudget(data, range);
  if (!budget) return <span className="lens-an-muted">Estimated cost</span>;
  return (
    <StatusPill tone={budgetTone(budget.status)}>
      {budget.status === "exceeded"
        ? `Over ${periodLabel(budget.period)}`
        : `${Math.round(budget.utilizationPct)}% of ${periodLabel(budget.period)}`}
    </StatusPill>
  );
}
