import type { ReactNode } from "react";
import type { PaneResolver } from "@/ports";
import { getPaneContribution } from "@/ui/workbench/protocol";
import { renderExtensionSurfacePane } from "@/stores/extensions";
import { useWindowPort } from "@/stores/workbench/windows";
import type {
  SlotKind,
  WorkbenchPane,
  WorkbenchSlotId,
} from "@/ui/workbench/protocol";

export function usePaneResolver(): PaneResolver {
  const windows = useWindowPort();
  return (pane) => resolvePane(pane, windows.updatePaneParams);
}

export const resolvePane = (
  pane: WorkbenchPane,
  updatePaneParams?: (paneId: string, params: Record<string, unknown>) => void,
) => {
  if (pane.kind === "extension" && updatePaneParams) {
    const rendered = renderExtensionSurfacePane(pane, updatePaneParams);
    if (rendered) return rendered;
  }
  const paneContributionId = pane.componentId ?? pane.surfaceId ?? pane.kind;
  const contribution = getPaneContribution(paneContributionId);
  if (!contribution) {
    return <UnknownPane pane={pane} paneContributionId={paneContributionId} />;
  }
  const Render = contribution.Render;
  return (
    <Render
      active={pane.active}
      pane={pane}
      paneId={paneContributionId}
      slot={legacySlotForWorkbenchSlot(pane.slot)}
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

function legacySlotForWorkbenchSlot(slot: WorkbenchSlotId): SlotKind {
  if (slot === "left") return "rail";
  if (slot === "right") return "side";
  if (slot === "bottom") return "dock";
  return "center";
}

export function renderPane(pane: WorkbenchPane): ReactNode {
  return resolvePane(pane);
}
