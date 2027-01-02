import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import type { PaneResolver } from "@/ports";
import "./paneResolver.css";
import { SurfacePending } from "@/ui/design/primitives/display/SurfacePending";
import {
  isRegistryLoading,
  paneContributionIdForPane,
  resolvePaneContribution,
  subscribePaneContribution,
  subscribeRegistryLoading,
  type PaneContribution,
} from "@/ui/workbench/protocol";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import type {
  RailContract,
  SurfaceContract,
} from "@/ui/workbench/contracts";
import type { SurfaceUpdateOptions, WorkbenchPane } from "@/ui/workbench/protocol";

const PANE_PENDING = Symbol("pane-contribution-pending");
type PaneSnapshot = PaneContribution | typeof PANE_PENDING | null;

export function usePaneResolver(): PaneResolver {
  const layout = useLayoutPortOptional();
  return (pane) => resolvePane(pane, layout?.updateLeftRailPaneParams);
}

export const resolvePane = (
  pane: WorkbenchPane,
  updatePaneParams?: (
    paneId: string,
    params: Record<string, unknown>,
    options?: SurfaceUpdateOptions,
  ) => void,
  contract?: SurfaceContract,
  railContract?: RailContract,
) => (
  <ResolvedPane
    pane={pane}
    updatePaneParams={updatePaneParams}
    contract={contract}
    railContract={railContract}
  />
);

function ResolvedPane({
  pane,
  updatePaneParams,
  contract,
  railContract,
}: {
  pane: WorkbenchPane;
  updatePaneParams?: (
    paneId: string,
    params: Record<string, unknown>,
    options?: SurfaceUpdateOptions,
  ) => void;
  contract?: SurfaceContract;
  railContract?: RailContract;
}) {
  const paneContributionId = paneContributionIdForPane(pane);
  const subscribe = useCallback(
    (listener: () => void) => {
      const offPane = subscribePaneContribution(paneContributionId, listener);
      const offLoading = subscribeRegistryLoading(listener);
      return () => {
        offPane();
        offLoading();
      };
    },
    [paneContributionId],
  );
  const getSnapshot = useCallback<() => PaneSnapshot>(
    () =>
      resolvePaneContribution(pane) ??
      (isRegistryLoading() ? PANE_PENDING : null),
    [pane],
  );
  const contribution = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  if (contribution === PANE_PENDING) {
    return <SurfacePending />;
  }
  if (!contribution) {
    return <UnknownPane pane={pane} paneContributionId={paneContributionId} />;
  }
  const Render = contribution.Render;
  return (
    <Render
      active={pane.active}
      contract={contract}
      railContract={railContract}
      pane={pane}
      paneId={paneContributionId}
      slot={pane.slot}
      updatePaneParams={updatePaneParams}
    />
  );
}

function UnknownPane({
  pane,
  paneContributionId,
}: {
  pane: WorkbenchPane;
  paneContributionId: string;
}) {
  const reason = pane.extensionId
    ? `Extension "${pane.extensionId}" (${pane.extensionSurfaceId ?? paneContributionId}) is not loaded.`
    : `No registered view for "${paneContributionId}".`;
  return (
    <div className="lens-pane-unknown" data-pane-id={paneContributionId} title={pane.title}>
      <div>This view isn&apos;t available right now.</div>
      <div className="lens-surface-missing-reason">{reason}</div>
    </div>
  );
}

export function renderPane(pane: WorkbenchPane): ReactNode {
  return resolvePane(pane);
}
