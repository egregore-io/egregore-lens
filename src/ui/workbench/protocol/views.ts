import type {
  OpenPaneInput,
  PaneKind,
  PaneParams,
  SurfaceAssociation,
  SlotChrome,
  SurfaceBindingDescriptor,
  WorkbenchSlotId,
} from "./panes";
import type {
  HeaderPolicySeed,
  RailCompositionSeed,
  RailPaneSeed,
  RegionCompositionSeed,
  SurfaceSeed,
  WorkbenchViewComposition,
} from "../contracts/types";
import type {
  RegionId,
  SurfaceClosePolicy,
  SurfaceCompanionOwner,
  SurfaceKind,
  SurfaceOpenInput,
  SurfaceRegionClaim,
} from "./tiling";
import {
  createPaneInputForContribution,
  defaultPaneIdForContribution,
  extensionPaneContributionId,
  paneContributionIdForPane,
} from "./paneContributions";
import { defaultChromeForSlot, WORKBENCH_SLOTS } from "./panes";
import {
  findActiveWorkbenchPane,
  type WorkbenchPaneState,
} from "./activePane";
import { surfaceKindForContribution } from "@/ui/workbench/surfaces/surfacePaneIds";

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
  associations?: SurfaceAssociation[];
  chrome?: SlotChrome;
  closable?: boolean;
  closePolicy?: SurfaceClosePolicy;
  companionOf?: SurfaceCompanionOwner;
  contributionId: string;
  extensionId?: string;
  extensionSurfaceId?: string;
  focus?: boolean;
  id?: string;
  params?: PaneParams;
  pinned?: boolean;
  regionClaim?: SurfaceRegionClaim;
  sessionId?: string;
  surfaceBinding?: SurfaceBindingDescriptor;
  slot?: WorkbenchSlotId;
  title?: string;
};

export type WorkbenchViewCompositionSeed = {
  id?: string;
  title?: string;
  regions?: Partial<Record<RegionId, RegionCompositionSeed>>;
  rails?: Partial<Record<RegionId, RailCompositionSeed>>;
  surfaces?: readonly SurfaceSeed[];
  focusSurfaceId?: string | null;
  header?: HeaderPolicySeed;
};

export type WorkbenchViewDefinition = {
  closeContributionIds?: readonly string[];
  composition?: WorkbenchViewCompositionSeed;
  exclusiveSlots?: readonly WorkbenchSlotId[];
  focusContributionId?: string;
  id: string;
  panes: readonly WorkbenchViewPaneRequest[];
  rails?: Partial<Record<RegionId, RailCompositionSeed>>;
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
    ...(request.associations !== undefined
      ? { associations: request.associations }
      : {}),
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
    ...(request.associations !== undefined
      ? { associations: request.associations }
      : {}),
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

export function viewCompositionForView(
  view: WorkbenchViewDefinition,
  activationParams: PaneParams = {},
): WorkbenchViewComposition {
  const legacySurfaces = view.panes
    .map((request) => surfaceSeedForViewPane(view, request, activationParams))
    .filter((seed): seed is SurfaceSeed => seed !== null);
  const legacyRegions = regionSeedsForView(view, legacySurfaces);
  const legacyRails = railSeedsForView(view, legacySurfaces);
  const legacyFocusSurfaceId = focusSurfaceIdForView(view, legacySurfaces);
  const override = view.composition;
  const overrideSurfaces = override?.surfaces
    ? override.surfaces.map((surface) =>
        surfaceSeedWithActivationParams(surface, activationParams),
      )
    : [];
  const surfaces = mergeSurfaceSeeds(legacySurfaces, overrideSurfaces);

  return {
    id: override?.id ?? view.id,
    title: override?.title ?? view.title,
    regions: {
      ...legacyRegions,
      ...(override?.regions ?? {}),
    },
    rails: {
      ...legacyRails,
      ...(view.rails ?? {}),
      ...(override?.rails ?? {}),
    },
    surfaces,
    focusSurfaceId:
      override?.focusSurfaceId !== undefined
        ? override.focusSurfaceId
        : legacyFocusSurfaceId,
    header: override?.header ?? { title: view.title },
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

function surfaceSeedForViewPane(
  view: WorkbenchViewDefinition,
  request: WorkbenchViewPaneRequest,
  activationParams: PaneParams,
): SurfaceSeed | null {
  const paneInput = createPaneInputForViewPane(request, activationParams);
  const slot = request.slot ?? paneInput?.slot ?? "right";
  const kind = surfaceKindForViewPane(request, paneInput?.kind);
  if (!kind) return null;
  const params = mergeParams(
    kind === "page"
      ? { contributionId: request.contributionId, ...(request.params ?? {}) }
      : request.params,
    activationParams,
  );
  const contributionId =
    request.contributionId === "extension" &&
    request.extensionId &&
    request.extensionSurfaceId
      ? extensionPaneContributionId(request.extensionId, request.extensionSurfaceId)
      : request.contributionId;
  const regionClaim =
    request.regionClaim ??
    (view.exclusiveSlots?.includes(slot) ? "exclusive" : undefined);
  return {
    surfaceId: request.id ?? defaultSurfaceSeedId(request, slot),
    contributionId,
    kind,
    title: request.title ?? paneInput?.title ?? view.title,
    regionAffinity: slot,
    ...(params !== undefined ? { params } : {}),
    ...(request.extensionId !== undefined
      ? { extensionId: request.extensionId }
      : {}),
    ...(request.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: request.extensionSurfaceId }
      : {}),
    ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
    ...(request.associations !== undefined
      ? { associations: request.associations }
      : {}),
    closePolicy:
      request.closePolicy ??
      (request.closable === false ? "locked" : "close-leaf"),
    ...(regionClaim !== undefined ? { regionClaim } : {}),
    ...(request.companionOf !== undefined
      ? { companionOf: request.companionOf }
      : {}),
  };
}

function surfaceKindForViewPane(
  request: WorkbenchViewPaneRequest,
  paneKind?: PaneKind,
): SurfaceKind | null {
  if (request.extensionId && request.extensionSurfaceId) return "extension";
  const contributionKind = surfaceKindForContribution(request.contributionId);
  if (contributionKind) return contributionKind;
  if (paneKind && isSurfaceKind(paneKind)) return paneKind as SurfaceKind;
  return "page";
}

function regionSeedsForView(
  view: WorkbenchViewDefinition,
  surfaces: readonly SurfaceSeed[],
): Partial<Record<RegionId, RegionCompositionSeed>> {
  const regions: Partial<Record<RegionId, RegionCompositionSeed>> = {
    main: {
      id: "main",
      mode: "open",
      tenancy: {
        defaultTenant: mainDefaultTenant(),
      },
    },
  };
  for (const slot of WORKBENCH_SLOTS) {
    const policy = view.slots?.[slot];
    const regionSurfaces = surfaces.filter(
      (surface) => surface.regionAffinity === slot,
    );
    const claimedBy = regionSurfaces.find(
      (surface) => surface.regionClaim === "exclusive",
    );
    if (!policy && !claimedBy && slot !== "main") continue;
    const existing = regions[slot] ?? { id: slot };
    regions[slot] = {
      ...existing,
      ...(policy ? { mode: regionModeForSlotPolicy(policy) } : {}),
      tenancy: {
        ...(existing.tenancy ?? {}),
        ...(regionSurfaces[0]
          ? { activeSurfaceId: regionSurfaces[0].surfaceId }
          : {}),
        ...(claimedBy
          ? {
              claimedBy: {
                regionClaim: "exclusive",
                surfaceId: claimedBy.surfaceId,
                ...(claimedBy.companionOf !== undefined
                  ? { companionOf: claimedBy.companionOf }
                  : {}),
                ...(claimedBy.extensionId !== undefined
                  ? { extensionId: claimedBy.extensionId }
                  : {}),
                ...(claimedBy.extensionSurfaceId !== undefined
                  ? { extensionSurfaceId: claimedBy.extensionSurfaceId }
                  : {}),
                ...(claimedBy.sessionId !== undefined
                  ? { sessionId: claimedBy.sessionId }
                  : {}),
              },
            }
          : {}),
        ...(slot === "main"
          ? { defaultTenant: mainDefaultTenant() }
          : {}),
      },
    };
  }
  return regions;
}

function railSeedsForView(
  view: WorkbenchViewDefinition,
  surfaces: readonly SurfaceSeed[],
): Partial<Record<RegionId, RailCompositionSeed>> {
  const rails: Partial<Record<RegionId, RailCompositionSeed>> = {};
  const leftPanes = surfaces
    .filter((surface) => surface.regionAffinity === "left")
    .map(railPaneSeedForSurfaceSeed);
  if (leftPanes.length === 1) {
    rails.left = {
      id: "left",
      label: leftPanes[0].title ?? view.title,
      composition: {
        kind: "single",
        pane: leftPanes[0],
        paneChrome: "none",
        backdrop: "full-rail",
      },
    };
  } else if (leftPanes.length > 1) {
    rails.left = {
      id: "left",
      label: view.title,
      composition: {
        kind: "tabs",
        panes: leftPanes,
        activePaneId: leftPanes[0].paneId ?? leftPanes[0].surfaceId,
        paneChrome: "tabs",
        backdrop: "full-rail",
      },
    };
  }
  return rails;
}

function railPaneSeedForSurfaceSeed(surface: SurfaceSeed): RailPaneSeed {
  return {
    surfaceId: surface.surfaceId,
    paneId: surface.surfaceId,
    contributionId: surface.contributionId,
    kind: paneKindForSurfaceKind(surface.kind),
    title: surface.title,
    ...(surface.params !== undefined ? { params: surface.params } : {}),
    ...(surface.closePolicy === "locked" ? { closable: false } : {}),
    ...(surface.regionClaim !== undefined
      ? { regionClaim: surface.regionClaim }
      : {}),
    ...(surface.companionOf !== undefined
      ? { companionOf: surface.companionOf }
      : {}),
    ...(surface.extensionId !== undefined
      ? { extensionId: surface.extensionId }
      : {}),
    ...(surface.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: surface.extensionSurfaceId }
      : {}),
    ...(surface.sessionId !== undefined ? { sessionId: surface.sessionId } : {}),
    ...(surface.associations !== undefined
      ? { associations: surface.associations }
      : {}),
  };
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
    title: pane.title ?? pane.surfaceId,
    ...(pane.associations !== undefined ? { associations: pane.associations } : {}),
    ...(pane.closable !== undefined ? { closable: pane.closable } : {}),
  };
}

function focusSurfaceIdForView(
  view: WorkbenchViewDefinition,
  surfaces: readonly SurfaceSeed[],
): string | null {
  const focused = surfaces.find((surface) => {
    const request = view.panes.find(
      (pane) =>
        (pane.id ?? defaultSurfaceSeedId(pane, pane.slot ?? "right")) ===
        surface.surfaceId,
    );
    return request?.focus === true;
  });
  if (focused) return focused.surfaceId;
  if (view.focusContributionId) {
    const requested = surfaces.find(
      (surface) =>
        surface.contributionId === view.focusContributionId ||
        surface.extensionSurfaceId === view.focusContributionId,
    );
    if (requested) return requested.surfaceId;
  }
  return surfaces.find((surface) => surface.regionAffinity === "main")?.surfaceId ?? null;
}

function mergeSurfaceSeeds(
  legacy: SurfaceSeed[],
  override: SurfaceSeed[],
): SurfaceSeed[] {
  if (override.length === 0) return legacy;
  const merged = new Map(legacy.map((seed) => [seed.surfaceId, seed]));
  for (const seed of override) merged.set(seed.surfaceId, seed);
  return Array.from(merged.values());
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

function regionModeForSlotPolicy(
  policy: WorkbenchViewSlotPolicy,
): RegionCompositionSeed["mode"] {
  if (policy.mode === "locked-open") return "open";
  if (policy.mode === "locked-closed") return "closed";
  return undefined;
}

function defaultSurfaceSeedId(
  request: WorkbenchViewPaneRequest,
  slot: WorkbenchSlotId,
): string {
  if (request.extensionId && request.extensionSurfaceId) {
    return `extension:${request.extensionId}:${request.extensionSurfaceId}:${slot}`;
  }
  return request.contributionId;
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

function isSurfaceKind(kind: PaneKind): boolean {
  return (
    kind === "chat" ||
    kind === "explorer" ||
    kind === "context" ||
    kind === "shell" ||
    kind === "events" ||
    kind === "tool-detail" ||
    kind === "auxiliary" ||
    kind === "settings" ||
    kind === "extension" ||
    kind === "picker" ||
    kind === "page"
  );
}

function paneKindForSurfaceKind(kind: SurfaceKind): PaneKind {
  if (kind === "token-timeline") return "events";
  return kind;
}
