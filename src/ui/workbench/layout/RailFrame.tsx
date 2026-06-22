import type { CSSProperties, ReactNode } from "react";
import type { RailContract } from "@/ui/workbench/contracts";
import { cn } from "@/lib/utils";
import { RegionErrorBoundary } from "./RegionErrorBoundary";

// Rail region wrapper. The user leaves a takeover via the nav Back button (the
// single, canonical exit) — frames never render their own exit control.
export function RailFrame({
  children,
  contract,
}: {
  children: ReactNode;
  contract: RailContract;
}) {
  return (
    <div
      className={cn("lens-rail-frame", contract.chrome.safeAreaClassName)}
      data-rail-backdrop={railBackdrop(contract)}
      data-rail-composition={contract.composition.kind}
      data-rail-controls={contract.chrome.controls}
      data-rail-id={contract.id}
      style={contract.chrome.region.styleVars as CSSProperties}
    >
      {/* Contain a rail crash (e.g. the radix ScrollArea "Maximum update depth" loop) to the rail
          so it can't white-screen the whole app. resetKey re-tries when the rail identity changes. */}
      <RegionErrorBoundary label="Rail" resetKey={contract.id}>
        {children}
      </RegionErrorBoundary>
    </div>
  );
}

function railBackdrop(contract: RailContract) {
  return contract.composition.backdrop;
}
