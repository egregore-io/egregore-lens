import { useEffect, useMemo } from "react";
import { useLayoutPort } from "@/stores/workbench/layout";
import { useWindowPort } from "@/stores/workbench/windows";
import { resolvePane } from "@/ui/workbench/routing";
import { activeWorkbenchViewIdFromSnapshot } from "@/ui/workbench/routing/viewActivation";
import { TiledLayout } from "@/ui/workbench/layout";
import {
  buildChromeContract,
  buildSurfaceContractFromInstance,
  createMemoryCompositionBus,
  buildRailContractFromPanes,
  regionChromeForWorkbenchChrome,
  workbenchPaneForRailSeed,
  type RailPaneSeed,
} from "@/ui/workbench/contracts";
import { getWorkbenchView, viewCompositionForView } from "@/ui/workbench/protocol";
import {
  registerDefaultSurfaces,
  resolveSurface,
} from "@/ui/workbench/surfaces";
import { surfaceKindForContribution } from "@/ui/workbench/surfaces/surfacePaneIds";
import type {
  SurfaceInstance,
  SurfaceKind,
  WorkbenchPane,
} from "@/ui/workbench/protocol";
import type {
  RailPaneRenderContext,
  SurfaceRenderContext,
} from "@/ui/workbench/layout";

// The tiling multiplexer render path. Left is now a rail contract over the
// existing left-slot pane source; main/right/bottom render structural surfaces
// through LayoutPort.
export function TiledWorkbench() {
  const port = useLayoutPort();
  const windows = useWindowPort();

  useEffect(() => {
    registerDefaultSurfaces();
  }, []);

  const chrome = buildChromeContract({ layout: port.state });
  const activeViewId = activeWorkbenchViewIdFromSnapshot();
  const compositionBus = useMemo(
    () => createMemoryCompositionBus(activeViewId ?? "workbench"),
    [activeViewId],
  );
  const activeView = activeViewId ? getWorkbenchView(activeViewId) : null;
  const activeViewRail = activeView
    ? viewCompositionForView(activeView).rails.left
    : null;
  const railContract = buildRailContractFromPanes({
    id: "left",
    label: activeViewRail?.label,
    panes: windows.slots.left,
    activePaneId: windows.activePaneId,
    header: chrome.header,
    regionChrome: regionChromeForWorkbenchChrome(chrome, "left"),
    ...(activeViewRail ? { composition: activeViewRail.composition } : {}),
    actions: {
      closePane: windows.closePane,
      focusPane: windows.focusPane,
      resize: (size) => port.resizeRegion("left", size),
    },
  });

  const renderSurface = (
    surface: SurfaceInstance,
    context: SurfaceRenderContext,
  ) =>
    resolveSurface(surface, {
      ["active"]: surface.id === port.state.activeSurfaceId,
      contractContext: {
        bus: compositionBus,
        frame: context.frame,
        header: context.header,
        layoutActions: port,
        regionId: context.regionId,
        safeAreaClassName: context.safeAreaClassName,
      },
    });

  const renderRailPane = (
    paneSeed: RailPaneSeed,
    context: RailPaneRenderContext,
  ) => {
    const pane = workbenchPaneForRailSeed(context.contract, paneSeed);
    if (!pane) {
      return (
        <div className="lens-pane-unknown">
          Unknown rail pane: {paneSeed.title ?? paneSeed.surfaceId}
        </div>
      );
    }
    const contract = buildSurfaceContractFromInstance({
      surface: surfaceInstanceForRailPane(paneSeed, pane),
      ["active"]: context.isActive,
      frame: "none",
      header: context.contract.chrome.header,
      regionId: context.contract.id,
      safeAreaClassName: context.contract.chrome.safeAreaClassName,
      bus: compositionBus,
    });
    return resolvePane(
      { ...pane, ["active"]: context.isActive },
      windows.updatePaneParams,
      contract,
      context.contract,
    );
  };

  return (
    <TiledLayout
      port={port}
      renderSurface={renderSurface}
      railContract={railContract}
      renderRailPane={renderRailPane}
    />
  );
}

function surfaceInstanceForRailPane(
  paneSeed: RailPaneSeed,
  pane: WorkbenchPane,
): SurfaceInstance {
  const contributionId = paneSeed.contributionId ?? pane.componentId ?? pane.kind;
  const kind: SurfaceKind = pane.extensionId && pane.extensionSurfaceId
    ? "extension"
    : surfaceKindForContribution(contributionId) ?? "page";
  return {
    id: paneSeed.surfaceId,
    kind,
    title: paneSeed.title ?? pane.title,
    closePolicy: paneSeed.closable === false ? "locked" : "close-leaf",
    regionAffinity: pane.slot,
    ...(paneSeed.regionClaim !== undefined
      ? { regionClaim: paneSeed.regionClaim }
      : {}),
    ...(paneSeed.companionOf !== undefined
      ? { companionOf: paneSeed.companionOf }
      : {}),
    ...(pane.sessionId !== undefined ? { sessionId: pane.sessionId } : {}),
    ...(pane.associations !== undefined ? { associations: pane.associations } : {}),
    ...(pane.extensionId !== undefined ? { extensionId: pane.extensionId } : {}),
    ...(pane.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: pane.extensionSurfaceId }
      : {}),
    ...(pane.params !== undefined ? { params: pane.params } : {}),
  };
}
