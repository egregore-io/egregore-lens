import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import { ViewTransition } from "@/ui/design/primitives";
import { SurfacePending } from "@/ui/design/primitives/display/SurfacePending";
import {
  isRegistryLoading,
  subscribeRegistryLoading,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";
import {
  surfaceContractFor,
  type BuildSurfaceContractFromInstanceInput,
  type SurfaceContract,
} from "@/ui/workbench/contracts";
import type { SurfaceInstanceStateContract } from "@/ui/workbench/contracts";
import { useOptionalSurfaceInstanceStateContract } from "@/stores/workbench/engine";
import { RegionErrorBoundary } from "../layout/RegionErrorBoundary";
import {
  getSurfaceContribution,
  subscribeSurfaceContribution,
} from "./surfaceRegistry";
import type { SurfaceContribution } from "./types";

const SURFACE_PENDING = Symbol("surface-contribution-pending");
type SurfaceSnapshot = SurfaceContribution | typeof SURFACE_PENDING | null;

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

function renderMissingSurface(surface: SurfaceInstance, reason: string): ReactNode {
  return (
    <div className="lens-surface-missing" data-surface-kind={surface.kind}>
      <div>This view isn&apos;t available right now.</div>
      <div className="lens-surface-missing-reason">{reason}</div>
    </div>
  );
}

function missingSurfaceReason(surface: SurfaceInstance): string {
  if (surface.extensionId) {
    return `Extension "${surface.extensionId}" (${surface.extensionSurfaceId ?? surface.kind}) is not loaded.`;
  }
  return `No registered view for "${surface.kind}".`;
}

function renderResolvedContribution(
  surface: SurfaceInstance,
  options: ResolveSurfaceOptions,
  instanceState: SurfaceInstanceStateContract,
  contribution: SurfaceSnapshot,
): ReactNode {
  if (contribution === SURFACE_PENDING) {
    return <SurfacePending />;
  }
  if (!contribution) {
    return renderMissingSurface(surface, missingSurfaceReason(surface));
  }
  const { active, contract } = resolveSurfaceContract(
    surface,
    options,
    instanceState,
  );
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
  const subscribe = useCallback(
    (listener: () => void) => {
      const offKind = subscribeSurfaceContribution(surface.kind, listener);
      const offLoading = subscribeRegistryLoading(listener);
      return () => {
        offKind();
        offLoading();
      };
    },
    [surface.kind],
  );
  const getSnapshot = useCallback<() => SurfaceSnapshot>(
    () =>
      getSurfaceContribution(surface.kind) ??
      (isRegistryLoading() ? SURFACE_PENDING : null),
    [surface.kind],
  );
  const contribution = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const instanceState = useOptionalSurfaceInstanceStateContract(surface.id);
  if (!instanceState) {
    return renderMissingSurface(surface, "Its saved state could not be opened.");
  }
  return renderResolvedContribution(surface, options, instanceState, contribution);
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
