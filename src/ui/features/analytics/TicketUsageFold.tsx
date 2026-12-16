import "./analytics.css";
import { useMemo, type CSSProperties } from "react";
import type { AnalyticsTicketUsageResult, LensAnalyticsRuntime } from "@/runtime";
import { activeTimeValue, formatDuration, formatTokens, formatUsd } from "./analyticsFormat";
import { SERIES_COLORS } from "./charts";
import { LinkButton, StatusPill } from "./parts";
import { localTimezone, useAnalyticsApi, useAnalyticsQuery } from "./useAnalytics";
import { openAnalytics } from "./analyticsLink";

const AGENT_COLORS = [SERIES_COLORS[0], SERIES_COLORS[1], SERIES_COLORS[2], SERIES_COLORS[3], SERIES_COLORS[4]];

/**
 * Ticket details · Usage fold (T-1632): tokens, estimated cost, active turn
 * time, review rounds and the per-agent split from first start to done,
 * from `analytics.ticket_usage`. Project roles may show here; the ticket
 * number never does.
 */
export function TicketUsageFold({
  ticketRef,
  ticketTitle,
  api: apiOverride,
  defaultOpen = true,
}: {
  ticketRef: string;
  ticketTitle?: string;
  api?: LensAnalyticsRuntime | null;
  defaultOpen?: boolean;
}) {
  const api = useAnalyticsApi(apiOverride);
  const timezone = useMemo(localTimezone, []);
  const usage = useAnalyticsQuery(api, ticketRef, (a) => a.ticketUsage({ ticketRef, timezone }));
  if (!api) return null;
  const data = usage.data;
  return (
    <details className="ticket-usage lens-an-ticket" open={defaultOpen} data-testid="ticket-usage-fold">
      <summary>
        Usage{" "}
        {data && data.totals.requests > 0 ? <span className="lens-an-count">{formatTokens(data.totals.totalTokens)}</span> : null}
      </summary>
      {!data ? (
        usage.status === "error" ? (
          <p role="alert">Couldn't read usage. {usage.error}</p>
        ) : (
          <p role="status">Reading usage…</p>
        )
      ) : !data.sources.nexusLogsDbAvailable ? (
        <p role="status">Proxy log unavailable. Lens can't read Nexus Proxy usage for this ticket.</p>
      ) : data.totals.requests === 0 ? (
        <p role="status">No proxy usage recorded on this ticket yet.</p>
      ) : (
        <TicketUsageBody data={data} ticketTitle={ticketTitle} />
      )}
    </details>
  );
}

function TicketUsageBody({ data, ticketTitle }: { data: AnalyticsTicketUsageResult; ticketTitle?: string }) {
  const t = data.totals;
  const agents = data.agents;
  const activeTotal = agents.reduce((s, a) => s + a.totals.activeTimeMs, 0);
  const rounds = [...data.reviewTimeline].sort((a, b) => a.roundNumber - b.roundNumber);
  return (
    <div className="lens-an-tu">
      <div className="lens-an-tu-figs">
        <div data-testid="tu-tokens">
          <small>Tokens</small>
          <b>{formatTokens(t.totalTokens)}</b>
        </div>
        <div data-testid="tu-cost">
          <small>Est. cost</small>
          <b>{formatUsd(t.costUsd)}</b>
        </div>
        <div data-testid="tu-active">
          <small>Active turn time</small>
          <b>{activeTimeValue(t)}</b>
        </div>
        <div data-testid="tu-rounds">
          <small>Review rounds</small>
          <b>{data.reviewRounds}</b>
          {data.heldRounds ? <span className="lens-an-muted"> {data.heldRounds} held</span> : null}
        </div>
      </div>
      {activeTotal > 0 ? (
        <div className="lens-an-tu-strip">
          <div className="lens-an-tu-bar" aria-label="Active time by agent" role="img">
            {agents.map((a, i) =>
              a.totals.activeTimeMs > 0 ? (
                <i
                  key={a.agentId}
                  title={`${a.agentName} · ${formatDuration(a.totals.activeTimeMs)}`}
                  style={{ flex: `${a.totals.activeTimeMs} 1 0`, background: AGENT_COLORS[i % AGENT_COLORS.length] }}
                />
              ) : null,
            )}
          </div>
          <div className="lens-an-tu-ends">
            <span>Active time by agent</span>
            <span className="lens-an-num">{formatDuration(activeTotal)}</span>
          </div>
        </div>
      ) : null}
      {rounds.length ? (
        <div className="lens-an-tu-rounds">
          {rounds.map((r) => (
            <StatusPill key={r.roundNumber} tone={r.verdict === "held" ? "warn" : r.verdict === "passed" ? "good" : "none"}>
              Round {r.roundNumber} · {r.verdict === "held" ? "Held" : r.verdict === "passed" ? "Passed" : "In review"}
            </StatusPill>
          ))}
        </div>
      ) : null}
      <div className="lens-an-tu-agents">
        {agents.map((a, i) => (
          <div
            className="lens-an-tu-agent"
            key={a.agentId}
            style={{ "--an-key": AGENT_COLORS[i % AGENT_COLORS.length] } as CSSProperties}
            title={`${a.agentName} · ${formatTokens(a.totals.totalTokens)} tokens · ${formatDuration(a.totals.activeTimeMs)} active · ${formatUsd(a.totals.costUsd)}`}
            data-testid="tu-agent"
          >
            <div className="lens-an-tu-who">
              <span>{a.agentName}</span>
              {a.role ? <small>{a.role}</small> : null}
            </div>
            <span className="lens-an-num lens-an-tu-v">
              {formatTokens(a.totals.totalTokens)} · {activeTimeValue(a.totals)}
            </span>
            <span className="lens-an-num lens-an-tu-c">{formatUsd(a.totals.costUsd)}</span>
            <div className="lens-an-tu-sub">
              {a.reviewVerdicts > 0
                ? `${a.reviewVerdicts} review ${a.reviewVerdicts === 1 ? "verdict" : "verdicts"}`
                : `${a.models.length} ${a.models.length === 1 ? "model" : "models"}`}
            </div>
          </div>
        ))}
      </div>
      <LinkButton
        onClick={() =>
          openAnalytics({ tab: "overview", ticketRef: data.ticketRef, ticketTitle: ticketTitle || data.title || undefined })
        }
      >
        View in analytics
      </LinkButton>
    </div>
  );
}
