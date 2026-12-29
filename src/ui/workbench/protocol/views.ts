import { humanPaneTitle } from "@/lib/humanLabels";
import type {
  OpenPaneInput,
  PaneParams,
  WorkbenchSlotId,
} from "./panes";
import type {
  HeaderPolicySeed,
  RailCompositionSeed,
  RailPaneSeed,
  RegionCompositionSeed,
  SurfaceSeed,
  WorkbenchCompositionMode,
  WorkbenchViewComposition,
} from "../contracts/types";

export type { WorkbenchCompositionMode };
import type {
  RegionExit,
  RegionId,
  SurfaceOpenInput,
} from "./tiling";
import { paneContributionIdForPane } from "./paneContributions";
import { defaultChromeForSlot } from "./panes";
import {
  findActiveWorkbenchPane,
  type WorkbenchPaneState,
} from "./activePane";
import { assertWorkbenchViewHasExit } from "../contracts/conformanceGate";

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

export type WorkbenchViewCompositionSeed = {
  id?: string;
  title?: string;
  /** Whether this view composition takes over the entire workbench ("takeover",
   * the default) or augments it by overlaying only the regions it declares
   * ("augment"). Omitted → "takeover". */
  mode?: WorkbenchCompositionMode;
  regions?: Partial<Record<RegionId, RegionCompositionSeed>>;
  rails?: Partial<Record<RegionId, RailCompositionSeed>>;
  surfaces?: readonly SurfaceSeed[];
  focusSurfaceId?: string | null;
  header?: HeaderPolicySeed;
  /** How the user exits this takeover view composition. Required: all registered
   * views are takeovers so every composition seed must declare an exit. */
  exit: RegionExit;
};

export type WorkbenchViewDefinition = {
  closeContributionIds?: readonly string[];
  composition: WorkbenchViewCompositionSeed;
  id: string;
  slots?: Partial<Record<WorkbenchSlotId, WorkbenchViewSlotPolicy>>;
  /**
   * Param keys that are durable identity for this view's takeover nav history
   * entry. Only declared keys survive into `ViewRef.params` when this view is
   * the active takeover; everything else is stripped (fail-closed).
   */
  restorableParams?: readonly string[];
  title: string;
};

const registry = new Map<string, WorkbenchViewDefinition>();
const listenersById = new Map<string, Set<() => void>>();

function notifyView(viewId: string): void {
  const listeners = listenersById.get(viewId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function registerWorkbenchView(view: WorkbenchViewDefinition): void {
  assertWorkbenchViewHasExit(view);
  if (registry.get(view.id) === view) return;
  registry.set(view.id, view);
  notifyView(view.id);
}

export function unregisterWorkbenchView(viewId: string): void {
  if (!registry.delete(viewId)) return;
  notifyView(viewId);
}

export function subscribeWorkbenchView(
  viewId: string,
  listener: () => void,
): () => void {
  let set = listenersById.get(viewId);
  if (!set) {
    set = new Set();
    listenersById.set(viewId, set);
  }
  set.add(listener);
  return () => {
    const current = listenersById.get(viewId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersById.delete(viewId);
    }
  };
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
      compositionMatchesPane(viewCompositionForView(view), activePane, contributionId),
    ) ?? null
  );
}

export function viewCompositionForView(
  view: WorkbenchViewDefinition,
  activationParams: PaneParams = {},
): WorkbenchViewComposition {
  const seed = view.composition;
  const surfaces = (seed.surfaces ?? []).map((surface) =>
    surfaceSeedWithActivationParams(surface, activationParams),
  );

  return {
    id: seed.id ?? view.id,
    title: seed.title ?? view.title,
    mode: seed.mode ?? "takeover",
    regions: normalizeRegionSeeds(seed.regions),
    rails: railSeedsWithActivationParams(seed.rails, activationParams),
    surfaces,
    focusSurfaceId: seed.focusSurfaceId ?? null,
    header: seed.header ?? { title: view.title },
    exit: seed.exit,
  };
}

function compositionMatchesPane(
  composition: WorkbenchViewComposition,
  activePane: NonNullable<ReturnType<typeof findActiveWorkbenchPane>>,
  contributionId: string,
): boolean {
  for (const rail of Object.values(composition.rails)) {
    if (!rail) continue;
    for (const pane of railPaneSeeds(rail.composition)) {
      if (pane.paneId === activePane.id) return true;
      if (pane.surfaceId === activePane.id) return true;
      if (pane.surfaceId === activePane.surfaceId) return true;
      if (pane.contributionId === contributionId) return true;
    }
  }
  return composition.surfaces.some(
    (surface) =>
      surface.surfaceId === activePane.id ||
      surface.surfaceId === activePane.surfaceId ||
      surface.contributionId === contributionId,
  );
}

function normalizeRegionSeeds(
  regions: WorkbenchViewCompositionSeed["regions"],
): WorkbenchViewComposition["regions"] {
  const mainRegion = regions?.main;
  return {
    ...(regions ?? {}),
    main: {
      id: "main",
      mode: mainRegion?.mode ?? "open",
      tenancy: {
        ...(mainRegion?.tenancy ?? {}),
        defaultTenant:
          mainRegion?.tenancy?.defaultTenant ?? mainDefaultTenant(),
      },
    },
  };
}

function railSeedsWithActivationParams(
  rails: WorkbenchViewCompositionSeed["rails"],
  activationParams: PaneParams,
): WorkbenchViewComposition["rails"] {
  if (!rails) return {};
  const mapped: WorkbenchViewComposition["rails"] = {};
  for (const [regionId, rail] of Object.entries(rails) as Array<
    [RegionId, RailCompositionSeed | undefined]
  >) {
    if (!rail) continue;
    mapped[regionId] = {
      ...rail,
      composition: railCompositionWithActivationParams(
        rail.composition,
        activationParams,
      ),
    };
  }
  return mapped;
}

function railCompositionWithActivationParams(
  composition: RailCompositionSeed["composition"],
  activationParams: PaneParams,
): RailCompositionSeed["composition"] {
  if (composition.kind === "single") {
    return {
      ...composition,
      pane: railPaneSeedWithActivationParams(composition.pane, activationParams),
    };
  }
  return {
    ...composition,
    panes: composition.panes.map((pane) =>
      railPaneSeedWithActivationParams(pane, activationParams),
    ),
  };
}

function railPaneSeedWithActivationParams(
  pane: RailPaneSeed,
  activationParams: PaneParams,
): RailPaneSeed {
  const params = mergeParams(pane.params, activationParams);
  return {
    ...pane,
    ...(params !== undefined ? { params } : {}),
  };
}

export function surfaceOpenInputForViewSeed(
  seed: SurfaceSeed,
): SurfaceOpenInput {
  return {
    kind: seed.kind,
    title: seed.title,
    closePolicy: seed.closePolicy,
    regionAffinity: seed.regionAffinity,
    ...(seed.regionClaim !== undefined ? { regionClaim: seed.regionClaim } : {}),
    ...(seed.companionOf !== undefined ? { companionOf: seed.companionOf } : {}),
    ...(seed.params !== undefined ? { params: seed.params } : {}),
    ...(seed.surfaceId ? { surfaceId: seed.surfaceId } : {}),
    ...(seed.extensionId !== undefined ? { extensionId: seed.extensionId } : {}),
    ...(seed.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: seed.extensionSurfaceId }
      : {}),
    ...(seed.sessionId !== undefined ? { sessionId: seed.sessionId } : {}),
    ...(seed.associations !== undefined ? { associations: seed.associations } : {}),
    ...(seed.exit !== undefined ? { exit: seed.exit } : {}),
    ...(seed.headerInset !== undefined ? { headerInset: seed.headerInset } : {}),
  };
}

export function paneInputsForViewComposition(
  composition: WorkbenchViewComposition,
): OpenPaneInput[] {
  return Object.entries(composition.rails)
    .flatMap(([regionId, rail]) =>
      rail ? railPaneSeeds(rail.composition).map((pane) => [regionId, pane] as const) : [],
    )
    .map(([regionId, pane]) =>
      openPaneInputForRailPane(regionId as RegionId, pane),
    )
    .filter((input): input is OpenPaneInput => input !== null);
}

export function viewSlotPoliciesForComposition(
  view: WorkbenchViewDefinition,
  composition: WorkbenchViewComposition,
): Partial<Record<WorkbenchSlotId, WorkbenchViewSlotPolicy>> {
  const locks: Partial<Record<WorkbenchSlotId, WorkbenchViewSlotPolicy>> = {
    ...(view.slots ?? {}),
  };
  for (const [regionId, region] of Object.entries(composition.regions) as Array<
    [WorkbenchSlotId, RegionCompositionSeed | undefined]
  >) {
    if (!region?.mode || locks[regionId] || regionId === "main") continue;
    if (region.mode === "open") locks[regionId] = { mode: "locked-open" };
    if (region.mode === "closed") locks[regionId] = { mode: "locked-closed" };
  }
  return locks;
}

function railPaneSeeds(
  composition: RailCompositionSeed["composition"],
): RailPaneSeed[] {
  if (composition.kind === "single") return [composition.pane];
  return composition.panes;
}

function openPaneInputForRailPane(
  regionId: RegionId,
  pane: RailPaneSeed,
): OpenPaneInput | null {
  if (regionId !== "left") return null;
  if (!pane.kind) return null;
  return {
    chrome: defaultChromeForSlot(regionId),
    componentId: pane.contributionId,
    extensionId: pane.extensionId,
    extensionSurfaceId: pane.extensionSurfaceId,
    focus: false,
    id: pane.paneId ?? pane.surfaceId,
    kind: pane.kind,
    params: pane.params,
    pinned: pane.pinned,
    sessionId: pane.sessionId,
    slot: regionId,
    surfaceId: pane.surfaceId,
    title: humanPaneTitle(pane.title, pane.surfaceId),
    ...(pane.associations !== undefined ? { associations: pane.associations } : {}),
    ...(pane.closable !== undefined ? { closable: pane.closable } : {}),
  };
}

function surfaceSeedWithActivationParams(
  surface: SurfaceSeed,
  activationParams: PaneParams,
): SurfaceSeed {
  const params = mergeParams(surface.params, activationParams);
  return {
    ...surface,
    ...(params !== undefined ? { params } : {}),
  };
}

function mainDefaultTenant(): NonNullable<
  RegionCompositionSeed["tenancy"]
>["defaultTenant"] {
  return {
    kind: "surface",
    policy: "materialize-when-empty",
    surface: {
      kind: "chat",
      title: "New conversation",
      closePolicy: "locked",
      regionAffinity: "main",
      // The locked main chat is still detachable (Detach mirrors it into its own
      // window; the dock keeps its copy). This seed is materialized directly, so
      // it must carry `detachable` itself — it does not flow through
      // materializeSurface's kind default.
      detachable: true,
    },
    closePolicy: "locked",
    reason: "main region must always have a chat fallback",
  };
}

function mergeParams(
  base: PaneParams | undefined,
  activation: PaneParams,
): PaneParams | undefined {
  const merged = { ...(base ?? {}), ...activation };
  return Object.keys(merged).length > 0 ? merged : undefined;
}
