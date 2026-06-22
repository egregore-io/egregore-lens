import { useCallback } from "react";
import type {
  ExtensionRailContribution,
  ExtensionSurfaceContribution,
  RegisteredExtension,
} from "@/ports";
import type {
  PaneParams,
  RegionId,
  SurfaceOpenInput,
  WorkbenchPane,
} from "@/ui/workbench/protocol";
import { useWindowPort } from "@/stores/workbench/windows";
import { useLayoutPort } from "@/stores/workbench/layout";
import {
  getRegisteredExtensionSurface,
  listRegisteredProjectDashboardWidgets,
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

/** Input bag for `buildExtensionSurfaceOpenInput`. */
export type ExtensionSurfaceOpenInputArgs = {
  extensionId: string;
  surfaceId: string;
  paneId: string;
  params: PaneParams;
  title?: string;
  regionAffinity?: RegionId;
};

/**
 * Pure factory: builds the `SurfaceOpenInput` for a tiled extension surface.
 * Returns null when the surface is not registered.
 *
 * Exclusive surfaces always carry a `close-surface` exit for the paneId so
 * Task 5's gate (exit required on every exclusive claim) is satisfied.
 */
export function buildExtensionSurfaceOpenInput(
  args: ExtensionSurfaceOpenInputArgs,
): SurfaceOpenInput | null {
  const { extensionId, surfaceId, paneId, params, title, regionAffinity } =
    args;
  const match = getExtensionSurface(extensionId, surfaceId);
  if (!match) return null;

  const isExclusive = match.surface.regionClaim === "exclusive";

  return {
    extensionId,
    extensionSurfaceId: surfaceId,
    kind: "extension",
    params,
    placement: "tab",
    regionAffinity: regionAffinity ?? match.surface.preferredSlot,
    // The surface's declared header inset travels with every open so the frame
    // can apply the offset structurally. Without this the SurfaceInstance never
    // learns it occupies "offset" and a main extension surface (e.g. the
    // projects dashboard) renders UNDER the header — the bug this gate exists
    // to prevent. The conformance gate guarantees match.surface declares it.
    ...(match.surface.headerInset !== undefined
      ? { headerInset: match.surface.headerInset }
      : {}),
    // The surface's declared claim travels with every open, so callers
    // never need to know whether it owns its panel.
    ...(isExclusive ? { regionClaim: "exclusive" as const } : {}),
    // Exclusive extension surfaces close themselves on exit.
    ...(isExclusive
      ? { exit: { kind: "close-surface" as const, surfaceId: paneId } }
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
    title: title ?? match.surface.label,
  };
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
      const paneId = extensionPaneId(extensionId, surfaceId, slot);
      if (shouldOpenAsTiledSurface(chrome)) {
        const input = buildExtensionSurfaceOpenInput({
          extensionId,
          surfaceId,
          paneId,
          params,
          title: placement?.title ?? match.surface.label,
          regionAffinity: slot,
        });
        if (!input) return null;
        return layout.openSurface(input);
      }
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
        title: placement?.title ?? match.surface.label,
      });
      return paneId;
    },
    [layout, windows],
  );
}

function shouldOpenAsTiledSurface(
  chrome: WorkbenchPane["chrome"],
): boolean {
  return chrome !== "floating";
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
