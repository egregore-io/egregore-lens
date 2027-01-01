import "./analytics.css";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import type { ContextSource } from "../context-explorer/contextSource";
import { ArrowLeftRight, FileJson2, Layers, RefreshCw, Settings, Timer, Wallet, X } from "lucide-react";
import type {
  AnalyticsSummaryResult,
  AnalyticsWindow,
  LensAnalyticsRuntime,
  TrendBucket,
  UsageTotals,
} from "@/runtime";
import { Button, IconButton } from "@/ui/design/primitives";
import {
  activeTimeNote,
  activeTimeValue,
  bucketDateLabel,
  bucketDayLabel,
  bucketLongLabel,
  bucketWeekLabel,
  bucketWeekRange,
  budgetStatusLabel,
  budgetTone,
  formatCount,
  formatTokens,
  formatUsd,
  periodLabel,
  requestSummary,
  scopeLabel,
  tokenSplit,
} from "./analyticsFormat";
import { Legend, StackedColumns, TOKEN_SERIES, type ColumnRow } from "./charts";
import {
  LinkButton,
  RankTable,
  Segmented,
  SourcesLine,
  StatusPill,
  WindowSegmented,
  type RankRow,
} from "./parts";
import { invalidateAnalyticsCache, localTimezone, useAnalyticsApi, useAnalyticsQuery } from "./useAnalytics";
import {
  normalizeAnalyticsFocus,
  onAnalyticsFocus,
  takePendingAnalyticsFocus,
  type AnalyticsFocus,
  type AnalyticsTab,
} from "./analyticsLink";
import { AnalyticsConfigEditor } from "./AnalyticsConfigEditor";
import { RequestLog } from "./RequestLog";

const TABS: Array<{ id: AnalyticsTab; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "spend", label: "Spend" },
  { id: "budgets", label: "Budgets" },
  { id: "requests", label: "Request log" },
];

// Nexus is the broker: its analytics groups by model and agent only. Usage by
// ticket, role, episode and review round is Projects analytics.
type SpendDim = "Model" | "Agent";
const SPEND_DIMS: SpendDim[] = ["Model", "Agent"];

type Filter = Pick<AnalyticsFocus, "agentId" | "agentName" | "projectId" | "projectName">;

export type { ContextSource };

/** Analytics (Proxy + All) / Egregore Context, shared by both explorer headers. */
export function ContextSourceSwitch({
  source,
  onChange,
}: {
  source: ContextSource;
  onChange: (source: ContextSource) => void;
}) {
  return (
    <Segmented
      label="Source"
      className="lens-an-source"
      value={source}
      onChange={onChange}
      options={[
        { id: "analytics" as const, label: "Analytics (Proxy + All)" },
        ...(egregoreChatEnabled ? [{ id: "egregore" as const, label: "Egregore Context" }] : []),
      ]}
    />
  );
}

export function AnalyticsChecker({
  api: apiOverride,
  onSource,
  windowMode = false,
  initialFocus,
}: {
  api?: LensAnalyticsRuntime | null;
  onSource: (source: ContextSource) => void;
  windowMode?: boolean;
  /** Fixtures and tests: the focus a deep link would carry. */
  initialFocus?: AnalyticsFocus;
}) {
  const api = useAnalyticsApi(apiOverride);
  const [first] = useState(() => (initialFocus ? normalizeAnalyticsFocus(initialFocus) : takePendingAnalyticsFocus()));
  const [tab, setTab] = useState<AnalyticsTab>(first?.tab ?? "overview");
  const [range, setRange] = useState<AnalyticsWindow>("7d");
  const [filter, setFilter] = useState<Filter>(() => focusFilter(first));
  const [spendDim, setSpendDim] = useState<SpendDim>(
    first?.group && SPEND_DIMS.includes(first.group as SpendDim) ? (first.group as SpendDim) : "Model",
  );
  const [configOpen, setConfigOpen] = useState(false);
  const [logEpoch, setLogEpoch] = useState(0);
  const tabStrip = useRef<HTMLDivElement>(null);
  // On a strip narrower than its tabs, keep the selected tab fully in view.
  useEffect(() => {
    const strip = tabStrip.current;
    const active = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!strip || !active || strip.scrollWidth <= strip.clientWidth) return;
    const left = active.offsetLeft - strip.offsetLeft;
    const right = left + active.offsetWidth;
    if (left < strip.scrollLeft) strip.scrollLeft = Math.max(0, left - 8);
    else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth + 8;
  }, [tab]);

  useEffect(
    () =>
      onAnalyticsFocus(
        (focus) => {
          setFilter(focusFilter(focus));
          if (focus.tab) setTab(focus.tab);
          if (focus.group && SPEND_DIMS.includes(focus.group as SpendDim)) setSpendDim(focus.group as SpendDim);
          setConfigOpen(false);
        },
        { consume: true },
      ),
    [],
  );

  const timezone = useMemo(localTimezone, []);
  const args = useMemo(
    () => ({
      window: range,
      timezone,
      agentId: filter.agentId ?? null,
      projectId: filter.projectId ?? null,
    }),
    [range, timezone, filter.agentId, filter.projectId],
  );
  const summaryKey = "summary:" + JSON.stringify(args);
  const summary = useAnalyticsQuery(api, summaryKey, (a) => a.summary(args));
  const refreshing = summary.status === "loading";
  const refresh = () => {
    summary.reload();
    setLogEpoch((n) => n + 1);
  };
  const showRange = tab !== "budgets" && tab !== "requests";
  const chips = filterChips(filter, (next) => setFilter(next));

  return (
    <div className="lens-an" data-window-mode={windowMode ? "true" : undefined}>
      <div className="lens-explorer-header lens-an-header">
        <FileJson2 className="lens-explorer-header-icon" />
        <div className="lens-explorer-header-title-block">
          <div className="u-truncate lens-explorer-header-title">Context Explorer{windowMode ? " Window" : ""}</div>
        </div>
        <ContextSourceSwitch source="analytics" onChange={onSource} />
        {refreshing && summary.data ? (
          <span className="lens-an-updating" role="status" aria-live="polite" data-testid="an-updating-badge">
            Updating…
          </span>
        ) : null}
        {summary.status === "error" ? (
          <span className="lens-explorer-error-badge" title={summary.error}>
            refresh failed
          </span>
        ) : null}
        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          className="lens-explorer-header-btn"
          title="Refresh analytics"
          aria-label="Refresh analytics"
          disabled={!api || refreshing}
          onClick={refresh}
        >
          <RefreshCw className={`lens-explorer-glyph-sm${refreshing ? " lens-explorer-header-spin" : ""}`} />
        </IconButton>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          className="lens-explorer-header-btn"
          title="Prices and budgets"
          aria-label="Prices and budgets"
          disabled={!api}
          onClick={() => {
            setTab("budgets");
            setConfigOpen(true);
          }}
        >
          <Settings className="lens-explorer-glyph-sm" />
        </IconButton>
      </div>
      <div className="lens-an-body">
        <div className="lens-an-tabbar">
          <div className="lens-an-tabs" role="tablist" aria-label="Analytics views" ref={tabStrip}>
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                data-active={tab === t.id ? "true" : "false"}
                className="lens-an-tab"
                onClick={() => {
                  setTab(t.id);
                  if (t.id !== "budgets") setConfigOpen(false);
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
          {showRange ? <WindowSegmented value={range} onChange={setRange} /> : null}
        </div>
        {chips.length ? <div className="lens-an-chips">{chips}</div> : null}
        <div className="lens-an-stack">
          {!api ? (
            <EmptyPanel
              title="Analytics isn't available here"
              detail="This Lens build has no analytics engine. Usage appears in the desktop app."
              onSource={onSource}
            />
          ) : tab === "requests" ? (
            <RequestLog
              api={api}
              window={range}
              timezone={timezone}
              filter={filter}
              summary={summary.data}
              epoch={logEpoch}
            />
          ) : tab === "budgets" && configOpen ? (
            <AnalyticsConfigEditor
              api={api}
              models={summary.data?.byModel.map((m) => m.model) ?? []}
              onClose={() => setConfigOpen(false)}
              onSaved={() => {
                invalidateAnalyticsCache(api);
                summary.reload();
                setLogEpoch((n) => n + 1);
              }}
            />
          ) : !summary.data ? (
            summary.status === "error" ? (
              <EmptyPanel title="Couldn't read analytics" detail={summary.error} onRetry={summary.reload} />
            ) : (
              <LoadingView />
            )
          ) : (
            <SummaryView
              tab={tab}
              summary={summary.data}
              filter={filter}
              spendDim={spendDim}
              onSpendDim={setSpendDim}
              onTab={setTab}
              onConfigure={() => {
                setTab("budgets");
                setConfigOpen(true);
              }}
              onSource={onSource}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function focusFilter(focus: AnalyticsFocus | null | undefined): Filter {
  if (!focus) return {};
  const { agentId, agentName, projectId, projectName } = focus;
  return { agentId, agentName, projectId, projectName };
}

function filterChips(filter: Filter, set: (next: Filter) => void): ReactNode[] {
  const chips: ReactNode[] = [];
  const chip = (key: string, label: string, clear: Filter) =>
    chips.push(
      <button
        key={key}
        type="button"
        className="lens-an-chip"
        aria-label={`Clear filter ${label}`}
        onClick={() => set({ ...filter, ...clear })}
      >
        {label}
        <X aria-hidden="true" />
      </button>,
    );
  if (filter.agentId) chip("agent", filter.agentName ?? filter.agentId, { agentId: undefined, agentName: undefined });
  if (filter.projectId)
    chip("project", filter.projectName ?? filter.projectId, { projectId: undefined, projectName: undefined });
  return chips;
}

function SummaryView({
  tab,
  summary,
  filter,
  spendDim,
  onSpendDim,
  onTab,
  onConfigure,
  onSource,
}: {
  tab: AnalyticsTab;
  summary: AnalyticsSummaryResult;
  filter: Filter;
  spendDim: SpendDim;
  onSpendDim: (dim: SpendDim) => void;
  onTab: (tab: AnalyticsTab) => void;
  onConfigure: () => void;
  onSource: (source: ContextSource) => void;
}) {
  const empty = summary.totals.requests === 0;
  if (tab === "budgets") return <BudgetsView summary={summary} onConfigure={onConfigure} />;
  if (empty) {
    const filtered = Boolean(filter.agentId || filter.projectId);
    return (
      <>
        {summary.sources.nexusLogsDbAvailable || summary.sources.harnessUsageAvailable ? (
          <EmptyPanel
            title={filtered ? "No usage for this filter" : "No proxy usage yet"}
            detail={
              filtered
                ? "Nothing in this window matches. Try a longer range or clear the filter."
                : "Requests through Nexus Proxy show up here."
            }
            onSource={onSource}
          />
        ) : (
          <EmptyPanel
            title="Proxy log unavailable"
            detail="Lens can't read the Nexus Proxy request log, so there is nothing to count. Usage appears once Nexus Proxy runs on this machine."
            onSource={onSource}
          />
        )}
        <SourcesLine sources={summary.sources} />
      </>
    );
  }
  return (
    <>
      <Metrics summary={summary} filter={filter} />
      {tab === "overview" ? (
        <>
          {!filter.agentId && summary.alerts.length ? (
            <AlertsStrip summary={summary} onBudgets={() => onTab("budgets")} />
          ) : null}
          <OverviewCharts summary={summary} onSpend={() => onTab("spend")} />
          <SourcesLine sources={summary.sources} />
        </>
      ) : (
        <SpendPanel summary={summary} dim={spendDim} onDim={onSpendDim} />
      )}
    </>
  );
}

function Metrics({ summary, filter }: { summary: AnalyticsSummaryResult; filter: Filter }) {
  const t = summary.totals;
  const agentBudget = filter.agentId
    ? summary.budgets.find(
        (b) =>
          b.scopeKind === "agent" &&
          [filter.agentId, filter.agentName].some((v) => v && v.toLowerCase() === b.scopeId.toLowerCase()),
      )
    : undefined;
  return (
    <div className="lens-an-metrics">
      <Metric icon={<Layers />} label="Tokens" value={formatTokens(t.totalTokens)} sub={tokenSplit(t)} />
      <Metric
        icon={<Wallet />}
        label="Est. spend"
        value={formatUsd(t.costUsd)}
        sub={
          t.costUsd == null ? (
            <StatusPill tone="none">No price</StatusPill>
          ) : agentBudget ? (
            <StatusPill tone={budgetTone(agentBudget.status)}>
              {agentBudget.status === "exceeded"
                ? `Over ${periodLabel(agentBudget.period)}`
                : `${Math.round(agentBudget.utilizationPct)}% of ${periodLabel(agentBudget.period)}`}
            </StatusPill>
          ) : t.unpricedRequests > 0 ? (
            <span title={`${formatCount(t.unpricedRequests)} of ${formatCount(t.requests)} requests have no model price`}>
              Some requests unpriced
            </span>
          ) : (
            "All requests priced"
          )
        }
      />
      <Metric icon={<ArrowLeftRight />} label="Requests" value={formatCount(t.requests)} sub={requestSummary(t)} />
      <Metric
        icon={<Timer />}
        label="Active time"
        value={activeTimeValue(t)}
        sub={activeTimeNote(t.activeTimeSource)}
      />
    </div>
  );
}

function Metric({ icon, label, value, sub }: { icon: ReactNode; label: string; value: string; sub: ReactNode }) {
  return (
    <div className="lens-an-metric" data-testid={`an-metric-${label.toLowerCase().replace(/[^a-z]+/g, "-")}`}>
      <div className="lens-an-metric-label">
        <span aria-hidden="true">{icon}</span>
        {label}
      </div>
      <div className="lens-an-metric-value">{value}</div>
      <div className="lens-an-metric-sub">{sub}</div>
    </div>
  );
}

function AlertsStrip({ summary, onBudgets }: { summary: AnalyticsSummaryResult; onBudgets: () => void }) {
  return (
    <div className="lens-an-alerts" role="list" aria-label="Budget alerts">
      {summary.alerts.slice(0, 2).map((alert) => (
        <div className="lens-an-alert" role="listitem" key={alert.budgetId}>
          <StatusPill tone={alert.severity === "exceeded" ? "bad" : "warn"}>
            {alert.severity === "exceeded" ? "Over" : `${Math.round(alert.utilizationPct)}%`}
          </StatusPill>
          <span className="lens-an-alert-what">
            <b>{alert.label}</b>{alert.scopeKind === "agent" ? "" : " " + scopeLabel(alert.scopeKind).toLowerCase()} · {periodLabel(alert.period)}{" "}
            <span className="lens-an-num">
              {formatUsd(alert.spentUsd)} / {formatUsd(alert.limitUsd)}
            </span>
          </span>
          <LinkButton onClick={onBudgets}>Budgets</LinkButton>
        </div>
      ))}
    </div>
  );
}

/** Hover heading for one trend bucket: an hour, a day or (90d) a week. */
function bucketHead(bucketStartMs: number, window: AnalyticsWindow): string {
  return window === "90d" ? bucketWeekRange(bucketStartMs) : bucketLongLabel(bucketStartMs, window === "24h");
}

export function trendRows(series: TrendBucket[], window: AnalyticsWindow, noCache: boolean): ColumnRow[] {
  const hourly = window === "24h";
  const weekly = window === "90d";
  return series.map((b, i) => {
    const values = [b.inputTokens, b.outputTokens, noCache ? 0 : b.cacheReadTokens, noCache ? 0 : b.cacheCreationTokens];
    const partial = i === series.length - 1;
    const head = bucketHead(b.bucketStartMs, window) + (partial && !weekly ? (hourly ? " · now" : " · today, partial") : "");
    return {
      label: hourly
        ? String(new Date(b.bucketStartMs).getHours()).padStart(2, "0")
        : window === "7d"
          ? bucketDayLabel(b.bucketStartMs)
          : weekly
            ? bucketWeekLabel(b.bucketStartMs)
            : bucketDateLabel(b.bucketStartMs),
      values,
      partial,
      title: [
        head,
        ...TOKEN_SERIES.map((s, k) => `${s.name} ${formatTokens(values[k])}`),
        `Total ${formatTokens(values.reduce((a, v) => a + v, 0))}`,
      ].join("\n"),
    };
  });
}

function OverviewCharts({ summary, onSpend }: { summary: AnalyticsSummaryResult; onSpend: () => void }) {
  const [noCache, setNoCache] = useState(false);
  const tokenRows = trendRows(summary.series, summary.window, noCache);
  const costRows: ColumnRow[] = summary.series.map((b, i) => ({
    label: tokenRows[i]?.label ?? b.bucketLabel,
    values: [b.costUsd ?? 0],
    partial: i === summary.series.length - 1,
    title: `${bucketHead(b.bucketStartMs, summary.window)}\nEst. spend ${formatUsd(b.costUsd)}`,
  }));
  const models = [...summary.byModel].sort((a, b) => b.totals.totalTokens - a.totals.totalTokens).slice(0, 5);
  return (
    <div className="lens-an-grid2">
      <section className="lens-an-panel lens-an-span2" aria-label="Tokens">
        <div className="lens-an-panel-head">
          <h3 className="lens-an-panel-title">Tokens{summary.window === "90d" ? " · Weekly" : ""}</h3>
          <Legend items={TOKEN_SERIES} />
          <Segmented
            label="Cache"
            value={noCache ? "no" : "all"}
            onChange={(v) => setNoCache(v === "no")}
            options={[
              { id: "all", label: "All" },
              { id: "no", label: "No cache" },
            ]}
          />
        </div>
        <div className="lens-an-panel-body">
          <StackedColumns
            rows={tokenRows}
            colors={TOKEN_SERIES.map((s) => s.color)}
            height={176}
            yFormat={formatTokens}
            label="Tokens per bucket, stacked by type"
          />
        </div>
      </section>
      <section className="lens-an-panel" aria-label="Est. spend">
        <div className="lens-an-panel-head">
          <h3 className="lens-an-panel-title">Est. spend</h3>
          <span className="lens-an-muted lens-an-num">{formatUsd(summary.totals.costUsd)}</span>
        </div>
        <div className="lens-an-panel-body">
          {summary.totals.costUsd == null ? (
            <div className="lens-an-noprice">
              —<br />
              No model price set
            </div>
          ) : (
            <StackedColumns
              rows={costRows}
              colors={["var(--lens-chart-1)"]}
              height={150}
              yFormat={(v) => "$" + Math.round(v)}
              label="Estimated spend per bucket"
            />
          )}
        </div>
      </section>
      <section className="lens-an-panel" aria-label="Top models">
        <div className="lens-an-panel-head">
          <h3 className="lens-an-panel-title">Top models</h3>
          <LinkButton onClick={onSpend}>Spend</LinkButton>
        </div>
        <div className="lens-an-panel-body">
          <RankTable
            compact
            secondLabel="Requests"
            rows={models.map((m) => ({
              id: m.model,
              name: m.model,
              tokens: m.totals.totalTokens,
              second: formatCount(m.totals.requests),
              cost: m.totals.costUsd,
              title: `${m.model} · ${formatTokens(m.totals.totalTokens)} tokens · ${formatCount(m.totals.requests)} requests · ${formatUsd(m.totals.costUsd)}${m.totals.costUsd == null ? " · no price set" : ""}`,
            }))}
          />
        </div>
      </section>
    </div>
  );
}

function tokenParts(t: UsageTotals) {
  return [
    { value: t.inputTokens, color: TOKEN_SERIES[0].color, title: `Input ${formatTokens(t.inputTokens)}` },
    { value: t.outputTokens, color: TOKEN_SERIES[1].color, title: `Output ${formatTokens(t.outputTokens)}` },
    { value: t.cacheReadTokens, color: TOKEN_SERIES[2].color, title: `Cache read ${formatTokens(t.cacheReadTokens)}` },
    { value: t.cacheCreationTokens, color: TOKEN_SERIES[3].color, title: `Cache write ${formatTokens(t.cacheCreationTokens)}` },
  ];
}

function providerLabel(provider: string): string {
  return provider ? provider.charAt(0).toUpperCase() + provider.slice(1) : provider;
}

function SpendPanel({
  summary,
  dim,
  onDim,
}: {
  summary: AnalyticsSummaryResult;
  dim: SpendDim;
  onDim: (dim: SpendDim) => void;
}) {
  const rows: RankRow[] =
    dim === "Model"
      ? summary.byModel.map((m) => ({
          id: m.model,
          name: m.model,
          sub:
            [m.providers.map(providerLabel).join(", "), m.priceSource === "unpriced" ? "no price" : ""]
              .filter(Boolean)
              .join(" · ") || undefined,
          tokens: m.totals.totalTokens,
          second: formatCount(m.totals.requests),
          cost: m.totals.costUsd,
        }))
      : summary.byAgent.map((a) => ({
          id: a.agentId,
          name: a.agentName,
          sub:
            [a.models.join(" · "), a.totals.costUsd != null && a.totals.unpricedRequests > 0 ? "partly unpriced" : ""]
              .filter(Boolean)
              .join(" · ") || undefined,
          tokens: a.totals.totalTokens,
          second: formatCount(a.totals.requests),
          cost: a.totals.costUsd,
          parts: tokenParts(a.totals),
        }));
  return (
    <section className="lens-an-panel" aria-label="Spend by">
      <div className="lens-an-panel-head">
        <h3 className="lens-an-panel-title">Spend by</h3>
        <Segmented label="Group by" value={dim} onChange={onDim} options={SPEND_DIMS.map((d) => ({ id: d, label: d }))} />
      </div>
      <div className="lens-an-panel-body">
        {dim === "Agent" ? <Legend items={TOKEN_SERIES} /> : null}
        {rows.length ? <RankTable rows={rows} secondLabel="Requests" /> : <p className="lens-an-muted">No usage in this window.</p>}
      </div>
    </section>
  );
}

function BudgetsView({ summary, onConfigure }: { summary: AnalyticsSummaryResult; onConfigure: () => void }) {
  const warnAt = summary.budgets[0]?.warnAtPct;
  return (
    <>
      <section className="lens-an-panel" aria-label="Budgets">
        <div className="lens-an-panel-head">
          <h3 className="lens-an-panel-title">Budgets</h3>
          {warnAt != null ? <span className="lens-an-muted">Alert line at {Math.round(warnAt)}%</span> : null}
          <Button size="xs" variant="outline" onClick={onConfigure}>
            Configure
          </Button>
        </div>
        <div className="lens-an-panel-body lens-an-budgets">
          {summary.budgets.length ? (
            summary.budgets.map((b) => (
              <div className="lens-an-budget" key={b.id} data-testid="an-budget-row">
                <div className="lens-an-budget-name">
                  <div>{b.label}</div>
                  <small>
                    {scopeLabel(b.scopeKind)} · {periodLabel(b.period)}
                  </small>
                </div>
                <div className="lens-an-budget-meter">
                  <div className="lens-an-budget-nums lens-an-num">
                    <span>{formatUsd(b.spentUsd)}</span>
                    <span className="lens-an-muted">{formatUsd(b.limitUsd)}</span>
                  </div>
                  <div
                    className="lens-an-meter"
                    data-tone={budgetTone(b.status)}
                    title={`${b.label}: ${formatUsd(b.spentUsd)} of ${formatUsd(b.limitUsd)} · alert at ${Math.round(b.warnAtPct)}%`}
                  >
                    <i style={{ width: `${Math.min(100, Math.max(0, b.utilizationPct))}%` }} />
                    <span className="lens-an-meter-line" style={{ left: `calc(${Math.min(100, b.warnAtPct)}% - 1px)` }} />
                  </div>
                </div>
                <StatusPill tone={budgetTone(b.status)}>{budgetStatusLabel(b)}</StatusPill>
              </div>
            ))
          ) : (
            <p className="lens-an-muted">No budgets yet. Configure sets daily or weekly limits for an agent, role, team or project.</p>
          )}
        </div>
      </section>
      <section className="lens-an-panel" aria-label="Active alerts">
        <div className="lens-an-panel-head">
          <h3 className="lens-an-panel-title">Active alerts</h3>
          <span className="lens-an-muted">Current window</span>
        </div>
        {summary.alerts.length ? (
          <div className="lens-an-alerts lens-an-alerts-flat">
            {summary.alerts.map((a) => (
              <div className="lens-an-alert" key={a.budgetId}>
                <StatusPill tone={a.severity === "exceeded" ? "bad" : "warn"}>
                  {a.severity === "exceeded" ? "Over" : `${Math.round(warnAtFor(summary, a.budgetId) ?? a.utilizationPct)}%`}
                </StatusPill>
                <span className="lens-an-alert-what">
                  <b>{a.label}</b>{" "}
                  {a.severity === "exceeded"
                    ? `crossed ${periodLabel(a.period)} budget`
                    : `reached ${periodLabel(a.period)} alert line`}
                </span>
                <span className="lens-an-muted lens-an-num">{Math.round(a.utilizationPct)}%</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="lens-an-panel-body">
            <p className="lens-an-muted">No budget has reached its alert line.</p>
          </div>
        )}
      </section>
    </>
  );
}

function warnAtFor(summary: AnalyticsSummaryResult, budgetId: string): number | undefined {
  return summary.budgets.find((b) => b.id === budgetId)?.warnAtPct;
}

function EmptyPanel({
  title,
  detail,
  onSource,
  onRetry,
}: {
  title: string;
  detail: string;
  onSource?: (source: ContextSource) => void;
  onRetry?: () => void;
}) {
  return (
    <section className="lens-an-panel">
      <div className="lens-an-empty" role="status">
        <div className="lens-an-ghost-chart" aria-hidden="true">
          {[24, 40, 30, 52, 36, 60, 44].map((h, i) => (
            <i key={i} style={{ height: h }} />
          ))}
        </div>
        <b>{title}</b>
        <span>{detail}</span>
        <div className="lens-an-empty-actions">
          {onRetry ? (
            <Button variant="primary" onClick={onRetry}>
              Retry
            </Button>
          ) : null}
          {onSource && egregoreChatEnabled ? (
            <Button variant="ghost" onClick={() => onSource("egregore")}>
              Egregore Context
            </Button>
          ) : null}
        </div>
      </div>
    </section>
  );
}

function LoadingView() {
  return (
    <div className="lens-an-loading" data-lens-opening-pending="" aria-busy="true" aria-label="Loading analytics">
      <div className="lens-an-metrics">
        {[0, 1, 2, 3].map((i) => (
          <div className="lens-an-metric" key={i}>
            <div className="lens-an-sk" style={{ height: 14, width: "30%" }} />
            <div className="lens-an-sk" style={{ height: 22, width: "60%", marginTop: 10 }} />
            <div className="lens-an-sk" style={{ height: 10, width: "85%", marginTop: 9 }} />
          </div>
        ))}
      </div>
      <section className="lens-an-panel">
        <div className="lens-an-panel-head">
          <div className="lens-an-sk" style={{ height: 12, width: 90 }} />
        </div>
        <div className="lens-an-panel-body lens-an-sk-bars">
          {[50, 72, 30, 24, 80, 92, 46].map((h, i) => (
            <div key={i} className="lens-an-sk" style={{ height: `${h}%` }} />
          ))}
        </div>
      </section>
    </div>
  );
}
