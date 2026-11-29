import type { CSSProperties } from "react";
import type { UsageWindow } from "@/ports/usage/UsagePort";
import { Meter } from "@/ui/design/primitives";
import { allowanceBarWindows, compactLabel, currentPercent, isWindowElapsed, resetTime, windowAmount } from "./usagePresentation";
import "./UsageAllowanceBars.css";

export { allowanceBarWindows };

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
    <div className="usage-allowance-tracks" style={{ "--usage-bar-count": selected.length } as CSSProperties}>
      {selected.map((window, index) => {
        return <div key={window.key} className="usage-allowance-layer" data-series={index}
          title={`${window.label} · ${windowAmount(window, now)} · ${resetTime(window, now)}`}
          style={{ "--usage-bar-index": index } as CSSProperties}>
          <Meter className="usage-allowance-meter" label={`${label ? label + " " : ""}${window.label} left`}
            value={currentPercent(window, now)} max={100} warnAt={2} />
        </div>;
      })}
    </div>
    {!trackOnly && <div className="usage-allowance-legend">
      {shown.map(window => {
        const series = selected.indexOf(window);
        const elapsed = isWindowElapsed(window, now);
        return <div key={window.key} className="usage-allowance-reading" data-series={series >= 0 ? series : undefined}>
          <span className="usage-allowance-key"><i aria-hidden="true" /><span title={window.label}>{compact ? compactLabel(window) : window.label}</span></span>
          <strong>{windowAmount(window, now)}</strong>
          <small>{window.resets_at === null ? "Reset time unavailable" : elapsed ? "Reset passed" : `Resets in ${resetTime(window, now)}`}</small>
        </div>;
      })}
    </div>}
  </div>;
}
