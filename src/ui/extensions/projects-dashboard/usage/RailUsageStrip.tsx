import { Gauge } from "lucide-react";
import { useUsage } from "@/ports/usage/UsagePort";
import { Tooltip, TooltipProvider } from "@/ui/design/primitives";
import { openOverlay } from "@/ui/extensions/host";
import { registerUsageQuickViewOverlay } from "./UsageQuickViewOverlay";
import { UsageProviderMark } from "./UsageProviderMark";
import { buildRailVendorMeters, useUsageClock } from "./usagePresentation";
import "./usage.css";

/** Compact monochrome vendor usage strip contributed by `lens.cli-manager`
 *  into the generic left-rail footer plugin seat (v27 B-068 / B-069).
 *  Shows one wordless 3px allowance bar per vendor (tightest enabled account
 *  governing) with rich hover tooltip; clicking opens the centered Usage
 *  quick-view modal inside OverlayHost. */
export function RailUsageStrip() {
  const usage = useUsage();
  const now = useUsageClock();
  const meters = buildRailVendorMeters(usage, now);

  const openQuickView = (trigger: HTMLButtonElement) => {
    registerUsageQuickViewOverlay();
    openOverlay(
      { kind: "usage-quick-view" },
      { replace: true, returnFocusTo: trigger },
    );
  };

  if (meters.length === 0) {
    return (
      <button
        type="button"
        className="lens-rl-usage is-empty"
        aria-label="Open usage quick view"
        onClick={(event) => openQuickView(event.currentTarget)}
      >
        <Gauge size={13} aria-hidden="true" />
        <span className="lens-rl-usage-empty">
          {usage.loading ? "Checking usage…" : "Usage"}
        </span>
      </button>
    );
  }

  return (
    <TooltipProvider>
      <button
        type="button"
        className="lens-rl-usage"
        aria-label="Open usage quick view"
        onClick={(event) => openQuickView(event.currentTarget)}
      >
        {meters.map((meter) => {
          const widthPct =
            meter.percentLeft === null
              ? 0
              : Math.max(0, Math.min(100, Math.round(meter.percentLeft)));
          return (
            <Tooltip key={meter.provider} side="top" label={meter.tooltip}>
              <span
                className="lens-rl-meter"
                data-provider={meter.provider}
                data-tone={meter.tone}
                aria-label={meter.tooltip}
              >
                <span className="lens-rl-meter-mark" aria-hidden="true">
                  <UsageProviderMark provider={meter.provider} size={12} monochrome />
                </span>
                <span className="lens-rl-meter-track" aria-hidden="true">
                  <span
                    className="lens-rl-meter-fill"
                    style={{ width: `${widthPct}%` }}
                  />
                </span>
              </span>
            </Tooltip>
          );
        })}
      </button>
    </TooltipProvider>
  );
}
