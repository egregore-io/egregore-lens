import { useCallback, useEffect, useMemo } from "react";
import type { ScaffoldAssociation, ScaffoldInvocation } from "@/ports";
import { useScaffoldStateStore } from "@/stores/ai/scaffolds";
import {
  resolveScaffoldInvocationTarget,
  scaffoldPanelDataForRecords,
} from "@/stores/ai/scaffolds/scaffoldPortAdapter";
import { useSessionStore } from "@/stores/session/sessions";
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
  SurfaceInstance,
  SurfaceAssociation,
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
  const session = useSessionStore();
  const scaffoldState = useScaffoldStateStore();
  const {
    invoke: invokeScaffoldRecord,
    loadAll: loadAllScaffolds,
    records: scaffoldRecords,
  } = scaffoldState;

  useEffect(() => {
    registerDefaultSurfaces();
  }, []);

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
  const activeViewComposition = activeView ? viewCompositionForView(activeView) : null;
  const activeViewRail = activeViewComposition?.rails.left ?? null;
  const railContract = buildRailContractFromPanes({
    id: "left",
    label: activeViewRail?.label,
    panes: windows.slots.left,
    activePaneId: windows.activePaneId,
    header: chrome.header,
    regionChrome: regionChromeForWorkbenchChrome(chrome, "left"),
    ...(activeViewRail ? { composition: activeViewRail.composition } : {}),
    ...(activeViewComposition?.exit !== undefined
      ? { exit: activeViewComposition.exit }
      : {}),
    actions: {
      closePane: windows.closePane,
      focusPane: windows.focusPane,
      resize: (size) => port.resizeRegion("left", size),
    },
  });

  const scaffoldSessionIds = useMemo(() => {
    const ids = new Set<string>();
    if (session.sessionId) ids.add(session.sessionId);
    for (const surface of Object.values(port.state.surfaces)) {
      addSurfaceSessionIds(ids, surface);
    }
    for (const pane of windows.slots.left) {
      if (pane.sessionId) ids.add(pane.sessionId);
      for (const association of pane.associations ?? []) {
        if (association.type === "scaffold" && association.sessionId) {
          ids.add(association.sessionId);
        }
      }
      const paramSessionId = stringParam(pane.params?.sessionId);
      if (paramSessionId) ids.add(paramSessionId);
    }
    return [...ids].sort();
  }, [port.state.surfaces, session.sessionId, windows.slots.left]);

  useEffect(() => {
    for (const sessionId of scaffoldSessionIds) {
      void loadAllScaffolds(sessionId);
    }
  }, [loadAllScaffolds, scaffoldSessionIds]);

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
    resolveSurface(surface, {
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

function addSurfaceSessionIds(ids: Set<string>, surface: SurfaceInstance) {
  if (surface.sessionId) ids.add(surface.sessionId);
  const paramSessionId = stringParam(surface.params?.sessionId);
  if (paramSessionId) ids.add(paramSessionId);
  for (const association of surface.associations ?? []) {
    if (association.type === "scaffold" && association.sessionId) {
      ids.add(association.sessionId);
    }
  }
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
