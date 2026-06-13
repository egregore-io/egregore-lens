import type { ReactNode } from "react";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import {
  buildSurfaceContractFromInstance,
  type BuildSurfaceContractFromInstanceInput,
  type SurfaceContract,
} from "@/ui/workbench/contracts";
import { getSurfaceContribution } from "./surfaceRegistry";

export type ResolveSurfaceOptions =
  | boolean
  | {
      active?: boolean;
      contract?: SurfaceContract;
      contractContext?: Omit<
        BuildSurfaceContractFromInstanceInput,
        "active" | "surface"
      >;
    };

// Resolve a mounted SurfaceInstance to its rendered node via the registry. This
// is the single seam features pass through; the generic tiling renderer takes
// this as its injected `renderSurface` and never imports features itself.
export function resolveSurface(
  surface: SurfaceInstance,
  options: ResolveSurfaceOptions = false,
): ReactNode {
  const { active, contract } = resolveSurfaceContract(surface, options);
  const contribution = getSurfaceContribution(surface.kind);
  if (!contribution) {
    return (
      <div className="lens-surface-missing" data-surface-kind={surface.kind}>
        No surface registered for kind “{surface.kind}”.
      </div>
    );
  }
  return contribution.render({ surface, active, contract });
}

export function resolveSurfaceContract(
  surface: SurfaceInstance,
  options: ResolveSurfaceOptions = false,
) {
  const active = typeof options === "boolean" ? options : options.active ?? false;
  if (typeof options !== "boolean" && options.contract) {
    return { active, contract: options.contract };
  }
  const contractContext =
    typeof options === "boolean" ? undefined : options.contractContext;
  return {
    active,
    contract: buildSurfaceContractFromInstance({
      surface,
      active,
      ...(contractContext ?? {}),
    }),
  };
}
