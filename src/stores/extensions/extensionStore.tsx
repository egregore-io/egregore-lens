import { useCallback } from "react";
import type {
  ExtensionRailContribution,
  ExtensionSurfaceContribution,
  RegisteredExtension,
} from "@/ports";
import type { PaneParams, WorkbenchPane } from "@/ui/workbench/protocol";
import { useWindowPort } from "@/stores/workbench/windows";
import { useLayoutPort } from "@/stores/workbench/layout";
import {
  getRegisteredExtensionSurface,
  listRegisteredProjectDashboardWidgets,
  listRegisteredExtensions,
  listRegisteredExtensionRailContributions,
  listRegisteredExtensionSurfaces,
} from "./extensionHost";

const RAIL_SLOT = "left";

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

export function listProjectDashboardWidgets() {
  return listRegisteredProjectDashboardWidgets();
}

export function getExtensionSurface(
  extensionId: string,
  surfaceId: string,
): {
  extension: BundledExtension;
  surface: ExtensionSurfaceContribution;
} | null {
  return getRegisteredExtensionSurface(extensionId, surfaceId);
}

export function useOpenExtensionSurface() {
  const windows = useWindowPort();
  const layout = useLayoutPort();
  return useCallback(
    (
      extensionId: string,
      surfaceId: string,
      params: PaneParams = {},
      placement?: Partial<Pick<WorkbenchPane, "slot" | "chrome" | "title">>,
    ) => {
      const match = getExtensionSurface(extensionId, surfaceId);
      if (!match) return null;
      const slot = placement?.slot ?? match.surface.preferredSlot;
      const chrome = placement?.chrome ?? match.surface.preferredChrome;
      const title = placement?.title ?? match.surface.label;
      const paneId = extensionPaneId(extensionId, surfaceId, slot);
      if (shouldOpenAsTiledSurface(slot, chrome)) {
        return layout.openSurface({
          extensionId,
          extensionSurfaceId: surfaceId,
          kind: "extension",
          params,
          placement: "tab",
          regionAffinity: slot,
          // The surface's declared claim travels with every open, so callers
          // never need to know whether it owns its panel.
          ...(match.surface.regionClaim === "exclusive"
            ? { regionClaim: "exclusive" as const }
            : {}),
          // Same for the companion contract: the declared sibling owner rides
          // the open input, and the layout layer enforces the lifetime.
          ...(match.surface.companionOf
            ? {
                companionOf: {
                  extensionId,
                  extensionSurfaceId: match.surface.companionOf,
                },
              }
            : {}),
          surfaceId: paneId,
          title,
        });
      }
      // Rail compatibility path: left-slot extension panes still live in
      // WindowPort until view panes migrate into rail composition seeds, but
      // TiledWorkbench renders them through RailContract.
      windows.openPane({
        chrome,
        componentId: surfaceId,
        extensionSurfaceId: surfaceId,
        extensionId,
        focus: true,
        id: paneId,
        kind: "extension",
        params,
        slot: placement?.slot ?? match.surface.preferredSlot,
        surfaceId,
        title,
      });
      return paneId;
    },
    [layout, windows],
  );
}

function shouldOpenAsTiledSurface(
  slot: WorkbenchPane["slot"],
  chrome: WorkbenchPane["chrome"],
): boolean {
  return slot !== RAIL_SLOT && chrome !== "floating";
}

export function useOpenWorkbenchChat() {
  const layout = useLayoutPort();
  return useCallback(
    (sessionId?: string | null, title?: string) =>
      layout.openSurface({
        kind: "chat",
        placement: "tab",
        regionAffinity: "main",
        sessionId: sessionId ?? undefined,
        title: title || "Chat",
      }),
    [layout],
  );
}

export function extensionPaneId(
  extensionId: string,
  surfaceId: string,
  slot?: string,
): string {
  return slot
    ? `extension:${extensionId}:${surfaceId}:${slot}`
    : `extension:${extensionId}:${surfaceId}`;
}
