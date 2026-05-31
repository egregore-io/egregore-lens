import type { ReactNode } from "react";
import type { PaneResolver } from "@/ports/WindowPort";
import { getSurface } from "@/workbench/protocol";
import { renderExtensionSurfacePane } from "@/stores/extensions";
import { useWindowPort } from "@/stores/windows";
import type {
  SlotKind,
  WorkbenchPane,
  WorkbenchSlotId,
} from "@/workbench/protocol";

export function useSurfacePaneResolver(): PaneResolver {
  const windows = useWindowPort();
  return (pane) => resolveSurfacePane(pane, windows.updatePaneParams);
}

export const resolveSurfacePane = (
  pane: WorkbenchPane,
  updatePaneParams?: (paneId: string, params: Record<string, unknown>) => void,
) => {
  if (pane.kind === "extension" && updatePaneParams) {
    const rendered = renderExtensionSurfacePane(pane, updatePaneParams);
    if (rendered) return rendered;
  }
  const surfaceId = pane.componentId ?? pane.surfaceId ?? pane.kind;
  const def = getSurface(surfaceId);
  if (!def) return <UnknownPane pane={pane} surfaceId={surfaceId} />;
  const Render = def.Render;
  return (
    <Render
      active={pane.active}
      slot={legacySlotForWorkbenchSlot(pane.slot)}
      surfaceId={surfaceId}
    />
  );
};

function UnknownPane({
  pane,
  surfaceId,
}: {
  pane: WorkbenchPane;
  surfaceId: string;
}) {
  return (
    <div className="flex h-full w-full items-center justify-center bg-card text-xs text-muted-foreground">
      Unknown pane: {pane.title} ({surfaceId})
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
  return resolveSurfacePane(pane);
}
