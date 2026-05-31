import { useCallback, type ComponentType } from "react";
import { ClipboardList } from "lucide-react";
import type {
  PaneParams,
  SlotChrome,
  WorkbenchPane,
  WorkbenchSlotId,
} from "@/workbench/protocol";
import { useWindowPort } from "@/stores/windows";
import {
  ActionBoardHeaderControls,
  ActionBoardSurface,
} from "@/extensions/action-board/ActionBoardSurface";

export interface ExtensionSurfaceContribution {
  id: string;
  label: string;
  description: string;
  HeaderControls?: ComponentType<ExtensionHeaderControlsProps>;
  preferredChrome: SlotChrome;
  preferredSlot: WorkbenchSlotId;
  Render: ComponentType<ExtensionSurfaceRenderProps>;
}

export type ExtensionHeaderControlsProps = {
  pane: WorkbenchPane;
  updateParams: (params: PaneParams) => void;
};

export type ExtensionSurfaceRenderProps = {
  extension: BundledExtension;
  pane: WorkbenchPane;
  surface: ExtensionSurfaceContribution;
  updateParams: (params: PaneParams) => void;
};

export interface BundledExtension {
  id: string;
  name: string;
  description: string;
  status: "installed" | "planned";
  Icon: ComponentType<{ className?: string }>;
  surfaces: ExtensionSurfaceContribution[];
  sources?: Array<{
    id: string;
    label: string;
    status: "manual-link" | "planned-sync";
  }>;
}

const bundledExtensions: BundledExtension[] = [
  {
    id: "lens.action-board",
    name: "Action Board",
    description:
      "A local persisted board for human, agent, workflow, and Linear-linked action items.",
    status: "installed",
    Icon: ClipboardList,
    surfaces: [
      {
        id: "action-board",
        label: "Action Board",
        description:
          "List, Kanban, Calendar, and Projects views over persisted action items.",
        HeaderControls: ActionBoardHeaderControls,
        preferredChrome: "main",
        preferredSlot: "main",
        Render: ActionBoardSurface,
      },
    ],
    sources: [
      { id: "linear", label: "Linear", status: "manual-link" },
      { id: "ticktick", label: "TickTick", status: "planned-sync" },
    ],
  },
];

export function listBundledExtensions(): BundledExtension[] {
  return bundledExtensions;
}

export function listExtensionSurfaces(): Array<{
  extension: BundledExtension;
  surface: ExtensionSurfaceContribution;
}> {
  return bundledExtensions.flatMap((extension) =>
    extension.surfaces.map((surface) => ({ extension, surface })),
  );
}

export function getExtensionSurface(
  extensionId: string,
  surfaceId: string,
): { extension: BundledExtension; surface: ExtensionSurfaceContribution } | null {
  const extension = bundledExtensions.find((item) => item.id === extensionId);
  const surface = extension?.surfaces.find((item) => item.id === surfaceId);
  return extension && surface ? { extension, surface } : null;
}

export function renderExtensionSurfacePane(
  pane: WorkbenchPane,
  updateParams: (paneId: string, params: PaneParams) => void,
) {
  if (!pane.extensionId || !pane.surfaceId) return null;
  const match = getExtensionSurface(pane.extensionId, pane.surfaceId);
  if (!match) return null;
  const Render = match.surface.Render;
  return (
    <Render
      extension={match.extension}
      pane={pane}
      surface={match.surface}
      updateParams={(params) => updateParams(pane.id, params)}
    />
  );
}

export function useOpenExtensionSurface() {
  const windows = useWindowPort();
  return useCallback(
    (
      extensionId: string,
      surfaceId: string,
      params: PaneParams = {},
      placement?: Partial<Pick<WorkbenchPane, "slot" | "chrome" | "title">>,
    ) => {
      const match = getExtensionSurface(extensionId, surfaceId);
      if (!match) return null;
      const paneId = extensionPaneId(extensionId, surfaceId);
      windows.openPane({
        chrome: placement?.chrome ?? match.surface.preferredChrome,
        componentId: surfaceId,
        extensionId,
        focus: true,
        id: paneId,
        kind: "extension",
        params,
        slot: placement?.slot ?? match.surface.preferredSlot,
        surfaceId,
        title: placement?.title ?? match.surface.label,
      });
      return paneId;
    },
    [windows],
  );
}

export function extensionPaneId(extensionId: string, surfaceId: string): string {
  return `extension:${extensionId}:${surfaceId}`;
}
