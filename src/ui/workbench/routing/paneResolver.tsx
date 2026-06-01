import type { ReactNode } from "react";
import type { PaneResolver } from "@/ports";
import {
  paneContributionIdForPane,
  resolvePaneContribution,
} from "@/ui/workbench/protocol";
import { useWindowPort } from "@/stores/workbench/windows";
import type { WorkbenchPane } from "@/ui/workbench/protocol";

export function usePaneResolver(): PaneResolver {
  const windows = useWindowPort();
  return (pane) => resolvePane(pane, windows.updatePaneParams);
}

export const resolvePane = (
  pane: WorkbenchPane,
  updatePaneParams?: (paneId: string, params: Record<string, unknown>) => void,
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
    <div className="flex h-full w-full items-center justify-center bg-card text-xs text-muted-foreground">
      Unknown pane: {pane.title} ({paneContributionId})
    </div>
  );
}

export function renderPane(pane: WorkbenchPane): ReactNode {
  return resolvePane(pane);
}
