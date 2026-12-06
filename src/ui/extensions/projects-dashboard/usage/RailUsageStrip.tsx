import { useId } from "react";
import { Gauge } from "lucide-react";
import { useUsage, type UsageProvider } from "@/ports/usage/UsagePort";
import { Tooltip, TooltipProvider } from "@/ui/design/primitives";
import { openOverlay } from "@/ui/extensions/host";
import { registerUsageQuickViewOverlay } from "./UsageQuickViewOverlay";
import { UsageProviderMark } from "./UsageProviderMark";
import { resetTime, tone, useUsageClock } from "./usagePresentation";
import {
  resolvedUsageStripKeys,
  usageStripAccountKey,
  usageStripAccountLabel,
  useUsageStripPreference,
} from "./usageStripPreferences";
import { projectUsageStripWindows, type UsageStripWindow } from "./usageStripWindows";
import "./usage.css";

function describeWindow(bar: UsageStripWindow, now: number): string {
  if (bar.status === "awaiting") return `${bar.label}: awaiting an update`;
  if (bar.lastKnownPercent !== null) return `${bar.label}: last known ${Math.round(bar.lastKnownPercent)}% left`;
  if (bar.percent === null) return `${bar.label}: not reported`;
  const reset = bar.window?.resets_at == null ? "" : `, resets in ${resetTime(bar.window, now)}`;
  return `${bar.label}: ${Math.round(bar.percent)}% left${reset}`;
}

/** CLI Manager's v23 left-rail footer. Every selected account keeps its own windows. */
export function RailUsageStrip() {
  const usage = useUsage();
  const now = useUsageClock();
  const preference = useUsageStripPreference();
  const descriptionId = useId();
  const accounts = new Map(usage.accounts.map((account) => [usageStripAccountKey(account), account]));
  const keys = resolvedUsageStripKeys(preference, usage.accounts);
  const providerCounts = new Map<string, number>();
  const meters = keys.map((key) => {
    const account = accounts.get(key);
    const [provider, slot] = key.split(":") as [UsageProvider, string];
    providerCounts.set(provider, (providerCounts.get(provider) ?? 0) + 1);
    const bars = account ? projectUsageStripWindows(account, now, usage.readFailed) : [];
    const state = !account ? "Account unavailable"
      : account.auth_state === "expired" ? "Login expired"
      : account.auth_state === "no_access" ? "No access on this plan"
      : !account.enabled ? "Usage monitoring off"
      : account.auth_state !== "ok" ? (account.stale || usage.readFailed ? "Usage unavailable" : "Awaiting a usage reading")
      : null;
    const detail = state ?? bars.map((bar) => describeWindow(bar, now)).join(" · ");
    return { key, provider, slot, bars, description: `${usageStripAccountLabel(key)} · ${detail}` };
  });

  const openQuickView = (trigger: HTMLButtonElement) => {
    registerUsageQuickViewOverlay();
    openOverlay({ kind: "usage-quick-view" }, { replace: true, returnFocusTo: trigger });
  };

  return (
    <TooltipProvider>
      <button type="button" className={meters.length ? "lens-rl-usage" : "lens-rl-usage is-empty"}
        aria-label="Open usage quick view" aria-describedby={descriptionId}
        onClick={(event) => openQuickView(event.currentTarget)}>
        {meters.length ? meters.map(({ key, provider, slot, bars, description }) => (
          <Tooltip key={key} side="top" label={description}>
            <span className="lens-rl-meter" data-account={key} data-provider={provider}
              data-unavailable={!bars.some((bar) => bar.status === "current")} aria-label={description}>
              <span className="lens-rl-meter-mark" aria-hidden="true">
                <UsageProviderMark provider={provider} size={12} monochrome />
                {(providerCounts.get(provider) ?? 0) > 1 && <small>{slot}</small>}
              </span>
              <span className="lens-rl-meter-track" aria-hidden="true">
                {bars.map((bar) => (
                  <span key={bar.kind} className="lens-rl-meter-layer" data-window={bar.kind}
                    data-tone={tone(bar.percent, usage)} data-reported={bar.status === "current"}>
                    {bar.percent !== null && <span className="lens-rl-meter-fill"
                      data-zero={bar.percent === 0} style={{ width: `${bar.percent}%` }} />}
                  </span>
                ))}
              </span>
            </span>
          </Tooltip>
        )) : (
          <>
            <Gauge size={13} aria-hidden="true" />
            <span className="lens-rl-usage-empty">
              {usage.loading ? "Checking usage…" : preference ? "No accounts on the strip" : "Usage"}
            </span>
          </>
        )}
      </button>
      <span id={descriptionId} className="lens-rl-usage-description">
        {meters.length ? meters.map((meter) => meter.description).join(". ") : "Choose accounts in Edit strip."}
      </span>
    </TooltipProvider>
  );
}
