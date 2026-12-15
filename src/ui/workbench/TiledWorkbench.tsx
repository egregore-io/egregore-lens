import { MainRailOwner, RailCompanions } from "./RailCompanion";
import { memo, useCallback, useEffect, useMemo } from "react";
import type { ScaffoldAssociation, ScaffoldInvocation } from "@/ports";
import { useScaffoldStateStore } from "@/stores/ai/scaffolds";
import {
  resolveScaffoldInvocationTarget,
  scaffoldPanelDataForRecords,
} from "@/stores/ai/scaffolds/scaffoldPortAdapter";
import { useSessionStore } from "@/stores/session/sessions";
import { useLayoutPort } from "@/stores/workbench/layout";
import { resolvePane } from "@/ui/workbench/routing";
import { activeWorkbenchViewIdFromSnapshot } from "@/ui/workbench/routing/viewActivation";
import { TiledLayout } from "@/ui/workbench/layout";
import {
  buildChromeContract,
  buildSurfaceContractFromInstance,
  createMemoryCompositionBus,
  buildRailContractFromPanes,
  regionChromeForWorkbenchChrome,
  useLayoutCommands,
  workbenchPaneForRailSeed,
  type RailPaneSeed,
  type SurfaceCapabilities,
} from "@/ui/workbench/contracts";
import { resolveScaffoldAssociations } from "@/ui/workbench/contracts/scaffoldAssociations";
import { getWorkbenchView, viewCompositionForView } from "@/ui/workbench/protocol";
import {
  registerDefaultSurfaces,
  resolveSurface,
} from "@/ui/workbench/surfaces";
import { surfaceKindForContribution } from "@/ui/workbench/surfaces/surfacePaneIds";
import type {
  WorkbenchViewComposition,
  WorkbenchViewDefinition,
  SurfaceInstance,
  SurfaceAssociation,
  SurfaceKind,
  WorkbenchLayoutState,
  WorkbenchPane,
} from "@/ui/workbench/protocol";
import type {
  RailPaneRenderContext,
  SurfaceRenderContext,
} from "@/ui/workbench/layout";

// The tiling multiplexer render path. Left rail panes and chrome, plus
// main/right/bottom tiled surfaces, all render from LayoutPort.
export const TiledWorkbench = memo(function TiledWorkbench() {
  const port = useLayoutPort();
  const session = useSessionStore();
  const scaffoldState = useScaffoldStateStore();
  const {
    invoke: invokeScaffoldRecord,
    records: scaffoldRecords,
  } = scaffoldState;

  useEffect(() => {
    registerDefaultSurfaces();
  }, []);

  const leftPanes = port.state.regions.left.leftPanes ?? [];
  const activeLeftPaneId = port.state.regions.left.activeLeftPaneId ?? null;
  const chrome = useMemo(
    () => buildChromeContract({ layout: port.state }),
    [port.state],
  );
  const activeViewId = activeWorkbenchViewIdFromSnapshot();
  const compositionBus = useMemo(
    () => createMemoryCompositionBus(activeViewId ?? "workbench"),
    [activeViewId],
  );
  const activeView = activeViewId ? getWorkbenchView(activeViewId) : null;
  const activeViewComposition = activeViewCompositionForWorkbenchState(
    activeView,
    port.state,
    leftPanes,
  );
  const activeViewRail = activeViewComposition?.rails.left ?? null;
  const railContract = useMemo(
    () =>
      buildRailContractFromPanes({
        id: "left",
        label: activeViewRail?.label,
        panes: leftPanes,
        activePaneId: activeLeftPaneId,
        header: chrome.header,
        regionChrome: regionChromeForWorkbenchChrome(chrome, "left"),
        ...(activeViewRail ? { composition: activeViewRail.composition } : {}),
        ...(activeViewComposition?.exit !== undefined
          ? { exit: activeViewComposition.exit }
          : {}),
        actions: {
          closePane: (paneId) => port.closeLeftRailPanes?.([paneId]),
          focusPane: (paneId) => port.focusLeftRailPane?.(paneId),
          resize: (size) => port.resizeRegion("left", size),
        },
      }),
    [
      activeLeftPaneId,
      activeViewComposition?.exit,
      activeViewRail,
      chrome,
      leftPanes,
      port,
    ],
  );

  // Scaffold data is now subscription-driven: each surface that reads a scaffold
  // (via useScaffoldState / useScaffoldPort) registers a reader that loads it and
  // keeps it live, and drops it on unmount. Nothing here pre-warms scaffolds, and
  // no surface's mount depends on one — a scaffold is pure data a surface reads.
  const surfaceCapabilities = useCallback(
    (surface: SurfaceInstance): Partial<SurfaceCapabilities> => {
      const surfaceSessionId =
        surface.sessionId ??
        stringParam(surface.params?.sessionId) ??
        session.sessionId ??
        null;
      const scaffoldAssociations = scaffoldAssociationsForSurface(surface);
      const resolvedAssociations = resolveScaffoldAssociations(
        scaffoldAssociations,
        surfaceSessionId ?? session.sessionId,
      );
      const sessionIds =
        resolvedAssociations.length > 0
          ? [
              ...new Set(
                resolvedAssociations.map((association) => association.sessionId),
              ),
            ]
          : surfaceSessionId
            ? [surfaceSessionId]
            : [];
      const scaffolds = scaffoldPanelDataForRecords(scaffoldRecords, {
        resolvedAssociations,
        sessionIds,
      });
      const invokeSurfaceScaffold = (input: ScaffoldInvocation) => {
        const target = resolveScaffoldInvocationTarget({
          fallbackSessionId: surfaceSessionId ?? session.sessionId ?? null,
          invocation: input,
          resolvedAssociations,
        });
        if (!target) {
          return Promise.reject(
            new Error(`Cannot invoke ${input.scaffoldType}: no session is bound.`),
          );
        }
        return invokeScaffoldRecord(
          target.sessionId,
          target.scaffoldKey,
          input.operation,
          input.params,
        );
      };
      return {
        session: {
          available: true,
          activeSessionMeta: session.activeSessionMeta,
          focusSession: session.actions.selectSession,
          inFlight: session.inFlight,
          newChat: session.actions.newChat,
          newProjectSession: session.actions.newProjectSession,
          sessionId: surfaceSessionId,
        },
        scaffold: {
          available: true,
          associations: scaffoldAssociations,
          scaffolds,
          getScaffold(name: string) {
            return scaffolds.find((scaffold) => scaffold.type === name) ?? null;
          },
          invoke(scaffoldKey: string, operation: string, payload: unknown) {
            return invokeSurfaceScaffold({
              scaffoldType: scaffoldKey,
              operation,
              params: paramsRecord(payload),
            });
          },
          invokeScaffold: invokeSurfaceScaffold,
        },
      };
    },
    [
      invokeScaffoldRecord,
      scaffoldRecords,
      session.actions.newChat,
      session.actions.newProjectSession,
      session.actions.selectSession,
      session.activeSessionMeta,
      session.inFlight,
      session.sessionId,
    ],
  );

  const layoutCommands = useLayoutCommands(port);

  const capabilitiesBySurface = useMemo(() => {
    const map = new Map<string, Partial<SurfaceCapabilities>>();
    for (const surface of Object.values(port.state.surfaces)) {
      map.set(surface.id, surfaceCapabilities(surface));
    }
    return map;
  }, [port.state.surfaces, surfaceCapabilities]);

  const renderSurface = (
    surface: SurfaceInstance,
    context: SurfaceRenderContext,
  ) =>
    <MainRailOwner.Provider value={context.regionId === "main" ? surface.id : null}>{resolveSurface(surface, {
      ["active"]: surface.id === port.state.activeSurfaceId,
      contractContext: {
        bus: compositionBus,
        frame: context.frame,
        header: context.header,
        layoutActions: layoutCommands,
        capabilities:
          capabilitiesBySurface.get(surface.id) ?? surfaceCapabilities(surface),
        regionId: context.regionId,
        safeAreaClassName: context.safeAreaClassName,
      },
    })}</MainRailOwner.Provider>;

  const renderRailPane = (
    paneSeed: RailPaneSeed,
    context: RailPaneRenderContext,
  ) => {
    const pane = workbenchPaneForRailSeed(context.contract, paneSeed);
    if (!pane) {
      return (
        <div className="lens-pane-unknown" data-surface-id={paneSeed.surfaceId}>
          This view isn&apos;t available right now.
        </div>
      );
    }
    const railSurface = surfaceInstanceForRailPane(paneSeed, pane);
    // Rail surfaces are synthesized fresh per render (surfaceInstanceForRailPane),
    // so the surface-record-keyed memoizer could never hit here — use the raw
    // builder directly and skip the pointless cache/tag churn.
    const contract = buildSurfaceContractFromInstance({
      surface: railSurface,
      ["active"]: context.isActive,
      frame: "none",
      header: context.contract.chrome.header,
      regionId: context.contract.id,
      safeAreaClassName: context.contract.chrome.safeAreaClassName,
      bus: compositionBus,
      layoutActions: layoutCommands,
      capabilities: surfaceCapabilities(railSurface),
    });
    return resolvePane(
      { ...pane, ["active"]: context.isActive },
      port.updateLeftRailPaneParams,
      contract,
      context.contract,
    );
  };

  return (
    <RailCompanions><TiledLayout
      port={port}
      renderSurface={renderSurface}
      railContract={railContract}
      renderRailPane={renderRailPane}
    /></RailCompanions>
  );
});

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

export function activeViewCompositionForWorkbenchState(
  activeView: WorkbenchViewDefinition | null,
  layout: WorkbenchLayoutState,
  leftPanes: WorkbenchPane[],
): WorkbenchViewComposition | null {
  if (!activeView) return null;
  return viewCompositionForView(
    activeView,
    activeViewActivationParams(activeView, layout, leftPanes),
  );
}

function activeViewActivationParams(
  activeView: WorkbenchViewDefinition,
  layout: WorkbenchLayoutState,
  leftPanes: WorkbenchPane[],
): Record<string, unknown> {
  const allow = new Set(activeView.restorableParams ?? []);
  if (allow.size === 0) return {};
  const params = {
    ...paramsRecord(leftPanes[0]?.params),
    ...paramsRecord(activeMainSurfaceForWorkbench(layout)?.params),
  };
  return Object.fromEntries(
    Object.entries(params).filter(([key, value]) => {
      if (!allow.has(key)) return false;
      return (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      );
    }),
  );
}

function activeMainSurfaceForWorkbench(
  layout: WorkbenchLayoutState,
): SurfaceInstance | null {
  const mainSurfaces = Object.values(layout.surfaces).filter(
    (surface) => surface.regionAffinity === "main",
  );
  return (
    mainSurfaces.find(
      (surface) => surface.id === layout.regions.main?.activeSurfaceId,
    ) ??
    mainSurfaces[0] ??
    null
  );
}

function scaffoldAssociationsForSurface(
  surface: SurfaceInstance,
): ScaffoldAssociation[] {
  return (surface.associations ?? []).filter(
    (
      association: SurfaceAssociation,
    ): association is ScaffoldAssociation => association.type === "scaffold",
  );
}

function paramsRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function stringParam(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
