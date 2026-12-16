import { HarnessIcon } from "@/ui/features/references/chips/HarnessIcon";
import { humanAccountStatusLabel } from "@/lib/humanLabels";
import { UsageProviderMark } from "@/ui/extensions/projects-dashboard/usage/UsageProviderMark";
import { duration } from "@/ui/extensions/projects-dashboard/usage/usagePresentation";
import type { AccountView } from "../nexusManagerApi";

export function ProviderMark({ harness, size = 12 }: { harness: string; size?: number }) {
  const provider = harness === "antigravity" ? "agy" : harness === "opencode" ? "opencode-go" : harness;
  if (
    provider === "agy" ||
    provider === "codex" ||
    provider === "claude" ||
    provider === "opencode-go" ||
    provider === "glm"
  ) {
    return <UsageProviderMark provider={provider} size={size} monochrome />;
  }
  return (
    <span className="lens-usage-vendor-mark is-mono" aria-hidden="true">
      <HarnessIcon harness={harness} size={size} />
    </span>
  );
}

export function accountReadings(account: AccountView, now: number, failed: boolean) {
  const stale = account.usage.stale || failed;
  const windows = account.usage.windows.map((w, index) => {
    const reset = w.resetsAt ? Date.parse(w.resetsAt) / 1000 : NaN;
    const elapsed = reset <= now;
    const value =
      !elapsed && typeof w.percentLeft === "number" && Number.isFinite(w.percentLeft)
        ? Math.min(100, Math.max(0, w.percentLeft))
        : null;
    const amount = elapsed
      ? "Awaiting update"
      : value === null
        ? "Not reported"
        : `${stale ? "Last known " : ""}${Math.round(value)}% left`;
    const countdown =
      !elapsed && !stale && Number.isFinite(reset) ? `Resets in ${duration(reset - now)}` : "";
    return {
      key: String(index),
      series: w.weekly ? ("week" as const) : ("five-hours" as const),
      label: w.label,
      value,
      lastKnown: stale,
      amount,
      countdown,
    };
  });
  // Keep all readings in the legend. The rail has room for one track per period.
  const layers = (["week", "five-hours"] as const).flatMap((series) => {
    const matches = windows.filter((w) => w.series === series && w.value !== null);
    return matches.sort((a, b) => a.value! - b.value!).slice(0, 1);
  });
  const empty =
    account.status !== "active" ? humanAccountStatusLabel(account.status) : "Usage unavailable";
  const detail = windows
    .map((w) => [w.label, w.amount, w.countdown].filter(Boolean).join(" · "))
    .join(" · ");
  return { layers, windows, empty, description: `${account.label} · ${detail || empty}` };
}
