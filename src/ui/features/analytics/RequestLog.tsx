import { formatSupportDetails, humanAgentName } from "@/lib/humanLabels";
import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Lock } from "lucide-react";
import type {
  AnalyticsRequestLogArgs,
  AnalyticsSummaryResult,
  AnalyticsWindow,
  LensAnalyticsRuntime,
  RequestLogRow,
  RequestStatusClass,
} from "@/runtime";
import { Select } from "@/ui/design/primitives";
import { formatTokens, formatUsd } from "./analyticsFormat";
import { useAnalyticsQuery } from "./useAnalytics";

export const REQUEST_LOG_PAGE = 25;

/**
 * The body-free request log: counts, ids and timing per proxied request,
 * paged from `analytics.request_log` (never prompt or response text).
 */
export function RequestLog({
  api,
  window,
  timezone,
  filter,
  summary,
  epoch,
}: {
  api: LensAnalyticsRuntime;
  window: AnalyticsWindow;
  timezone: string;
  filter: { agentId?: string; projectId?: string };
  summary: AnalyticsSummaryResult | null;
  epoch: number;
}) {
  const [agentId, setAgentId] = useState(filter.agentId ?? "");
  const [model, setModel] = useState("");
  const [statusClass, setStatusClass] = useState<RequestStatusClass>("all");
  // Paging belongs to one window and one project/ticket scope: a new scope
  // starts again from the newest page (never an out-of-range page).
  const scopeKey = JSON.stringify([window, filter.projectId ?? null]);
  const [paging, setPaging] = useState({ key: scopeKey, offset: 0 });
  const offset = paging.key === scopeKey ? paging.offset : 0;
  const setOffset = (next: number) => setPaging({ key: scopeKey, offset: next });
  useEffect(() => {
    setAgentId(filter.agentId ?? "");
    setOffset(0);
  }, [filter.agentId]);

  const args: AnalyticsRequestLogArgs = useMemo(
    () => ({
      window,
      timezone,
      agentId: agentId || null,
      model: model || null,
      projectId: filter.projectId ?? null,
      ticketRef: null,
      statusClass,
      limit: REQUEST_LOG_PAGE,
      offset,
    }),
    [window, timezone, agentId, model, filter.projectId, statusClass, offset],
  );
  const logCacheKey = "requestLog:" + JSON.stringify(args);
  const log = useAnalyticsQuery(api, logCacheKey + "#" + epoch, (a) => a.requestLog(args), {
    cacheKey: logCacheKey,
  });
  const agents = summary?.byAgent ?? [];
  const models = summary?.byModel ?? [];
  const data = log.data;
  const rows = data?.rows ?? [];
  const total = data?.totalCount ?? 0;

  return (
    <>
      <div className="lens-an-log-filters">
        <Select
                    data-chevron="native"
          aria-label="Agent"
          value={agentId}
          onChange={(e) => {
            setAgentId(e.target.value);
            setOffset(0);
          }}
        >
          <option value="">All agents</option>
          {agentId && !agents.some((a) => a.agentId === agentId) ? <option value={agentId}>{humanAgentName(null, agentId)}</option> : null}
          {agents.map((a) => (
            <option key={a.agentId} value={a.agentId}>
              {a.agentName}
            </option>
          ))}
        </Select>
        <Select
                    data-chevron="native"
          aria-label="Model"
          value={model}
          onChange={(e) => {
            setModel(e.target.value);
            setOffset(0);
          }}
        >
          <option value="">All models</option>
          {models.map((m) => (
            <option key={m.model} value={m.model}>
              {m.model}
            </option>
          ))}
        </Select>
        <Select
                    data-chevron="native"
          aria-label="Status"
          value={statusClass}
          onChange={(e) => {
            setStatusClass(e.target.value as RequestStatusClass);
            setOffset(0);
          }}
        >
          <option value="all">Any status</option>
          <option value="ok">OK</option>
          <option value="error">Error</option>
        </Select>
        <span className="lens-an-chip lens-an-chip-static" title="The log keeps token counts and ids, never request or response text">
          <Lock aria-hidden="true" />
          Counts and ids only
        </span>
      </div>
      <section className="lens-an-panel lens-an-log" aria-label="Request log">
        <div className="lens-an-log-head" aria-hidden="true">
          <span>Time</span>
          <span>Agent</span>
          <span>Model</span>
          <span className="lens-an-r">In</span>
          <span className="lens-an-r">Out</span>
          <span className="lens-an-r">Cache r</span>
          <span className="lens-an-r">Cache w</span>
          <span>Status</span>
          <span className="lens-an-r">Cost</span>
          <span>Request</span>
        </div>
        {log.status === "error" && !data ? (
          <p className="lens-an-log-note" role="alert">
            Couldn't read the request log. {log.error}
          </p>
        ) : !data ? (
          <p className="lens-an-log-note" role="status">
            Reading requests…
          </p>
        ) : !data.sources.nexusLogsDbAvailable && !data.sources.harnessUsageAvailable ? (
          <p className="lens-an-log-note" role="status">
            Proxy log unavailable. Lens can't read the Nexus Proxy request log.
          </p>
        ) : rows.length === 0 ? (
          <p className="lens-an-log-note" role="status">
            No matching requests
          </p>
        ) : (
          rows.map((row) => <LogRow key={row.id} row={row} />)
        )}
        <div className="lens-an-log-foot">
          <span className="lens-an-num" data-testid="an-log-range">
            {rows.length ? `${offset + 1}–${offset + rows.length} of ${total.toLocaleString("en-US")}` : ""}
          </span>
          {log.status === "loading" && data ? (
            <span className="lens-an-updating" role="status" aria-live="polite" data-testid="an-log-updating">
              Updating…
            </span>
          ) : null}
          {offset > 0 ? (
            <button
              type="button"
              className="lens-an-link"
              onClick={() => setOffset(Math.max(0, offset - REQUEST_LOG_PAGE))}
              disabled={log.status === "loading"}
            >
              Newer <ArrowUp aria-hidden="true" />
            </button>
          ) : null}
          {data?.hasMore ? (
            <button
              type="button"
              className="lens-an-link"
              onClick={() => setOffset(offset + REQUEST_LOG_PAGE)}
              disabled={log.status === "loading"}
            >
              Older <ArrowDown aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </section>
    </>
  );
}

function statusTone(status: number | null): "good" | "warn" | "bad" | "none" {
  if (status == null) return "none";
  if (status >= 200 && status < 300) return "good";
  if (status === 429) return "warn";
  return "bad";
}

function LogRow({ row }: { row: RequestLogRow }) {
  const time = new Date(row.tsMs).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const detail = [
    row.sessionId ? `session ${row.sessionId}` : null,
    row.latencyMs != null ? `latency ${(row.latencyMs / 1000).toFixed(1)}s` : null,
    row.harness,
    row.source === "harness" ? "source harness" : null,
    row.inReviewRound ? "review round" : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="lens-an-log-row" title={detail || undefined} data-testid="an-log-row">
      <span className="lens-an-log-t lens-an-num">{time}</span>
      <span className="lens-an-log-a">{row.agentName}</span>
      <span className="lens-an-log-mo">{row.model ?? "—"}</span>
      <span className="lens-an-r lens-an-x">{formatTokens(row.inputTokens)}</span>
      <span className="lens-an-r lens-an-x">{formatTokens(row.outputTokens)}</span>
      <span className="lens-an-r lens-an-x">{formatTokens(row.cacheReadTokens)}</span>
      <span className="lens-an-r lens-an-x">{formatTokens(row.cacheCreationTokens)}</span>
      <span className="lens-an-log-s">
        <span className="lens-an-dot" data-tone={statusTone(row.status)} />
        {row.status ?? "—"}
      </span>
      <span className="lens-an-r lens-an-log-c">{formatUsd(row.costUsd)}</span>
      <span className="lens-an-log-id lens-an-x">
        <button
          type="button"
          className="lens-button lens-button-ghost lens-button-xs"
          onClick={() => {
            const details = formatSupportDetails([
              ["Request ID", row.id],
              ["Agent", row.agentName],
              ["Model", row.model],
            ]);
            if (details) void navigator.clipboard?.writeText?.(details);
          }}
        >
          Copy
        </button>
      </span>
      <span className="lens-an-log-m lens-an-num">
        {formatTokens(row.inputTokens)} in · {formatTokens(row.outputTokens)} out ·{" "}
        {formatTokens(row.cacheReadTokens + row.cacheCreationTokens)} cache
      </span>
    </div>
  );
}
