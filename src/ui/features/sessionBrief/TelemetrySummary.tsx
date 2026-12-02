import { useState } from "react";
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
}: {
  telemetry: SessionBriefTelemetry;
  onCompact?: () => Promise<void> | void;
}) {
  const [openId, setOpenId] = useState<TelemetryRow["id"] | null>(null);
  const [compactState, setCompactState] = useState<"idle" | "busy" | "done">("idle");

  const ordered = [...telemetry.rows].sort(
    (a, b) => (TILE_ORDER[a.id] ?? 9) - (TILE_ORDER[b.id] ?? 9),
  );
  const activeRow = openId ? ordered.find((r) => r.id === openId) ?? null : null;
  const latestObserved = ordered.find((r) => r.observedAt)?.observedAt;

  const runCompact = async () => {
    if (!onCompact) return;
    setCompactState("busy");
    try {
      await onCompact();
      setCompactState("done");
    } catch {
      setCompactState("idle");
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
              <span className="lens-brief-kpi-sub">{summary}</span>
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
                disabled={compactState === "busy"}
                onClick={() => void runCompact()}
              >
                {compactState === "busy"
                  ? "Compacting…"
                  : compactState === "done"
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
            <span className="lens-brief-observed-line">
              {`Observed ${latestObserved}`}
            </span>
          ) : (
            <span className="lens-brief-observed-line" aria-hidden="true" />
          )}
          {onCompact && openId !== "context" ? (
            <Button
              variant="ghost"
              size="xs"
              className="lens-brief-compact-inline"
              disabled={compactState === "busy"}
              onClick={() => void runCompact()}
            >
              {compactState === "busy"
                ? "Compacting…"
                : compactState === "done"
                  ? "Compact sent"
                  : "Compact"}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
