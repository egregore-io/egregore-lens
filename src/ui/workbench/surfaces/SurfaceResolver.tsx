import { useMemo, useRef, useState, type ReactNode } from "react";
import { ViewTransition } from "@/ui/design/primitives";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import {
  surfaceContractFor,
  type BuildSurfaceContractFromInstanceInput,
  type SurfaceContract,
} from "@/ui/workbench/contracts";
import type { SurfaceInstanceStateContract } from "@/ui/workbench/contracts";
import { useSurfaceInstanceStateContract } from "@/stores/workbench/engine";
import { getSurfaceContribution } from "./surfaceRegistry";

const EMPTY_EPHEMERAL_STATE: SurfaceInstanceStateContract["snapshot"] =
  Object.freeze({});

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
  return <ResolvedSurface key={surface.id} surface={surface} options={options} />;
}

/**
 * Resolve an ephemeral overlay SurfaceInstance (not mounted in the tiled layout
 * store, e.g. FloatingChatWindow) with local instance state instead of
 * layout-reconciled state.
 */
export function resolveEphemeralSurface(
  surface: SurfaceInstance,
  options: ResolveSurfaceOptions = false,
): ReactNode {
  return (
    <EphemeralResolvedSurface key={surface.id} surface={surface} options={options} />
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
        No surface registered for kind “{surface.kind}”.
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

function EphemeralResolvedSurface({
  surface,
  options,
}: {
  surface: SurfaceInstance;
  options: ResolveSurfaceOptions;
}) {
  const [snapshot, setSnapshot] = useState<
    SurfaceInstanceStateContract["snapshot"]
  >(EMPTY_EPHEMERAL_STATE);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const instanceState = useMemo<SurfaceInstanceStateContract>(
    () => ({
      get snapshot() {
        return snapshotRef.current;
      },
      patch(patch) {
        setSnapshot((current) => {
          const next = { ...current, ...patch };
          snapshotRef.current = next;
          return next;
        });
      },
      reset() {
        snapshotRef.current = EMPTY_EPHEMERAL_STATE;
        setSnapshot(EMPTY_EPHEMERAL_STATE);
      },
    }),
    [snapshot],
  );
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
