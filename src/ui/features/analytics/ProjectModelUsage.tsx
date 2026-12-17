import "./analytics.css";
import { ChevronRight } from "lucide-react";
import type { AnalyticsWindow, LensAnalyticsRuntime } from "@/runtime";
import { bucketDayLabel, bucketLongLabel, formatCount, formatHours, formatTokens, formatUsdShort } from "./analyticsFormat";
import { SERIES_COLORS } from "./charts";
import { StatusPill } from "./parts";
import { useAnalyticsApi, useAnalyticsQuery } from "./useAnalytics";
import { openAnalytics } from "./analyticsLink";

const AGENT_BAR_COLORS = [SERIES_COLORS[0], SERIES_COLORS[2], SERIES_COLORS[3], SERIES_COLORS[1]];

/**
 * Project Statistics · Model usage · Nexus Proxy (T-1632): requests, tokens,
 * estimated cost and active time attributed to this project over the
 * statistics period, from `analytics.summary({projectId})`. Usage with no
 * project link stays out of these totals.
 */
export function ProjectModelUsage({
  projectId,
  projectName,
  days,
  timezone,
  api: apiOverride,
  onSources,
}: {
  projectId: string;
  projectName: string;
  days: 7 | 14;
  timezone: string;
  api?: LensAnalyticsRuntime | null;
  onSources?: () => void;
}) {
  const api = useAnalyticsApi(apiOverride);
  const window: AnalyticsWindow = days === 14 ? "14d" : "7d";
  const args = { window, timezone, projectId };
  const summary = useAnalyticsQuery(api, "summary:" + JSON.stringify(args), (a) => a.summary(args));
  const data = summary.data;
  const t = data?.totals;
  const hasUsageSource = Boolean(data?.sources.nexusLogsDbAvailable || data?.sources.harnessUsageAvailable);
  const blank = !data || !t || t.requests === 0 || !hasUsageSource;
  const series = data?.series ?? [];
  const peak = Math.max(1, ...series.map((b) => b.totalTokens));
  const agents = (data?.byAgent ?? []).filter((a) => a.totals.totalTokens > 0).slice(0, 4);
  const agentPeak = Math.max(1, ...agents.map((a) => a.totals.totalTokens));
  return (
    <aside className="proxy" aria-label="Model usage" data-testid="project-model-usage">
      <div className="row">
        <h2>Model usage</h2>
        <span className="tag">Nexus Proxy</span>
      </div>
      <div className="figures lens-an-figures4">
        {[
          ["Requests", t && !blank ? formatCount(t.requests) : "—"],
          ["Tokens", t && !blank ? formatTokens(t.totalTokens) : "—"],
          ["Est. cost", t && !blank ? formatUsdShort(t.costUsd) : "—"],
          ["Active", t && !blank ? (t.activeTimeSource === "none" ? "—" : formatHours(t.activeTimeMs)) : "—"],
        ].map(([label, value]) => (
          <div key={label}>
            <small>{label}</small>
            <strong>{value}</strong>
          </div>
        ))}
      </div>
      {!api ? (
        <p>Usage needs the desktop app's analytics engine.</p>
      ) : !data ? (
        summary.status === "error" ? (
          <p role="alert">
            Couldn't read usage. <button className="link" onClick={summary.reload}>Retry</button>
          </p>
        ) : (
          <p role="status">Reading Nexus Proxy usage…</p>
        )
      ) : !hasUsageSource ? (
        <p role="status">Proxy log unavailable. Lens can't read the Nexus Proxy request log on this machine.</p>
      ) : t && t.requests === 0 ? (
        <p role="status">No proxy requests attributed to {projectName} in this period.</p>
      ) : (
        <div className="lens-an-proxy-split">
          <div>
            <div className="lens-an-mini" role="img" aria-label="Tokens per day">
              {series.map((b, i) => (
                <i
                  key={b.bucketStartMs}
                  data-partial={i === series.length - 1 ? "true" : undefined}
                  title={`${bucketLongLabel(b.bucketStartMs, false)}${i === series.length - 1 ? " · today, partial" : ""} · ${formatTokens(b.totalTokens)} tokens`}
                  style={{ height: `${Math.max(2, (100 * b.totalTokens) / peak)}%` }}
                />
              ))}
            </div>
            <div className="lens-an-mini-days" aria-hidden="true">
              {series.map((b) => (
                <small key={b.bucketStartMs}>{days === 7 ? bucketDayLabel(b.bucketStartMs) : new Date(b.bucketStartMs).getDate()}</small>
              ))}
            </div>
          </div>
          <div>
            {agents.map((a, i) => (
              <div className="entry lens-an-proxy-agent" key={a.agentId} title={`${a.agentName} · ${formatTokens(a.totals.totalTokens)} tokens on this project`}>
                <span className="name">{a.agentName}</span>
                <span className="track">
                  <i style={{ width: `${(100 * a.totals.totalTokens) / agentPeak}%`, background: AGENT_BAR_COLORS[i] }} />
                </span>
                <small className="lens-an-num">{formatTokens(a.totals.totalTokens)}</small>
              </div>
            ))}
          </div>
        </div>
      )}
      {api ? (
        <p className="lens-an-unattr">
          <StatusPill tone="none">Unattributed usage</StatusPill>
          <span>excluded from project totals</span>
        </p>
      ) : null}
      <div className="lens-an-proxy-links">
        {api ? (
          <button className="link" onClick={() => openAnalytics({ tab: "overview", projectId, projectName })}>
            Open in analytics <ChevronRight aria-hidden="true" size={15} />
          </button>
        ) : null}
        {onSources ? (
          <button className="link lens-an-quiet-link" onClick={onSources}>
            What the proxy measures
          </button>
        ) : null}
      </div>
    </aside>
  );
}
