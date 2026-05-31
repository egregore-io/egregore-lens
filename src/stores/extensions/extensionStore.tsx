import { useCallback } from "react";
import type {
  ExtensionRailContribution,
  ExtensionSurfaceContribution,
  RegisteredExtension,
} from "@/ports/ExtensionPort";
import type {
  PaneParams,
  WorkbenchPane,
} from "@/workbench/protocol";
import { useWindowPort } from "@/stores/windows";
import {
  getRegisteredExtensionSurface,
  listRegisteredExtensions,
  listRegisteredExtensionRailContributions,
  listRegisteredExtensionSurfaces,
} from "./extensionHost";

export type BundledExtension = RegisteredExtension;

export function listBundledExtensions(): BundledExtension[] {
  return listRegisteredExtensions();
}

export function listExtensionSurfaces(): Array<{
  extension: BundledExtension;
  surface: ExtensionSurfaceContribution;
}> {
  return listRegisteredExtensionSurfaces();
}

export function listExtensionRailContributions(): Array<{
  extension: BundledExtension;
  rail: ExtensionRailContribution;
}> {
  return listRegisteredExtensionRailContributions();
}

export function getExtensionSurface(
  extensionId: string,
  surfaceId: string,
): { extension: BundledExtension; surface: ExtensionSurfaceContribution } | null {
  return getRegisteredExtensionSurface(extensionId, surfaceId);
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
