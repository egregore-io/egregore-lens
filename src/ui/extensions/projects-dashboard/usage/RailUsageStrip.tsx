import { Gauge } from "lucide-react";
import { useUsage, type UsageAccount, type UsageWindow } from "@/ports/usage/UsagePort";
import { Tooltip, TooltipProvider } from "@/ui/design/primitives";
import { openOverlay } from "@/ui/extensions/host";
import { registerUsageQuickViewOverlay } from "./UsageQuickViewOverlay";
import { UsageProviderMark } from "./UsageProviderMark";
import { currentPercent, readingStatus, resetTime, tone, useUsageClock } from "./usagePresentation";
import {
  resolvedUsageStripKeys,
  usageStripAccountKey,
  usageStripAccountLabel,
  useUsageStripPreference,
} from "./usageStripPreferences";
import "./usage.css";

function meterState(account: UsageAccount, readFailed: boolean) {
  if (account.auth_state === "expired") return "Login expired";
  if (account.auth_state === "no_access") return "No access on this plan";
  if (!account.enabled) return "Usage monitoring off";
  if (account.stale || readFailed) return readingStatus(account, readFailed);
  if (account.auth_state !== "ok") return "Awaiting a usage reading";
  return null;
}

function selectedWindows(account: UsageAccount): [UsageWindow | undefined, UsageWindow | undefined] {
  const weekly = account.windows.find((window) => window.weekly && window.key === "seven_day")
    ?? account.windows.find((window) => window.weekly);
  const short = account.windows.find((window) => window.key === "five_hour");
  return [weekly, short];
}

const windowKinds = [
  { key: "week", label: "1 week" },
  { key: "five-hours", label: "5 hours" },
] as const;

/** CLI Manager's v23 left-rail footer. Every selected account keeps its own windows. */
export function RailUsageStrip() {
  const usage = useUsage();
  const now = useUsageClock();
  const preference = useUsageStripPreference();
  const accounts = new Map(usage.accounts.map((account) => [usageStripAccountKey(account), account]));
  const keys = resolvedUsageStripKeys(preference, usage.accounts);
  const providerCounts = new Map<UsageAccount["provider"], number>();
  const visible = keys.flatMap((key) => {
    const account = accounts.get(key);
    if (!account) return [];
    providerCounts.set(account.provider, (providerCounts.get(account.provider) ?? 0) + 1);
    return [{ account, key }];
  });

  const openQuickView = (trigger: HTMLButtonElement) => {
    registerUsageQuickViewOverlay();
    openOverlay({ kind: "usage-quick-view" }, { replace: true, returnFocusTo: trigger });
  };

  if (!visible.length) {
    return (
      <button type="button" className="lens-rl-usage is-empty" aria-label="Open usage quick view"
        onClick={(event) => openQuickView(event.currentTarget)}>
        <Gauge size={13} aria-hidden="true" />
        <span className="lens-rl-usage-empty">
          {usage.loading ? "Checking usage…" : keys.length ? "Selected accounts unavailable"
            : preference ? "No accounts on the strip" : "Usage"}
        </span>
      </button>
    );
  }

  return (
    <TooltipProvider>
      <button type="button" className="lens-rl-usage" aria-label="Open usage quick view"
        onClick={(event) => openQuickView(event.currentTarget)}>
        {visible.map(({ account, key }) => {
          const state = meterState(account, usage.readFailed);
          const bars = selectedWindows(account).map((window, index) => {
            const kind = windowKinds[index];
            const raw = !state && window ? currentPercent(window, now) : null;
            const percent = raw !== null && Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : null;
            const summary = percent !== null
              ? `${Math.round(percent)}% left${window?.resets_at == null ? "" : `, resets in ${resetTime(window, now)}`}`
              : window?.resets_at != null && window.resets_at <= now ? "awaiting an update" : "not reported";
            return { ...kind, percent, summary };
          });
          const label = usageStripAccountLabel(key);
          const detail = state ?? bars.map((bar) => `${bar.label}: ${bar.summary}`).join(" · ");
          const description = `${label} · ${detail}`;
          return (
            <Tooltip key={key} side="top" label={description}>
              <span className="lens-rl-meter" data-account={key} data-provider={account.provider}
                data-unavailable={!!state} aria-label={description}>
                <span className="lens-rl-meter-mark" aria-hidden="true">
                  <UsageProviderMark provider={account.provider} size={12} monochrome />
                  {(providerCounts.get(account.provider) ?? 0) > 1 &&
                    <small>{account.slot}</small>}
                </span>
                <span className="lens-rl-meter-track" aria-hidden="true">
                  {bars.map((bar) => (
                    <span key={bar.key} className="lens-rl-meter-layer" data-window={bar.key}
                      data-tone={tone(bar.percent, usage)} data-reported={bar.percent !== null}>
                      {bar.percent !== null && <span className="lens-rl-meter-fill"
                        data-positive={bar.percent > 0} style={{ width: `${bar.percent}%` }} />}
                    </span>
                  ))}
                </span>
              </span>
            </Tooltip>
          );
        })}
      </button>
    </TooltipProvider>
  );
}
