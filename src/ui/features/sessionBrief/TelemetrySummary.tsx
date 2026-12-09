import { useEffect, useState } from "react";
import type { SessionBriefTelemetry } from "./telemetryContract";
import { Button, Meter } from "@/ui/design/primitives";
import "./telemetry-summary.css";

const freshnessLabels = {
  snapshot: "Snapshot",
  stale: "Stale",
  disconnected: "Disconnected",
  awaitingSnapshot: "Awaiting snapshot",
  connected: "Connected",
  unavailable: "Unavailable",
} as const;

type TelemetryRow = SessionBriefTelemetry["rows"][number];

const TILE_ORDER: Record<TelemetryRow["id"], number> = {
  context: 0,
  quota: 1,
  usage: 2,
};

function tileTitle(row: TelemetryRow): string {
  if (row.id === "context") return "Context";
  if (row.id === "quota") return "Allowance";
  if (row.id === "usage") return "Output";
  return row.label;
}

function compactTokens(raw: string): string | null {
  const match = raw.match(/([\d,]+)\s*tokens?/i);
  if (!match) return null;
  const n = Number(match[1]!.replaceAll(",", ""));
  if (!Number.isFinite(n)) return null;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1)}k`;
  return String(n);
}

function tileSubline(row: TelemetryRow, observed: boolean, fullSummary: string): string {
  if (!observed) return fullSummary;
  if (row.id === "context") {
    const usedDetail = row.details.find((d) => d.label === "Used")?.value;
    const capDetail = row.details.find((d) => d.label === "Effective capacity")?.value;
    const usedShort = usedDetail ? compactTokens(usedDetail) : null;
    const capShort = capDetail ? compactTokens(capDetail) : null;
    if (usedShort && capShort) return `${usedShort} / ${capShort}`;
    return fullSummary;
  }
  if (row.id === "quota") {
    const lower = fullSummary.toLowerCase();
    if (lower.startsWith("five-hour") || lower.startsWith("5h")) return "5h window";
    if (lower.startsWith("week") || lower.startsWith("7d")) return "7d window";
    if (lower.startsWith("day") || lower.startsWith("24h")) return "24h window";
    return fullSummary;
  }
  if (row.id === "usage") {
    const outDetail = row.details.find((d) => d.label === "Output")?.value;
    const outShort = outDetail ? compactTokens(outDetail) : null;
    if (outShort) return `${outShort} out`;
    if (/session/i.test(fullSummary)) return "session";
    if (/turn/i.test(fullSummary)) return "turn";
    return fullSummary;
  }
  return fullSummary;
}

function formatObservedAgo(observedAt: string): string {
  // Preserve already-relative labels (e.g. "8s ago") and non-ISO test fixtures.
  if (!/^\d{4}-\d{2}-\d{2}T/.test(observedAt)) return observedAt;
  const parsed = Date.parse(observedAt);
  if (!Number.isFinite(parsed)) return observedAt;
  const diffMs = Date.now() - parsed;
  if (diffMs < 0 || diffMs >= 86_400_000) return observedAt;
  if (diffMs < 60_000) return `${Math.max(1, Math.round(diffMs / 1000))}s ago`;
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`;
  return `${Math.floor(diffMs / 3_600_000)}h ago`;
}

function tilePrimaryMetric(row: TelemetryRow, observed: boolean): string {
  if (!observed) {
    if (row.status === "invalid") return "Invalid";
    if (row.capability === "unsupported") return "—";
    if (row.capability === "unverified") return "Unverified";
    return "—";
  }
  const summary = row.summary?.trim() ?? "";
  const pctMatch = summary.match(/(\d+(?:\.\d+)?)%/);
  if (pctMatch && (row.id === "context" || row.id === "quota")) {
    return `${pctMatch[1]}%`;
  }
  if ((row.id === "context" || row.id === "quota") && row.meter && row.meter.max > 0) {
    const pct = Math.round((row.meter.value / row.meter.max) * 100);
    return `${Math.max(0, pct)}%`;
  }
  const numMatch = summary.match(/^([\d.,]+[kKmMbB]?)\s+tokens?/i);
  if (numMatch) return numMatch[1]!;
  return summary.split("·")[0]?.trim() || "—";
}

/** Dense, provider-neutral 3-tile KPI grid (Context / Allowance / Output) with
 *  expandable drawers. Never upgrades snapshot freshness to live. */
export function TelemetrySummary({
  telemetry,
  onCompact,
  compactState: compactStateProp,
  compactTitle,
}: {
  telemetry: SessionBriefTelemetry;
  onCompact?: () => Promise<void> | void;
  compactState?: "busy" | "uncertain";
  compactTitle?: string;
}) {
  const [openId, setOpenId] = useState<TelemetryRow["id"] | null>(null);
  const [compactState, setCompactState] = useState<"idle" | "busy" | "done" | "uncertain">("idle");
  useEffect(() => {
    if (compactStateProp === "uncertain") {
      setCompactState("uncertain");
    } else if (compactStateProp === "busy") {
      setCompactState("busy");
    } else {
      setCompactState((prev) =>
        prev === "uncertain" || prev === "busy" ? "idle" : prev,
      );
    }
  }, [compactStateProp]);
  const effectiveCompactState =
    compactStateProp === "uncertain"
      ? "uncertain"
      : compactStateProp === "busy"
        ? "busy"
        : compactState;

  const ordered = [...telemetry.rows].sort(
    (a, b) => (TILE_ORDER[a.id] ?? 9) - (TILE_ORDER[b.id] ?? 9),
  );
  const activeRow = openId ? ordered.find((r) => r.id === openId) ?? null : null;
  const latestObserved = ordered.find((r) => r.observedAt)?.observedAt;

  const runCompact = async () => {
    if (!onCompact || effectiveCompactState === "uncertain" || effectiveCompactState === "busy") return;
    setCompactState("busy");
    try {
      await onCompact();
      setCompactState("done");
    } catch (error) {
      if (error instanceof Error && error.name === "CompactUncertainError") {
        setCompactState("uncertain");
      } else {
        setCompactState("idle");
      }
    }
  };

  return (
    <section className="lens-brief-telemetry" aria-label="Harness telemetry">
      <div className="lens-brief-kpi-grid">
        {ordered.map((row) => {
          const observed = row.status === "observed" && row.capability === "supported";
          const summary = observed
            ? (row.summary ?? "Not reported")
            : row.status === "invalid"
              ? "Invalid report"
              : row.capability === "unsupported"
                ? "Unsupported"
                : row.capability === "unverified"
                  ? "Unverified"
                  : "Not reported";
          const primary = tilePrimaryMetric(row, observed);
          const expanded = openId === row.id;
          const showMeter =
            observed &&
            row.meter &&
            (row.freshness === "connected" || row.freshness === "snapshot");
          return (
            <button
              key={row.id}
              type="button"
              className="lens-brief-kpi-tile"
              data-testid={`telemetry-${row.id}`}
              data-freshness={row.freshness}
              data-kind={row.id}
              data-open={expanded ? "true" : "false"}
              aria-expanded={expanded}
              title={`${row.label}: ${summary} (${freshnessLabels[row.freshness]})`}
              onClick={() => setOpenId((prev) => (prev === row.id ? null : row.id))}
            >
              <span className="lens-brief-kpi-label">{tileTitle(row)}</span>
              <span className="lens-brief-kpi-value">{primary}</span>
              {showMeter && row.meter ? (
                <Meter
                  value={Math.min(row.meter.max, Math.max(0, row.meter.value))}
                  max={row.meter.max}
                  label={row.meter.label}
                  warnAt={2}
                  className="lens-brief-kpi-meter"
                />
              ) : (
                <span className="lens-brief-kpi-bar" aria-hidden="true" />
              )}
              <span className="lens-brief-kpi-sub">
                {tileSubline(row, observed, summary)}
              </span>
              <span className="lens-brief-kpi-freshness">
                {freshnessLabels[row.freshness]}
              </span>
            </button>
          );
        })}
      </div>

      {activeRow ? (
        <div
          className="lens-brief-kpi-drawer"
          data-testid={`telemetry-drawer-${activeRow.id}`}
        >
          <div className="lens-brief-kpi-drawer-head">
            <span className="lens-brief-kpi-drawer-title">{activeRow.label}</span>
            <span className="lens-brief-kpi-drawer-freshness">
              {freshnessLabels[activeRow.freshness]}
            </span>
          </div>
          <dl className="lens-brief-telemetry-details">
            <div>
              <dt>Capability</dt>
              <dd>{activeRow.capability}</dd>
            </div>
            {activeRow.status === "observed" && activeRow.summary ? (
              <div>
                <dt>Summary</dt>
                <dd>{activeRow.summary}</dd>
              </div>
            ) : null}
            {activeRow.status === "observed" && activeRow.observedAt ? (
              <div>
                <dt>Observed</dt>
                <dd>{activeRow.observedAt}</dd>
              </div>
            ) : null}
            {activeRow.status === "observed" &&
              activeRow.details.map((detail, index) => (
                <div key={`${index}:${detail.label}`}>
                  <dt>{detail.label}</dt>
                  <dd>{detail.value}</dd>
                </div>
              ))}
          </dl>
          {activeRow.id === "context" && onCompact ? (
            <div className="lens-brief-kpi-drawer-actions">
              <Button
                variant="outline"
                size="xs"
                data-compact-state={effectiveCompactState}
                title={
                  effectiveCompactState === "uncertain"
                    ? compactTitle ?? "Compaction status unconfirmed; wait before trying again."
                    : undefined
                }
                disabled={effectiveCompactState === "busy" || effectiveCompactState === "uncertain"}
                onClick={() => void runCompact()}
              >
                {effectiveCompactState === "busy"
                  ? "Compacting…"
                  : effectiveCompactState === "uncertain"
                    ? "Compact unconfirmed"
                    : effectiveCompactState === "done"
                      ? "Compact sent"
                      : "Compact"}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {latestObserved || (onCompact && openId !== "context") ? (
        <div className="lens-brief-telemetry-foot">
          {latestObserved ? (
            <span className="lens-brief-observed-line" title={`Observed ${latestObserved}`}>
              {`Observed ${formatObservedAgo(latestObserved)}`}
            </span>
          ) : (
            <span className="lens-brief-observed-line" aria-hidden="true" />
          )}
          {onCompact && openId !== "context" ? (
            <Button
              variant="ghost"
              size="xs"
              className="lens-brief-compact-inline"
              data-compact-state={effectiveCompactState}
              title={
                effectiveCompactState === "uncertain"
                  ? compactTitle ?? "Compaction status unconfirmed; wait before trying again."
                  : undefined
              }
              disabled={effectiveCompactState === "busy" || effectiveCompactState === "uncertain"}
              onClick={() => void runCompact()}
            >
              {effectiveCompactState === "busy"
                ? "Compacting…"
                : effectiveCompactState === "uncertain"
                  ? "Compact unconfirmed"
                  : effectiveCompactState === "done"
                    ? "Compact sent"
                    : "Compact"}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
