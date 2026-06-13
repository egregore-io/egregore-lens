import type { CSSProperties, ReactNode } from "react";
import type { RailContract } from "@/ui/workbench/contracts";
import { cn } from "@/lib/utils";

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
      {children}
    </div>
  );
}

function railBackdrop(contract: RailContract) {
  return contract.composition.backdrop;
}
