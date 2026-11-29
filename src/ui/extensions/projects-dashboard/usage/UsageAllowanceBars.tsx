import type { CSSProperties } from "react";
import type { UsageWindow } from "@/ports/usage/UsagePort";
import { Meter } from "@/ui/design/primitives";
import { amount, compactLabel, resetTime } from "./usagePresentation";
import "./UsageAllowanceBars.css";

/** One shared allowance scale, with independently labelled overlapping windows. */
export function UsageAllowanceBars({ windows, now, label, compact = false }: {
  windows: UsageWindow[]; now: number; label?: string; compact?: boolean;
}) {
  // Prefer the vendor's governing weekly + short window. Additional scoped
  // model allowances remain visible in the legend rather than being discarded.
  // Consumer order is not evidence: Details receives producer order, whereas
  // other surfaces may sort by remaining quota. Prefer canonical windows,
  // otherwise the most restrictive reported percentage of each kind, with a
  // stable key tie-break. Count-only windows have no comparable percentage.
  const ordered = [...windows].sort((a, b) =>
    ((a.percent_left ?? Infinity) - (b.percent_left ?? Infinity)) || a.key.localeCompare(b.key));
  const weekly = ordered.find(w => w.weekly && w.key === "seven_day") ?? ordered.find(w => w.weekly);
  const short = ordered.find(w => w.key === "five_hour") ?? ordered.find(w => !w.weekly);
  const selected = [weekly, short].filter((w): w is UsageWindow => !!w);
  for (const window of ordered) if (selected.length < 2 && !selected.includes(window)) selected.push(window);
  const shown = [...selected, ...ordered.filter(w => !selected.includes(w))];
  if (!shown.length) return null;
  return <div className="usage-allowance-bars" data-compact={compact || undefined}>
    <div className="usage-allowance-tracks" style={{ "--usage-bar-count": selected.length } as CSSProperties}>
      {selected.map((window, index) => {
        const elapsed = window.resets_at !== null && window.resets_at <= now;
        return <div key={window.key} className="usage-allowance-layer" data-series={index}
          style={{ "--usage-bar-index": index } as CSSProperties}>
          <Meter className="usage-allowance-meter" label={`${label ? label + " " : ""}${window.label} left`}
            value={elapsed ? null : window.percent_left} max={100} warnAt={2} />
        </div>;
      })}
    </div>
    <div className="usage-allowance-legend">
      {shown.map(window => {
        const series = selected.indexOf(window);
        const elapsed = window.resets_at !== null && window.resets_at <= now;
        return <div key={window.key} className="usage-allowance-reading" data-series={series >= 0 ? series : undefined}>
          <span className="usage-allowance-key"><i aria-hidden="true" /><span title={window.label}>{compact ? compactLabel(window) : window.label}</span></span>
          <strong>{elapsed ? "Awaiting update" : amount(window)}</strong>
          <small>{window.resets_at === null ? "Reset time unavailable" : elapsed ? "Reset passed" : `Resets in ${resetTime(window, now)}`}</small>
        </div>;
      })}
    </div>
  </div>;
}
