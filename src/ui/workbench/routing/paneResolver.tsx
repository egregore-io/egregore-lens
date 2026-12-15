import type { ReactNode } from "react";
import type { PaneResolver } from "@/ports";
import "./paneResolver.css";
import {
  paneContributionIdForPane,
  resolvePaneContribution,
} from "@/ui/workbench/protocol";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import type {
  RailContract,
  SurfaceContract,
} from "@/ui/workbench/contracts";
import type { SurfaceUpdateOptions, WorkbenchPane } from "@/ui/workbench/protocol";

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
) => {
  const paneContributionId = paneContributionIdForPane(pane);
  const contribution = resolvePaneContribution(pane);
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
};

function UnknownPane({
  pane,
  paneContributionId,
}: {
  pane: WorkbenchPane;
  paneContributionId: string;
}) {
  return (
    <div className="lens-pane-unknown" data-pane-id={paneContributionId} title={pane.title}>
      This view isn&apos;t available right now.
    </div>
  );
}

export function renderPane(pane: WorkbenchPane): ReactNode {
  return resolvePane(pane);
}
