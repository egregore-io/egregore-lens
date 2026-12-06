import type { UsageWindow } from "@/ports/usage/UsagePort";
import { Meter } from "@/ui/design/primitives";
import { allowanceBarWindows, compactLabel, currentPercent, isWindowElapsed, resetTime, windowAmount } from "./usagePresentation";
import type { UsageStripWindow } from "./usageStripWindows";
import "./UsageAllowanceBars.css";

export { allowanceBarWindows };

type AllowanceSeries = "week" | "five-hours";
type AllowanceLayer = {
  key: string;
  series: AllowanceSeries;
  label: string;
  title?: string;
  value: number | null;
  lastKnown?: boolean;
};

export function AllowanceSwatch({ series }: { series: AllowanceSeries }) {
  return <i aria-hidden="true" className="usage-allowance-swatch" data-window={series} />;
}

export function projectedAllowanceLayers(windows: readonly UsageStripWindow[]): AllowanceLayer[] {
  return windows.flatMap(({ kind, label, percent, lastKnownPercent }) => {
    const value = percent ?? lastKnownPercent;
    return value === null ? [] : [{
      key: kind, series: kind, label: `${label}${percent === null ? " last known" : ""} allowance left`,
      value, lastKnown: percent === null,
    }];
  });
}

/** T-553's shared track. The foreground layer never paints over the back track. */
export function UsageAllowanceTrack({ layers, rail = false }: {
  layers: readonly AllowanceLayer[]; rail?: boolean;
}) {
  if (!layers.length && !rail) return null;
  return <span className="usage-allowance-tracks" data-rail={rail || undefined}
    data-overlap={layers.length > 1 || undefined} data-empty={!layers.length || undefined}
    aria-hidden={rail || undefined}>
    {layers.map((layer, index) => (
      <span key={layer.key} className="usage-allowance-layer" data-series={index} data-window={layer.series}
        data-last-known={layer.lastKnown || undefined} data-zero={layer.value === 0 || undefined} title={layer.title}>
        <Meter as="span" className="usage-allowance-meter" label={layer.label} value={layer.value} max={100} warnAt={2} />
      </span>
    ))}
  </span>;
}

export function allowanceChipLabel(window: UsageWindow) {
  if (window.key === "five_hour" || /^5[- ]hour/i.test(window.label)) return "5h";
  if (window.weekly) return window.key.startsWith("seven_day") ? "7d" : "Wk";
  if (/daily|\bday\b/i.test(window.label)) return "Day";
  const compact = compactLabel(window);
  return compact.length <= 5 ? compact : "Short";
}

/** One shared allowance scale, with independently labelled overlapping windows. */
export function UsageAllowanceBars({ windows, now, label, compact = false, trackOnly = false }: {
  windows: UsageWindow[]; now: number; label?: string; compact?: boolean; trackOnly?: boolean;
}) {
  const { selected, shown } = allowanceBarWindows(windows);
  if (!shown.length) return null;
  return <div className="usage-allowance-bars" data-compact={compact || undefined} data-track-only={trackOnly || undefined}>
    <UsageAllowanceTrack layers={selected.map(window => ({
      key: window.key,
      series: window.weekly ? "week" : "five-hours",
      label: `${label ? label + " " : ""}${window.label} left`,
      title: `${window.label} · ${windowAmount(window, now)} · ${resetTime(window, now)}`,
      value: currentPercent(window, now),
    }))} />
    {!trackOnly && <div className="usage-allowance-legend">
      {shown.map(window => {
        const series = selected.indexOf(window);
        const elapsed = isWindowElapsed(window, now);
        return <div key={window.key} className="usage-allowance-reading" data-series={series >= 0 ? series : undefined}>
          <span className="usage-allowance-key">{series >= 0 ? <AllowanceSwatch series={window.weekly ? "week" : "five-hours"} /> : <i aria-hidden="true" />}<span title={window.label}>{compact ? compactLabel(window) : window.label}</span></span>
          <strong>{windowAmount(window, now)}</strong>
          <small>{window.resets_at === null ? "Reset time unavailable" : elapsed ? "Reset passed" : `Resets in ${resetTime(window, now)}`}</small>
        </div>;
      })}
    </div>}
  </div>;
}
