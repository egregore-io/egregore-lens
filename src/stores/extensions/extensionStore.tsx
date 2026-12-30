import { useCallback } from "react";
import type {
  LayoutPort,
  ExtensionRailContribution,
  ExtensionSurfaceContribution,
  RegisteredExtension,
} from "@/ports";
import type {
  ChatPaneBinding,
  PaneParams,
  RegionId,
  SurfaceOpenInput,
  WorkbenchPane,
} from "@/ui/workbench/protocol";
import { chatPaneBindingSurfaceId } from "@/ui/workbench/protocol";
import type { PaneContextBinding } from "@/ui/workbench/protocol/paneContextBinding";
import { useLayoutPort, useLayoutPortOptional } from "@/stores/workbench/layout";
import type { NavProvenance } from "@/ui/workbench/contracts/conformanceGate";
import {
  getRegisteredExtensionSurface,
  listRegisteredProjectDashboardWidgets,
  listRegisteredExtensions,
  listRegisteredExtensionRailContributions,
  listRegisteredExtensionSurfaces,
} from "./extensionHost";
import { isCoreModuleId } from "./coreModules";

export type BundledExtension = RegisteredExtension;

export function listBundledExtensions(): BundledExtension[] {
  return listRegisteredExtensions();
}

/** Optional plugins shown in the Plugin Store (excludes core Lens modules like Nexus). */
export function listPluginStoreExtensions(): BundledExtension[] {
  return listRegisteredExtensions().filter((extension) => !isCoreModuleId(extension.id));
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
  chatBinding?: ChatPaneBinding;
  placement?: SurfaceOpenInput["placement"];
  title?: string;
  regionAffinity?: RegionId;
  /** C16 descriptive pane context, threaded onto the OWNER open input only
   * (companions never receive it unless a later contract says so). */
  paneContextBinding?: PaneContextBinding;
};

export type ExtensionSurfaceOpenInputsArgs = Omit<
  ExtensionSurfaceOpenInputArgs,
  "paneId"
>;

export type ExtensionSurfacePlacement = Partial<
  Pick<WorkbenchPane, "slot" | "chrome" | "title">
> & {
  chatBinding?: ChatPaneBinding;
  navProvenance?: NavProvenance;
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
  const {
    extensionId,
    surfaceId,
    paneId,
    params,
    chatBinding,
    placement,
    title,
    regionAffinity,
    paneContextBinding,
  } = args;
  const match = getExtensionSurface(extensionId, surfaceId);
  if (!match) return null;

  const isExclusive = match.surface.regionClaim === "exclusive";
  const resolvedPaneId = chatBinding
    ? chatPaneBindingSurfaceId(paneId, chatBinding)
    : paneId;

  return {
    extensionId,
    extensionSurfaceId: surfaceId,
    kind: "extension",
    params,
    placement: placement ?? "tab",
    regionAffinity: regionAffinity ?? match.surface.preferredSlot,
    ...(match.surface.cardinality !== undefined
      ? { cardinality: match.surface.cardinality }
      : {}),
    // The surface's declared header inset travels with every open so the frame
    // can apply the offset structurally. Without this the SurfaceInstance never
    // learns it occupies "offset" and a main extension surface (e.g. the
    // projects dashboard) renders UNDER the header — the bug this gate exists
    // to prevent. The conformance gate guarantees match.surface declares it.
    ...(params && typeof (params as Record<string, unknown>).ownsHeader === "boolean"
      ? { ownsHeader: (params as Record<string, unknown>).ownsHeader as boolean }
      : {}),
    ...(match.surface.headerInset !== undefined
      ? { headerInset: match.surface.headerInset }
      : {}),
    // Chrome presentation contract: a "chat" surface is a primary conversation
    // projection, so the rail suppresses its "Back to chat" exit.
    ...(match.surface.presentation !== undefined
      ? { presentation: match.surface.presentation }
      : {}),
    // The surface's declared claim travels with every open, so callers
    // never need to know whether it owns its panel.
    ...(match.surface.regionClaim !== undefined
      ? { regionClaim: match.surface.regionClaim }
      : {}),
    // Exclusive extension surfaces close themselves on exit.
    ...(chatBinding !== undefined ? { chatBinding } : {}),
    ...(paneContextBinding !== undefined ? { paneContextBinding } : {}),
    ...(isExclusive
      ? { exit: { kind: "close-surface" as const, surfaceId: resolvedPaneId } }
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
    surfaceId: resolvedPaneId,
    title: title ?? match.surface.label,
  };
}

export function buildExtensionSurfaceOpenInputs(
  args: ExtensionSurfaceOpenInputsArgs,
): SurfaceOpenInput[] {
  const match = getExtensionSurface(args.extensionId, args.surfaceId);
  if (!match) return [];

  const ownerSlot = args.regionAffinity ?? match.surface.preferredSlot;
  const ownerInput = buildExtensionSurfaceOpenInput({
    ...args,
    paneId: extensionPaneId(args.extensionId, args.surfaceId, ownerSlot),
    regionAffinity: ownerSlot,
  });
  if (!ownerInput) return [];

  // New session shares the Nexus dashboard surface but leaves the right
  // rail alone, including an existing roster or another open inspector.
  if (args.extensionId === "lens.nexus" && args.surfaceId === "nexus" && args.params.view === "new-agent") {
    return [ownerInput];
  }

  const companionInputs = match.extension.surfaces
    .filter((surface) => surface.companionOf === args.surfaceId)
    // Opening the Action Board leaves the right rail alone; its detail editor
    // opens only when requested (detail=1 or clicking a ticket).
    .filter(
      (surface) =>
        !(
          args.extensionId === "lens.action-board" &&
          args.surfaceId === "action-board" &&
          surface.id === "action-board-detail"
        ),
    )
    .filter((surface) => shouldOpenAsTiledSurface(surface.preferredChrome))
    .map((surface) =>
      buildExtensionSurfaceOpenInput({
        extensionId: args.extensionId,
        surfaceId: surface.id,
        paneId: extensionPaneId(
          args.extensionId,
          surface.id,
          surface.preferredSlot,
        ),
        params: args.params,
        chatBinding: args.chatBinding,
        regionAffinity: surface.preferredSlot,
      }),
    )
    .filter((input): input is SurfaceOpenInput => input !== null);

  return [ownerInput, ...companionInputs];
}

export function useOpenExtensionSurface() {
  const layout = useLayoutPort();
  return useSurfaceOpener(layout);
}

/** Embeddable controls can offer a tiled surface when their host provides a workbench layout. */
export function useOpenTiledExtensionSurface() {
  const layout = useLayoutPortOptional();
  const open = useSurfaceOpener(layout);
  return layout ? open : null;
}

function useSurfaceOpener(layout: LayoutPort | null) {
  return useCallback(
    (
      extensionId: string,
      surfaceId: string,
      params: PaneParams = {},
      placement?: ExtensionSurfacePlacement,
    ) => {
      const match = getExtensionSurface(extensionId, surfaceId);
      if (!match || !layout) return null;
      const slot = placement?.slot ?? match.surface.preferredSlot;
      const chrome = placement?.chrome ?? match.surface.preferredChrome;
      const paneId = extensionPaneId(extensionId, surfaceId, slot);
      const inputs = buildExtensionSurfaceOpenInputs({
        extensionId,
        surfaceId,
        params,
        chatBinding: placement?.chatBinding,
        title: placement?.title ?? match.surface.label,
        regionAffinity: slot,
      });
      if (inputs.length === 0) return null;
      if (!shouldOpenAsTiledSurface(chrome)) {
        return layout.openFloatingSurface(inputs[0]!) || paneId;
      }
      const openInputs =
        placement?.navProvenance === undefined
          ? inputs
          : inputs.map((input) =>
              input.regionAffinity === "main"
                ? { ...input, navProvenance: placement.navProvenance }
                : input,
            );
      const openedId = layout.openSurface(openInputs[0]!);
      for (const input of openInputs.slice(1)) {
        layout.openSurface(input);
      }
      if (openInputs.length > 1) layout.focusSurface(openedId);
      return openedId || paneId;
    },
    [layout],
  );
}

function shouldOpenAsTiledSurface(
  chrome: WorkbenchPane["chrome"],
): boolean {
  return chrome !== "floating";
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
