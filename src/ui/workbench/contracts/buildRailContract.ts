import { humanPaneTitle } from "@/lib/humanLabels";
import type {
  RailActions,
  RailCapabilities,
  RailCompositionMode,
  RailContract,
  RailPaneSeed,
  WorkbenchRegionChrome,
  WorkbenchHeaderChrome,
} from "./types";
import { createUnavailableCapabilities } from "./types";
import { defaultChromeForSlot, type WorkbenchPane } from "../protocol/panes";
import { paneContributionIdForPane } from "../protocol/paneContributions";
import type { RegionId, RegionExit } from "../protocol/tiling";

export type BuildRailContractInput = {
  id: RegionId;
  label: string;
  composition: RailCompositionMode;
  header: WorkbenchHeaderChrome;
  regionChrome?: WorkbenchRegionChrome;
  controls?: RailContract["chrome"]["controls"];
  actions?: RailActions;
  capabilities: RailCapabilities;
  /** Optional exit descriptor — rendered by RailFrame as a frame-level exit
   * control outside RegionErrorBoundary. Present when the rail is owned by a
   * takeover view or exclusive composition. */
  exit?: RegionExit;
};

export type BuildRailContractFromPanesInput = {
  id: RegionId;
  label?: string;
  panes: WorkbenchPane[];
  activePaneId?: string | null;
  header: WorkbenchHeaderChrome;
  regionChrome?: WorkbenchRegionChrome;
  actions?: RailActions;
  capabilities?: Partial<RailCapabilities>;
  composition?: RailCompositionMode;
  /** Optional exit descriptor — forwarded verbatim to the resulting RailContract.
   * Pass the active view's composition.exit so the left rail renders its exit
   * control when a takeover view owns the rail. */
  exit?: RegionExit;
};

export function buildRailContract(input: BuildRailContractInput): RailContract {
  const region = input.regionChrome ?? {
    safeAreaClassName: input.header.safeAreaClassName,
    styleVars: {},
  };
  return {
    id: input.id,
    label: input.label,
    composition: input.composition,
    chrome: {
      header: input.header,
      region,
      controls: input.controls ?? controlsForRailComposition(input.composition),
      safeAreaClassName: region.safeAreaClassName || input.header.safeAreaClassName,
    },
    actions: input.actions ?? {},
    capabilities: input.capabilities,
    ...(input.exit !== undefined ? { exit: input.exit } : {}),
  };
}

export function buildRailContractFromPanes(
  input: BuildRailContractFromPanesInput,
): RailContract | null {
  const railPanes = input.panes.map(railPaneSeedForWorkbenchPane);
  if (railPanes.length === 0) return null;
  const activePane =
    activeRailPane(railPanes, input.activePaneId) ?? railPanes[0];
  const composition =
    input.composition ?? compositionForRailPanes(railPanes, activePane);
  const actions = input.actions ?? {};
  return buildRailContract({
    id: input.id,
    label: input.label ?? activePane.title ?? "Rail",
    composition,
    header: input.header,
    regionChrome: input.regionChrome,
    actions,
    capabilities: railCapabilities(input.id, actions, input.capabilities),
    ...(input.exit !== undefined ? { exit: input.exit } : {}),
  });
}

export function controlsForRailComposition(
  composition: RailCompositionMode,
): RailContract["chrome"]["controls"] {
  if (composition.kind === "tabs") return "tabs";
  if (composition.kind === "tiles") return "tile-frame";
  return "none";
}

export function railPaneSeedForWorkbenchPane(
  pane: WorkbenchPane,
): RailPaneSeed {
  return {
    surfaceId: pane.surfaceId ?? pane.id,
    paneId: pane.id,
    contributionId: paneContributionIdForPane(pane),
    kind: pane.kind,
    title: pane.title,
    ...(pane.params !== undefined ? { params: pane.params } : {}),
    ...(pane.closable !== undefined ? { closable: pane.closable } : {}),
    ...(pane.pinned !== undefined ? { pinned: pane.pinned } : {}),
    ...(pane.extensionId !== undefined ? { extensionId: pane.extensionId } : {}),
    ...(pane.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: pane.extensionSurfaceId }
      : {}),
    ...(pane.sessionId !== undefined ? { sessionId: pane.sessionId } : {}),
    ...(pane.associations !== undefined ? { associations: pane.associations } : {}),
  };
}

function activeRailPane(
  panes: RailPaneSeed[],
  activePaneId?: string | null,
): RailPaneSeed | null {
  if (!activePaneId) return null;
  return (
    panes.find(
      (pane) => pane.paneId === activePaneId || pane.surfaceId === activePaneId,
    ) ?? null
  );
}

function compositionForRailPanes(
  panes: RailPaneSeed[],
  activePane: RailPaneSeed,
): RailCompositionMode {
  if (panes.length === 1) {
    return {
      kind: "single",
      pane: panes[0],
      paneChrome: "none",
      backdrop: "full-rail",
    };
  }
  return {
    kind: "tabs",
    panes,
    activePaneId: activePane.paneId ?? activePane.surfaceId,
    paneChrome: "tabs",
    backdrop: "full-rail",
  };
}

function railCapabilities(
  railId: RegionId,
  actions: RailActions,
  capabilities: Partial<RailCapabilities> = {},
): RailCapabilities {
  return {
    ...createUnavailableCapabilities("rail capability not provided"),
    ...capabilities,
    rail: capabilities.rail ?? {
      available: true,
      railId,
      ...(actions.focusPane ? { setActivePane: actions.focusPane } : {}),
    },
  };
}

export function workbenchPaneForRailSeed(
  contract: RailContract,
  pane: RailPaneSeed,
): WorkbenchPane | null {
  if (!pane.kind) return null;
  return {
    active: false,
    chrome: defaultChromeForSlot(contract.id),
    componentId: pane.contributionId,
    id: pane.paneId ?? pane.surfaceId,
    kind: pane.kind,
    slot: contract.id,
    title: humanPaneTitle(pane.title, pane.surfaceId),
    ...(pane.closable !== undefined ? { closable: pane.closable } : {}),
    ...(pane.extensionId !== undefined ? { extensionId: pane.extensionId } : {}),
    ...(pane.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: pane.extensionSurfaceId }
      : {}),
    ...(pane.params !== undefined ? { params: pane.params } : {}),
    ...(pane.pinned !== undefined ? { pinned: pane.pinned } : {}),
    ...(pane.sessionId !== undefined ? { sessionId: pane.sessionId } : {}),
    ...(pane.associations !== undefined ? { associations: pane.associations } : {}),
  };
}
