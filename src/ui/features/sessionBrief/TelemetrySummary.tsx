import type { SessionBriefTelemetry } from "./telemetryContract";
import { Disclosure, Meter } from "@/ui/design/primitives";
import "./telemetry-summary.css";

const freshnessLabels = {
  snapshot: "Snapshot", stale: "Stale", disconnected: "Disconnected", awaitingSnapshot: "Awaiting snapshot",
  connected: "Connected", unavailable: "Unavailable",
};

/** Dense, provider-neutral projection. Never upgrades snapshot freshness to live. */
export function TelemetrySummary({ telemetry }: { telemetry: SessionBriefTelemetry }) {
  return <section className="lens-brief-telemetry" aria-label="Harness telemetry">
    {telemetry.rows.map((row) => {
      const observed = row.status === "observed" && row.capability === "supported";
      const summary = observed ? row.summary ?? "Not reported"
        : row.status === "invalid" ? "Invalid report"
        : row.capability === "unsupported" ? "Unsupported"
        : row.capability === "unverified" ? "Unverified" : "Not reported";
      return <div key={row.id} data-testid={`telemetry-${row.id}`} data-freshness={row.freshness}>
        <Disclosure defaultOpen={false} label={<span className="lens-brief-telemetry-heading">
          <span>{row.label}</span><span className="lens-brief-telemetry-value">{summary}</span>
        </span>} meta={freshnessLabels[row.freshness]}>
          <dl className="lens-brief-telemetry-details">
            <div><dt>Capability</dt><dd>{row.capability}</dd></div>
            {observed && row.observedAt && <div><dt>Observed</dt><dd>{row.observedAt}</dd></div>}
            {observed && row.details.map((detail, index) => <div key={`${index}:${detail.label}`}>
              <dt>{detail.label}</dt><dd>{detail.value}</dd>
            </div>)}
          </dl>
        </Disclosure>
        {observed && row.meter && (row.freshness === "connected" || row.freshness === "snapshot") && <Meter
          value={Math.min(row.meter.max, Math.max(0, row.meter.value))}
          max={row.meter.max} label={row.meter.label} warnAt={2}
          className="lens-brief-telemetry-meter"
        />}
      </div>;
    })}
  </section>;
}
