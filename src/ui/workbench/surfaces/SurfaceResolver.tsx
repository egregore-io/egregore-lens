import type { ReactNode } from "react";
import { ViewTransition } from "@/ui/design/primitives";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import {
  surfaceContractFor,
  type BuildSurfaceContractFromInstanceInput,
  type SurfaceContract,
} from "@/ui/workbench/contracts";
import type { SurfaceInstanceStateContract } from "@/ui/workbench/contracts";
import { useSurfaceInstanceStateContract } from "@/stores/workbench/engine";
import { RegionErrorBoundary } from "../layout/RegionErrorBoundary";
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
  return (
    <RegionErrorBoundary key={surface.id} label={`Surface ${surface.id}`}>
      <ResolvedSurface surface={surface} options={options} />
    </RegionErrorBoundary>
  );
}

function renderResolvedContribution(
  surface: SurfaceInstance,
  options: ResolveSurfaceOptions,
  instanceState: SurfaceInstanceStateContract,
): ReactNode {
  const { active, contract } = resolveSurfaceContract(
    surface,
    options,
    instanceState,
  );
  const contribution = getSurfaceContribution(surface.kind);
  if (!contribution) {
    return (
      <div className="lens-surface-missing" data-surface-kind={surface.kind}>
        This view isn&apos;t available right now.
      </div>
    );
  }
  // Slide + fade each surface in when it mounts/swaps. Keyed by surface id so a
  // swap re-triggers the animation; a same-surface re-render does not. This is
  // the single seam for tiled, maximized and floating surfaces.
  return (
    <ViewTransition fill>
      {contribution.render({ surface, active, contract })}
    </ViewTransition>
  );
}

function ResolvedSurface({
  surface,
  options,
}: {
  surface: SurfaceInstance;
  options: ResolveSurfaceOptions;
}) {
  const instanceState = useSurfaceInstanceStateContract(surface.id);
  return renderResolvedContribution(surface, options, instanceState);
}

export function resolveSurfaceContract(
  surface: SurfaceInstance,
  options: ResolveSurfaceOptions = false,
  instanceState: SurfaceInstanceStateContract,
) {
  const active = typeof options === "boolean" ? options : options.active ?? false;
  if (typeof options !== "boolean" && options.contract) {
    return {
      active,
      contract:
        options.contract.instanceState === instanceState
          ? options.contract
          : { ...options.contract, instanceState },
    };
  }
  const contractContext =
    typeof options === "boolean" ? undefined : options.contractContext;
  return {
    active,
    contract: surfaceContractFor({
      surface,
      active,
      ...(contractContext ?? {}),
      instanceState,
    }),
  };
}
