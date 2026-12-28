import { MainRailOwner, RailCompanions } from "./RailCompanion";
import {
  WholeScreenOwnerContext,
  WholeScreenSlotsProvider,
  useWholeScreenSlotsStore,
  useWholeScreenSurface,
} from "./wholeScreen";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { SurfacePending } from "@/ui/design/primitives/display/SurfacePending";
import { setRailShellMode, useRailShell } from "@/stores/workbench/railShell";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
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
import {
  getWorkbenchView,
  isRegistryLoading,
  subscribeRegistryLoading,
  subscribeWorkbenchView,
  viewCompositionForView,
} from "@/ui/workbench/protocol";
import {
  registerDefaultSurfaces,
  resolveSurface,
} from "@/ui/workbench/surfaces";
import { surfaceKindForContribution } from "@/ui/workbench/surfaces/surfacePaneIds";
import { createDrawnPages } from "@/ui/workbench/surfaces/drawnPages";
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
  const phone = usePhoneLayout();
  const railShell = useRailShell();
  const wideDesktop = !phone && railShell.narrow !== true;
  const wholeScreenOwner = useWholeScreenSurface(port.state, wideDesktop);
  const wholeScreenOwnerId = wholeScreenOwner?.id ?? null;
  const session = useSessionStore();
  const scaffoldState = useScaffoldStateStore();
  const {
    invoke: invokeScaffoldRecord,
    records: scaffoldRecords,
  } = scaffoldState;

  useState(() => {
    registerDefaultSurfaces();
    return true;
  });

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
  const subscribeActiveView = useCallback(
    (listener: () => void) =>
      activeViewId ? subscribeWorkbenchView(activeViewId, listener) : () => {},
    [activeViewId],
  );
  const readActiveView = useCallback(
    () => (activeViewId ? getWorkbenchView(activeViewId) : null),
    [activeViewId],
  );
  const activeView = useSyncExternalStore(
    subscribeActiveView,
    readActiveView,
    readActiveView,
  );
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

  // Made anew only for a surface that changed, not for all of them at every press.
  const capabilitiesOf = useMemo(() => {
    const known = new WeakMap<SurfaceInstance, Partial<SurfaceCapabilities>>();
    return (surface: SurfaceInstance) => {
      const before = known.get(surface);
      if (before) return before;
      const made = surfaceCapabilities(surface);
      known.set(surface, made);
      return made;
    };
  }, [surfaceCapabilities]);

  const [drawnPages] = useState(createDrawnPages);
  useEffect(() => drawnPages.keepOnly((id) => id in port.state.surfaces), [drawnPages, port.state.surfaces]);

  const renderSurface = (
    surface: SurfaceInstance,
    context: SurfaceRenderContext,
  ) => {
    const active = surface.id === port.state.activeSurfaceId;
    const capabilities = capabilitiesOf(surface);
    const { frame, header, regionId, safeAreaClassName } = context;
    const isWholeScreen = surface.id === wholeScreenOwnerId;
    const ownsLeftRail = wholeScreenOwnerId ? isWholeScreen : regionId === "main";
    return drawnPages.draw(
      surface.id,
      [
        surface,
        active,
        compositionBus,
        layoutCommands,
        capabilities,
        frame,
        header,
        regionId,
        safeAreaClassName,
        isWholeScreen,
        ownsLeftRail,
      ],
      () => (
        <WholeScreenOwnerContext.Provider
          value={{
            surfaceId: surface.id,
            wholeScreen: isWholeScreen,
            ownsLeftRail,
            ownsRightDrawer: isWholeScreen,
          }}
        >
          <MainRailOwner.Provider value={ownsLeftRail ? surface.id : null}>
            {resolveSurface(surface, {
              ["active"]: active,
              contractContext: {
                bus: compositionBus,
                frame,
                header,
                layoutActions: layoutCommands,
                capabilities,
                regionId,
                safeAreaClassName,
              },
            })}
          </MainRailOwner.Provider>
        </WholeScreenOwnerContext.Provider>
      ),
    );
  };

  const renderRailPane = (
    paneSeed: RailPaneSeed,
    context: RailPaneRenderContext,
  ) => {
    const pane = workbenchPaneForRailSeed(context.contract, paneSeed);
    if (!pane) {
      return <MissingRailPane surfaceId={paneSeed.surfaceId} />;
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
    <WholeScreenSlotsProvider>
      <WholeScreenLifecycleBridge
        wholeScreenOwnerId={wholeScreenOwnerId}
        railMode={railShell.mode}
      />
      <RailCompanions>
        <TiledLayout
          port={port}
          renderSurface={renderSurface}
          railContract={railContract}
          renderRailPane={renderRailPane}
        />
      </RailCompanions>
    </WholeScreenSlotsProvider>
  );
});

/**
 * Captures the left rail's fold mode on entering whole-screen and restores it
 * — plus returns any docked chat to its origin without losing unsent text —
 * whenever whole-screen exits (Esc, Restore, Close, or Pop-out).
 */
function WholeScreenLifecycleBridge({
  wholeScreenOwnerId,
  railMode,
}: {
  wholeScreenOwnerId: string | null;
  railMode: "spine" | "expanded";
}) {
  const store = useWholeScreenSlotsStore();
  const prevOwnerRef = useRef<string | null>(null);
  const savedRailModeRef = useRef<"spine" | "expanded" | null>(null);
  const railModeRef = useRef(railMode);
  railModeRef.current = railMode;

  useEffect(() => {
    const prev = prevOwnerRef.current;
    prevOwnerRef.current = wholeScreenOwnerId;
    if (!prev && wholeScreenOwnerId) {
      savedRailModeRef.current = railModeRef.current;
    } else if (prev && !wholeScreenOwnerId) {
      store?.returnAllDockedChats();
      const saved = savedRailModeRef.current;
      savedRailModeRef.current = null;
      if (saved && saved !== railModeRef.current) {
        setRailShellMode(saved);
      }
    }
  }, [wholeScreenOwnerId, store]);

  return null;
}

function MissingRailPane({ surfaceId }: { surfaceId: string }) {
  const loading = useSyncExternalStore(
    subscribeRegistryLoading,
    isRegistryLoading,
    isRegistryLoading,
  );
  if (loading) {
    return <SurfacePending />;
  }
  return (
    <div className="lens-pane-unknown" data-surface-id={surfaceId}>
      This view isn&apos;t available right now.
    </div>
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
