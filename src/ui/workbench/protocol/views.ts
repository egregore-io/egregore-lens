import type {
  OpenPaneInput,
  PaneParams,
  SlotChrome,
  WorkbenchSlotId,
} from "./panes";
import {
  createPaneInputForContribution,
  defaultPaneIdForContribution,
  extensionPaneContributionId,
  paneContributionIdForPane,
} from "./paneContributions";
import { defaultChromeForSlot } from "./panes";
import {
  findActiveWorkbenchPane,
  type WorkbenchPaneState,
} from "./activePane";

export type WorkbenchPanelMode =
  | "available"
  | "locked-closed"
  | "locked-open";

export type WorkbenchPanelCapabilities = {
  maximize?: boolean;
  resize?: boolean;
  toggle?: boolean;
};

export type WorkbenchViewSlotPolicy = {
  capabilities?: WorkbenchPanelCapabilities;
  mode: WorkbenchPanelMode;
};

export type WorkbenchViewPaneRequest = {
  chrome?: SlotChrome;
  closable?: boolean;
  contributionId: string;
  extensionId?: string;
  extensionSurfaceId?: string;
  focus?: boolean;
  id?: string;
  params?: PaneParams;
  pinned?: boolean;
  slot?: WorkbenchSlotId;
  title?: string;
};

export type WorkbenchViewDefinition = {
  closeContributionIds?: readonly string[];
  exclusiveSlots?: readonly WorkbenchSlotId[];
  focusContributionId?: string;
  id: string;
  panes: readonly WorkbenchViewPaneRequest[];
  slots?: Partial<Record<WorkbenchSlotId, WorkbenchViewSlotPolicy>>;
  title: string;
};

const registry = new Map<string, WorkbenchViewDefinition>();

export function registerWorkbenchView(view: WorkbenchViewDefinition): void {
  registry.set(view.id, view);
}

export function unregisterWorkbenchView(viewId: string): void {
  registry.delete(viewId);
}

export function getWorkbenchView(
  viewId: string,
): WorkbenchViewDefinition | null {
  return registry.get(viewId) ?? null;
}

export function listWorkbenchViews(): WorkbenchViewDefinition[] {
  return Array.from(registry.values());
}

export function activeWorkbenchViewForState(
  state: WorkbenchPaneState,
): WorkbenchViewDefinition | null {
  const activePane = findActiveWorkbenchPane(state);
  if (!activePane) return null;
  const contributionId = paneContributionIdForPane(activePane);
  return (
    listWorkbenchViews().find((view) =>
      view.panes.some(
        (pane) =>
          pane.contributionId === contributionId || pane.id === activePane.id,
      ),
    ) ?? null
  );
}

export function createPaneInputForViewPane(
  request: WorkbenchViewPaneRequest,
  activationParams: PaneParams = {},
): OpenPaneInput | null {
  const base = createPaneInputForContribution(request.contributionId);
  if (!base) {
    return createExtensionPaneInputForViewPane(request, activationParams);
  }
  return {
    ...base,
    chrome: request.chrome ?? base.chrome,
    closable: request.closable ?? base.closable,
    ...(request.extensionId !== undefined
      ? { extensionId: request.extensionId }
      : {}),
    ...(request.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: request.extensionSurfaceId }
      : {}),
    focus: request.focus ?? base.focus,
    id: request.id ?? base.id,
    params: {
      ...base.params,
      ...request.params,
      ...activationParams,
    },
    pinned: request.pinned ?? base.pinned,
    slot: request.slot ?? base.slot,
    title: request.title ?? base.title,
  };
}

function createExtensionPaneInputForViewPane(
  request: WorkbenchViewPaneRequest,
  activationParams: PaneParams,
): OpenPaneInput | null {
  if (!request.extensionId || !request.extensionSurfaceId) return null;
  const slot = request.slot ?? "right";
  const contributionId =
    request.contributionId === "extension"
      ? extensionPaneContributionId(request.extensionId, request.extensionSurfaceId)
      : request.contributionId;
  const params = {
    ...request.params,
    ...activationParams,
  };
  return {
    chrome: request.chrome ?? defaultChromeForSlot(slot),
    closable: request.closable,
    componentId: contributionId,
    extensionId: request.extensionId,
    extensionSurfaceId: request.extensionSurfaceId,
    focus: request.focus ?? true,
    id: request.id ?? defaultPaneIdForContribution(contributionId),
    kind: "extension",
    params,
    pinned: request.pinned,
    slot,
    title: request.title ?? "Extension",
  };
}

export function viewPaneIds(view: WorkbenchViewDefinition): Set<string> {
  return new Set(
    view.panes.map(
      (pane) => pane.id ?? defaultPaneIdForContribution(pane.contributionId),
    ),
  );
}
