// Compact token-usage indicator for the topbar.
// Cumulative session count, with the last-turn delta hinted on hover.

import type { UsageSummary } from "../lib/types";

interface Props {
  usage: UsageSummary | undefined;
}

function fmt(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(2)}k`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function UsageMeter({ usage }: Props) {
  if (!usage || usage.total === 0) {
    return (
      <span className="usage-meter" title="No tokens used yet">
        <span className="usage-label cap">tokens</span>
        <span className="usage-value muted">—</span>
      </span>
    );
  }
  const lastTotal = usage.last_input + usage.last_output;
  const tooltip =
    `cumulative · ${usage.input.toLocaleString()} in / ${usage.output.toLocaleString()} out\n` +
    `last turn · ${usage.last_input.toLocaleString()} in / ${usage.last_output.toLocaleString()} out`;

  return (
    <span className="usage-meter" title={tooltip}>
      <span className="usage-label cap">tokens</span>
      <span className="usage-value">{fmt(usage.total)}</span>
      {lastTotal > 0 && (
        <span className="usage-delta">+{fmt(lastTotal)}</span>
      )}
    </span>
  );
}
