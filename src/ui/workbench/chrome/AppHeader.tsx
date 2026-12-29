import { openNativeSessionBrief } from "@/stores/session/chatPanes/nativeSessionOwnership";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type CSSProperties,
} from "react";
import { ArrowLeft, Info, Plus, X } from "lucide-react";
import {
  Button,
  IconButton,
} from "@/ui/design/primitives";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import {
  isLeftRailToggleLocked,
  isSlotStateAllowed,
  useLayoutPort,
} from "@/stores/workbench/layout";
import { setRailShellMode, useRailShell } from "@/stores/workbench/railShell";
import {
  appHeaderStyleVars,
  buildChromeContract,
  buildHeaderContract,
} from "@/ui/workbench/contracts";
import {
  type SurfaceInstance,
  type WorkbenchPane,
  isTileLeaf,
  paneContributionIdForPane,
  resolvePaneContribution,
  surfaceIdsInTree,
} from "@/ui/workbench/protocol";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { surfaceForDisplay } from "@/ui/workbench/surfaces/surfaceForDisplay";
import {
  useWorkbenchViewSlotLocks,
} from "@/ui/workbench/routing";
import { SurfaceFrameRailSeat, railStripSeatSurface } from "@/ui/workbench/frame/SurfaceFrameRailSeat";
import { useRoomToGrow } from "@/ui/workbench/frame/useGrowsInPlace";
import { SurfaceTabStripMenu } from "@/ui/workbench/frame/SurfaceTabMenu";
import { PaneTab } from "@/ui/workbench/frame/PaneTab";
import { runSurfaceFrameAction } from "@/ui/workbench/frame/useSurfaceFrameHotkeys";
import { paneTabShortcutTarget, paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";
import type { LayoutPort } from "@/ports";
import { HeaderNavigationControls } from "./header/HeaderNavigationControls";
import { TitlebarPortal } from "./titlebarSlots";
import { useNavigationHotkeys } from "./useNavigationHotkeys";
import { HeaderIcon } from "./header/HeaderIcons";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { HeaderSideControls } from "./header/HeaderSideControls";
import {
  resolveChatPaneSessionId,
  resolveClosedRightRailTarget,
  resolveSessionInspectTarget,
} from "./sessionBriefRailTarget";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { newPanePickerOpenInput } from "./newPanePickerOpenInput";
import { stepTab } from "../layout/stepTab";
import { applyLastRegionWidthsToHeader } from "../layout/regionWidthVars";
import "./chrome.css";
import "./header/header-controls.css";
import { setBriefButtonSeat } from "./WorkbenchTileRowExtras";
import { requestNarrowRightRailHide, useNarrowRightRailStashed } from "@/stores/workbench/layout/narrowRightRail";
import { notifySurfaceOpenRequested } from "@/stores/workbench/layout/surfaceReveal";
import {
  canTakeWholeScreen,
  resolveWholeScreenRightSelection,
  useSurfaceRightState,
  useSurfaceRightTabs,
  useWholeScreenSlotsStore,
  type DockedWholeScreenChat,
  type WholeScreenRightTabSpec,
} from "@/ui/workbench/wholeScreen";

// Window-spanning top bar at the Shell level (above the layout tree). One
// continuous strip across rail + content + side, so the rail controls
// visually sit at the left edge of the window even though they are not
// inside the rail. Closing the rail doesn't move the controls — they stay put.
//
//   [rail toggles]  Title  ⋯              ▶  [◆ model ▾]   ⌧  [side toggle?]
const DEV_LANE_LABEL = import.meta.env.VITE_LENS_DEV_LABEL?.trim() ?? "";

export function AppHeader() {
  const sessionChrome = useSessionChromePort();
  const {
    activeSessionMeta,
    sessionId: activeSessionId,
    sessionEpisode,
  } = sessionChrome;
  const layout = useLayoutPort();

  const leftRegion = layout.state.regions.left;
  const rightRegion = layout.state.regions.right;
  const chrome = useMemo(
    () => buildChromeContract({ layout: layout.state }),
    [layout.state],
  );
  const phone = usePhoneLayout();
  const railShell = useRailShell();
  const narrowShell = railShell.narrow === true;
  const slotsStore = useWholeScreenSlotsStore();
  const maximizedSurface = layout.state.maximized
    ? surfaceForDisplay(layout.state.surfaces[layout.state.maximized.surfaceId])
    : null;
  const wholeScreenOwnerId =
    slotsStore != null &&
    !phone &&
    !narrowShell &&
    maximizedSurface != null &&
    layout.state.maximized?.regionId !== "bottom" &&
    canTakeWholeScreen(maximizedSurface)
      ? maximizedSurface.id
      : null;
  const wholeScreenOwnRightTabs = useSurfaceRightTabs(wholeScreenOwnerId);
  const wholeScreenRightState = useSurfaceRightState(wholeScreenOwnerId);
  const wholeScreenDockedIds = useMemo(() => {
    if (!wholeScreenOwnerId) return [] as string[];
    const ids = layout.state.maximized?.wholeScreenRestore?.dockedRightSurfaceIds ?? [];
    return ids.filter((id) => Boolean(layout.state.surfaces[id]));
  }, [layout.state.maximized?.wholeScreenRestore?.dockedRightSurfaceIds, layout.state.surfaces, wholeScreenOwnerId]);
  const wholeScreenDockedSurfaces = useMemo(
    () =>
      wholeScreenDockedIds
        .map((id) => surfaceForDisplay(layout.state.surfaces[id]))
        .filter((surface): surface is NonNullable<typeof surface> => Boolean(surface)),
    [layout.state.surfaces, wholeScreenDockedIds],
  );
  const wholeScreenDockedInspector = useMemo(
    () => wholeScreenDockedSurfaces.find((surface) => surface.presentation === "inspector") ?? null,
    [wholeScreenDockedSurfaces],
  );
  const wholeScreenDockedTabs = useMemo(
    () => wholeScreenDockedSurfaces.filter((surface) => surface.presentation !== "inspector"),
    [wholeScreenDockedSurfaces],
  );
  const wholeScreenSelection = useMemo(
    () =>
      wholeScreenOwnerId
        ? resolveWholeScreenRightSelection(
            wholeScreenOwnRightTabs,
            wholeScreenRightState,
            wholeScreenDockedTabs.map((surface) => surface.id),
            wholeScreenDockedInspector?.id ?? null,
          )
        : null,
    [
      wholeScreenDockedInspector?.id,
      wholeScreenDockedTabs,
      wholeScreenOwnRightTabs,
      wholeScreenOwnerId,
      wholeScreenRightState,
    ],
  );
  const wholeScreenRightOpen = Boolean(
    wholeScreenOwnerId &&
      wholeScreenRightState.open &&
      wholeScreenSelection != null &&
      wholeScreenSelection.kind !== "none",
  );
  const railOpen = leftRegion.mode === "open";
  // A rail stepped aside by the narrow form reads as closed here: its toggle
  // reveals it and no seated control acts on a pane that is not on screen.
  const rightStashed = useNarrowRightRailStashed();
  // So does one that a large pane of the centre covers.
  const rightCovered = layout.state.maximized != null && layout.state.maximized.regionId !== "right";
  const sideOpen = wholeScreenOwnerId
    ? wholeScreenRightOpen
    : rightRegion.mode === "open" && rightRegion.tree != null && !rightStashed && !rightCovered;

  // THE header contract: title + right-zone items follow the active MAIN
  // surface's contribution. Settings/picker/etc. declare nothing, so the
  // session controls only appear when chat owns the main region.
  const mainRegion = layout.state.regions.main;
  const mainSurface = mainRegion.activeSurfaceId
    ? surfaceForDisplay(layout.state.surfaces[mainRegion.activeSurfaceId])
    : null;
  const mainPane = mainSurface ? surfaceToPane(mainSurface, true) : null;
  const mainContribution = mainPane ? resolvePaneContribution(mainPane) : null;
  // The ⓘ / rail-toggle inspect gesture names the main surface's own
  // contribution: an extension surface by its extensionSurfaceId (e.g.
  // "nexus-conversation", which the Nexus plugin claims). The pane bridge
  // reports every extension surface as "extension", so no plugin ever claimed
  // the gesture and the brief did not open.
  const mainContributionId =
    mainSurface?.kind === "extension" && mainSurface.extensionSurfaceId
      ? mainSurface.extensionSurfaceId
      : mainPane
        ? paneContributionIdForPane(mainPane)
        : null;
  const mainPaneSessionId =
    mainPane?.kind === "chat"
      ? resolveChatPaneSessionId({
          associations: mainPane.associations,
          params: mainPane.params,
          sessionId: mainPane.sessionId ?? null,
        })
      : null;

  const openSessionBriefSurface = useCallback(
    (sessionId?: string | null) => openNativeSessionBrief(layout, sessionId),
    [layout],
  );
  const openNewPanePickerSurface = useCallback(() => {
    layout.openSurface(newPanePickerOpenInput(mainSurface));
  }, [layout, mainSurface]);
  // Tiled regions are the single source of truth; consult slot locks before
  // opening or closing a region.
  // Large in a narrow window, a side pane draws its own row over the whole width.
  const stripShown = sideOpen && !(narrowShell && layout.state.maximized != null);
  const agentChat = mainSurface?.extensionId === "lens.nexus" &&
    mainContributionId === "nexus-conversation" &&
    (mainSurface.chatBinding?.target.mode ?? mainSurface.params?.mode) === "session";
  const onToggleSide = () => {
    if (wholeScreenOwnerId && slotsStore) {
      if (wholeScreenRightOpen) {
        slotsStore.closeRightDrawer(wholeScreenOwnerId);
        return;
      }
      if (
        wholeScreenOwnRightTabs.length > 0 ||
        wholeScreenRightState.dockedChat != null ||
        wholeScreenDockedSurfaces.length > 0
      ) {
        slotsStore.toggleRightDrawer(wholeScreenOwnerId);
        return;
      }
      const createdId = layout.openSurface({
        ...newPanePickerOpenInput(maximizedSurface ?? mainSurface),
        wholeScreenRight: true,
      });
      if (createdId) slotsStore.openRightSurface(wholeScreenOwnerId, createdId);
      return;
    }
    // Hide puts the panel away in every width, so a large pane of it is small first.
    const endLargeSide = () => {
      if (layout.state.maximized?.regionId === "right") layout.restoreMaximizedSurface();
    };
    if (rightCovered && rightRegion.mode === "open" && rightRegion.tree != null) {
      layout.restoreMaximizedSurface();
      if (!rightStashed) return;
    }
    if (!sideOpen && agentChat) {
      if (!isSlotStateAllowed("right", true)) return;
      // A Brief is contextual. Restore the user's last tab ahead of it,
      // including a tab in the closed tree saved by a previous app run.
      const tabs = surfaceIdsInTree(rightRegion.tree ?? rightRegion.previousTree ?? null).filter(id => {
        const surface = layout.state.surfaces[id];
        return surface?.regionAffinity === "right" && surface.presentation !== "inspector" &&
          !layout.state.floating.some(item => item.ref.surfaceId === id);
      });
      const tab = [rightRegion.activeSurfaceId, rightRegion.previousActiveSurfaceId, rightRegion.lastTabSurfaceId]
        .find(id => id && tabs.includes(id)) ?? tabs[0];
      if (tab) {
        if (!rightStashed) layout.restoreRegion("right");
        if (layout.getState?.().regions.right.activeSurfaceId !== tab) layout.focusSurface(tab);
        if (rightStashed) notifySurfaceOpenRequested({ regionId: "right" });
        return;
      }
      if (rightStashed) inspectSession();
    }
    if (rightStashed) {
      notifySurfaceOpenRequested({ regionId: "right" });
      return;
    }
    // Narrow: Hide only steps the overlay aside; the region and its panes stay.
    if (narrowShell && sideOpen) {
      endLargeSide();
      requestNarrowRightRailHide();
      return;
    }
    // Opening the rail lands on the session brief for session-backed chats.
    // Extension chat surfaces receive the same cancelable inspect gesture so
    // their owning plugin can open its own brief without core naming it.
    if (!sideOpen) {
      const event = new CustomEvent("lens:session-inspect", {
        cancelable: true,
        // Claimants must verify the ACTIVE main surface is theirs — a stale
        // "last visited lane" claim hijacked egregore sessions to the nexus
        // agent brief.
        detail: {
          mainContributionId,
          mainExtensionId: mainSurface?.extensionId ?? null,
          mainChatBinding: mainSurface?.chatBinding ?? null,
          mainPanePresentation: mainPane?.presentation ?? null,
          // The gesture is for THIS main pane: claimants read its identity
          // here, never a global "last active" lane.
          mainSurfaceId: mainSurface?.id ?? null,
          mainSurfaceParams: mainSurface?.params ?? null,
        },
      });
      window.dispatchEvent(event);
      if (event.defaultPrevented) return;
      const railTarget = resolveClosedRightRailTarget({
        activeSessionId: activeSessionIdentity,
        mainPaneKind: mainPane?.kind ?? null,
        mainPanePresentation: mainPane?.presentation ?? null,
        mainPaneSessionId,
      });
      if (railTarget === "egregore-session-brief") {
        openSessionBriefSurface(mainPaneSessionId ?? activeSessionIdentity);
        return;
      }
      if (railTarget === "new-pane") {
        openNewPanePickerSurface();
        return;
      }
      if (!isSlotStateAllowed("right", true)) return;
      layout.restoreRegion("right");
      // Forcing the rail open onto an EMPTY region lands on the New-pane
      // picker — an open region with nothing in it reads
      // as broken.
      if (rightRegion.tree == null && rightRegion.previousTree == null) {
        layout.openSurface(newPanePickerOpenInput(mainSurface));
      }
      return;
    }
    if (isSlotStateAllowed("right", false)) {
      endLargeSide();
      layout.closeRegion("right");
    }
  };
  const slotLocks = useWorkbenchViewSlotLocks();
  const leftRailLocked = isLeftRailToggleLocked(slotLocks, layout.state);
  const railPanelExpanded = leftRailLocked
    ? railOpen
    : railOpen && railShell.mode === "expanded";
  const onToggleRail = () => {
    if (leftRailLocked) return;
    if (!railOpen) {
      if (!isSlotStateAllowed("left", true)) return;
      setRailShellMode("expanded");
      layout.restoreRegion("left");
      return;
    }
    setRailShellMode(railShell.mode === "expanded" ? "spine" : "expanded");
  };
  const activeSessionIdentity = activeSessionId ?? activeSessionMeta?.id ?? null;
  const sessionInspectTarget = resolveSessionInspectTarget({
    activeSessionId: activeSessionIdentity,
    mainPaneKind: mainPane?.kind ?? null,
    mainPanePresentation: mainPane?.presentation ?? null,
    mainPaneSessionId,
  });
  // The ⓘ inspects a SESSION: selectable only when a native chat has a
  // session identity or an extension declares the active main surface as chat.
  // Everywhere else it's disabled and the inspector stays closed.
  const inspectAvailable =
    sessionInspectTarget === "egregore-session-brief" ||
    sessionInspectTarget === "extension-session-brief";
  const cycleNumber = preferredNumber(
    activeSessionMeta?.current_cycle,
    sessionEpisode,
  );
  const sessionTitle =
    activeSessionMeta?.title?.trim() || "New conversation";
  const headerContract = useMemo(
    () =>
      buildHeaderContract({
        devLaneLabel: DEV_LANE_LABEL,
        layout: layout.state,
        mainContribution,
        mainSurface,
        session: { cycle: cycleNumber, title: sessionTitle },
        slotLocks,
      }),
    [cycleNumber, layout.state, mainContribution, mainSurface, sessionTitle, slotLocks],
  );
  // ⓘ has EXACTLY ONE behavior: it opens the ⓘ pane — the
  // session brief as the right-rail inspector. A cancelable event first lets
  // the owning extension supply its brief for the same pane; native chats fall
  // back to the kernel brief when unclaimed.
  const inspectSession = useCallback(() => {
    if (
      sessionInspectTarget === "new-chat" ||
      sessionInspectTarget === "unavailable"
    ) {
      return;
    }
    const event = new CustomEvent("lens:session-inspect", {
      cancelable: true,
      detail: {
        mainContributionId,
        mainExtensionId: mainSurface?.extensionId ?? null,
        mainChatBinding: mainSurface?.chatBinding ?? null,
        mainPanePresentation: mainPane?.presentation ?? null,
        mainSurfaceId: mainSurface?.id ?? null,
        mainSurfaceParams: mainSurface?.params ?? null,
      },
    });
    window.dispatchEvent(event);
    if (event.defaultPrevented) return;
    if (sessionInspectTarget !== "egregore-session-brief") return;
    openSessionBriefSurface(mainPaneSessionId ?? activeSessionIdentity);
  }, [
    activeSessionIdentity,
    mainContributionId,
    mainSurface?.chatBinding,
    mainSurface?.extensionId,
    mainSurface?.id,
    mainSurface?.params,
    mainPaneSessionId,
    mainPane?.presentation,
    openSessionBriefSurface,
    sessionInspectTarget,
  ]);

  // A-147: when a Brief is already open and active in the right rail,
  // switching the active tiled chat in main retargets that single Brief to the
  // newly selected main chat pane (never opening a closed rail).
  const activeRightSurface = rightRegion.activeSurfaceId
    ? surfaceForDisplay(layout.state.surfaces[rightRegion.activeSurfaceId])
    : null;
  const rightBriefActive =
    sideOpen &&
    Boolean(
      activeRightSurface &&
        (activeRightSurface.params?.contributionId === "session_brief" ||
          activeRightSurface.extensionSurfaceId === "nexus-agent-brief" ||
          activeRightSurface.extensionSurfaceId === "nexus-thread-brief"),
    );
  const lastMainBriefKeyRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const key = mainSurface
      ? `${mainSurface.id}:${mainContributionId ?? ""}:${JSON.stringify(mainSurface.params ?? null)}`
      : null;
    if (lastMainBriefKeyRef.current === undefined) {
      lastMainBriefKeyRef.current = key;
      return;
    }
    if (key === lastMainBriefKeyRef.current) return;
    // A covered Brief follows once it is on screen again; following now would uncover it.
    if (rightCovered) return;
    lastMainBriefKeyRef.current = key;
    if (!rightBriefActive) return;
    if (
      sessionInspectTarget === "new-chat" ||
      sessionInspectTarget === "unavailable"
    ) {
      return;
    }
    inspectSession();
  }, [
    inspectSession,
    mainContributionId,
    mainSurface,
    rightBriefActive,
    rightCovered,
    sessionInspectTarget,
  ]);
  // Right tabs do not enter main navigation history. Remember the tab the
  // review displaced, including when a link (rather than a tab click) opened it.
  const previousRight = useRef<string | null>(null);
  const reviewing = !phone && sideOpen && rightRegion.tree?.type === "leaf" &&
    !layout.state.maximized && activeRightSurface?.kind === "mockups";
  useEffect(() => {
    if (!sideOpen || phone) previousRight.current = null;
    else if (activeRightSurface?.kind !== "mockups") previousRight.current = rightRegion.activeSurfaceId;
  }, [sideOpen, phone, activeRightSurface?.kind, rightRegion.activeSurfaceId]);
  const leaveReview = () => {
    const previous = previousRight.current;
    if (previous && surfaceIdsInTree(rightRegion.tree).includes(previous)) {
      layout.focusSurface(previous);
    } else {
      onToggleSide();
    }
  };
  const navigation = useNavigation();
  const reviewFocused = reviewing && layout.state.activeRegionId === "right";
  const canGoBack = reviewFocused || navigation.canGoBack;
  const back = reviewFocused ? leaveReview : navigation.back;
  const { canGoForward, forward } = navigation;
  useNavigationHotkeys({ canGoBack, canGoForward, back, forward });
  const headerStyle = appHeaderStyleVars(chrome) as CSSProperties;
  const rightSurfaces = surfaceIdsInTree(rightRegion.tree)
    .map((surfaceId) => surfaceForDisplay(layout.state.surfaces[surfaceId]))
    .filter((surface): surface is NonNullable<typeof surface> =>
      Boolean(surface),
    );
  // Region-claim contract, chrome side: while an exclusive surface holds the
  // right region, the strip is that panel's window chrome, not a tab UI —
  // no add-pane "+", no sibling tabs to imply a stack.
  const rightHeldExclusive =
    headerContract.sideStrip.kind === "exclusive-chrome";
  // presentation:"inspector" surfaces (the session/agent brief) have NO
  // named tab — the ⓘ chip represents them (named tabs are for DM side
  // chats). Prefer the active inspector if multiple briefly
  // coexist, and retire any superseded right-rail inspector so ⓘ always tracks
  // the single current Brief.
  const rightInspectorSurfaces = rightSurfaces.filter(
    (surface) => surface.presentation === "inspector",
  );
  const inspectorSurface =
    rightInspectorSurfaces.find(
      (surface) => surface.id === rightRegion.activeSurfaceId,
    ) ?? rightInspectorSurfaces[0];
  const inspectorActive =
    inspectorSurface != null &&
    rightRegion.activeSurfaceId === inspectorSurface.id;
  useEffect(() => {
    if (!inspectorActive || !inspectorSurface) return;
    for (const other of rightInspectorSurfaces) {
      if (other.id !== inspectorSurface.id) {
        layout.closeSurface(other.id);
      }
    }
  }, [inspectorActive, inspectorSurface, layout, rightInspectorSurfaces]);

  // the chat's Brief button now sits on the row of the tab the Brief
  // follows (main's active chat), drawn by that pane. Same press as before.
  const pressBriefRef = useRef<() => void>(() => {});
  pressBriefRef.current = () => {
    if (inspectorSurface && !agentChat) {
      layout.focusSurface(inspectorSurface.id);
      notifySurfaceOpenRequested({ surfaceId: inspectorSurface.id });
    } else inspectSession();
  };
  const pressBrief = useCallback(() => pressBriefRef.current(), []);
  const briefSurfaceId = inspectAvailable && mainSurface ? mainSurface.id : null;
  useEffect(() => {
    setBriefButtonSeat(
      briefSurfaceId
        ? { surfaceId: briefSurfaceId, active: inspectorActive, onPress: pressBrief }
        : null,
    );
  }, [briefSurfaceId, inspectorActive, pressBrief]);
  useEffect(() => () => setBriefButtonSeat(null), []);
  const rightPaneSurfaces = (rightHeldExclusive
    ? rightSurfaces.filter(
        (surface) =>
          headerContract.sideStrip.kind === "exclusive-chrome" &&
          surface.id === headerContract.sideStrip.surfaceId,
      )
    : rightSurfaces
  ).filter((surface) => surface.presentation !== "inspector");
  // The strip renders with panes open OR whenever a session owns main — the
  // rail header: a lone rail pane's row sits at the end of the tab strip
  // (TiledRegion seats it there, so the pane draws no row of its own).
  const roomToGrow = useRoomToGrow();
  const railSeatSurface =
    wholeScreenOwnerId != null
      ? null
      : sideOpen
        ? railStripSeatSurface(layout, roomToGrow)
        : null;
  // ⓘ must be reachable on a session even when the right region is closed
  // (its default state); it stays absent on non-session views with no panes.
  const rightPaneTabs =
    headerContract.sideStrip.kind === "suppressed"
      ? null
      : wholeScreenOwnerId && slotsStore
        ? (
          <HeaderEditorTabs
            activeId={
              wholeScreenSelection?.kind === "surface"
                ? wholeScreenSelection.surfaceId
                : null
            }
            ownTabs={wholeScreenOwnRightTabs}
            activeOwnTabId={
              wholeScreenSelection?.kind === "own"
                ? wholeScreenSelection.tabId
                : null
            }
            onSelectOwnTab={(tabId) => slotsStore.openRightTab(wholeScreenOwnerId, tabId)}
            dockedChat={wholeScreenRightState.dockedChat}
            dockedChatActive={wholeScreenSelection?.kind === "chat"}
            onSelectDockedChat={() => slotsStore.openRightTab(wholeScreenOwnerId, "@chat")}
            onCloseDockedChat={() => slotsStore.returnDockedChat(wholeScreenOwnerId)}
            onAddPane={() => {
              const createdId = layout.openSurface({
                ...newPanePickerOpenInput(maximizedSurface ?? mainSurface),
                wholeScreenRight: true,
              });
              if (createdId) slotsStore.openRightSurface(wholeScreenOwnerId, createdId);
            }}
            onClosePane={(pane) => layout.closeSurface(pane.surfaceId ?? pane.id)}
            onOpenSession={() => {
              if (!wholeScreenDockedInspector) return;
              slotsStore.openRightSurface(wholeScreenOwnerId, wholeScreenDockedInspector.id);
              layout.focusSurface(wholeScreenDockedInspector.id);
            }}
            sessionActive={Boolean(
              wholeScreenDockedInspector &&
                wholeScreenSelection?.kind === "surface" &&
                wholeScreenSelection.surfaceId === wholeScreenDockedInspector.id,
            )}
            sessionSurfaceId={wholeScreenDockedInspector?.id ?? null}
            sessionAvailable={Boolean(wholeScreenDockedInspector)}
            onSelect={(id) => {
              slotsStore.openRightSurface(wholeScreenOwnerId, id);
              layout.focusSurface(id);
            }}
            panes={wholeScreenDockedTabs.map((surface) =>
              surfaceToPane(
                surface,
                wholeScreenSelection?.kind === "surface" &&
                  wholeScreenSelection.surfaceId === surface.id,
              ),
            )}
            surfaces={wholeScreenDockedTabs}
            port={layout}
          />
        )
        : rightPaneSurfaces.length > 0 ||
            inspectorSurface != null ||
            inspectAvailable
          ? (
            <HeaderEditorTabs
              activeId={
                headerContract.sideStrip.kind === "tabs"
                  ? headerContract.sideStrip.activePaneId
                  : rightRegion.activeSurfaceId
              }
              exclusive={rightHeldExclusive}
              onAddPane={() =>
                layout.openSurface(newPanePickerOpenInput(mainSurface))
              }
              onClosePane={(pane) => layout.closeSurface(pane.surfaceId ?? pane.id)}
              onOpenSession={pressBrief}
              sessionActive={inspectorActive}
              sessionSurfaceId={inspectorSurface?.id ?? null}
              sessionAvailable={inspectAvailable}
              onSelect={(id) => {
                // Choosing a rail tab is an explicit reveal (the narrow form brings
                // a stepped-aside rail back), unlike incidental focus.
                notifySurfaceOpenRequested({ surfaceId: id });
                // Re-clicking the ALREADY-ACTIVE tab of an extension pane is an
                // INSPECT gesture (the side-panel tab chip drills into the pane's
                // subject, e.g. an agent brief). Generic contract — the event
                // names no plugin; the owning extension decides what "inspect"
                // means for its surface, unhandled events are inert.
                const surface = rightPaneSurfaces.find(
                  (candidate) => candidate.id === id,
                );
                if (
                  id === rightRegion.activeSurfaceId &&
                  surface?.kind === "extension" &&
                  surface.extensionId &&
                  surface.extensionSurfaceId
                ) {
                  window.dispatchEvent(
                    new CustomEvent("lens:pane-tab-inspect", {
                      detail: {
                        extensionId: surface.extensionId,
                        extensionSurfaceId: surface.extensionSurfaceId,
                        params: surface.params ?? {},
                      },
                    }),
                  );
                  return;
                }
                layout.focusSurface(id);
              }}
              panes={rightPaneSurfaces.map((surface) =>
                surfaceToPane(surface, surface.id === rightRegion.activeSurfaceId),
              )}
              surfaces={rightPaneSurfaces}
              port={layout}
            />
          )
          : null;

  if (headerContract.branch === "rail-only") {
    return (
      <div
        ref={applyLastRegionWidthsToHeader}
        className="lens-app-header lens-app-header-rail-only"
        data-tauri-drag-region
        data-hide-header-divider="true"
        data-rail-open={railOpen ? "true" : "false"}
        data-side-open={sideOpen ? "true" : "false"}
        style={headerStyle}
      >
        <div className="lens-header-edge-slot lens-header-edge-slot-start" data-no-drag="">
          <TitlebarPortal slot="start">
            <HeaderNavigationControls
              canGoBack={canGoBack}
              canGoForward={canGoForward}
              onBack={back}
              onForward={forward}
              onToggleRail={onToggleRail}
              railOpen={railPanelExpanded}
              railToggleDisabled={leftRailLocked}
            />
          </TitlebarPortal>
        </div>
      </div>
    );
  }

  // every work-area pane draws its own tab strip and row on its plate
  // (main design), alone or split, so the band over main seats nothing: it is
  // no window-drag area and lets presses through to the panes underneath.
  // The pane rows get what this seat used to carry (the surface's header
  // controls, an app page's controls, the chat's Brief button) through
  // WorkbenchTileRowExtras.
  const mainTree = mainRegion.tree;
  const mainSplit = mainTree != null && !isTileLeaf(mainTree);
  return (
    <>
      <div
        ref={applyLastRegionWidthsToHeader}
        className="lens-app-header"
        data-tauri-drag-region
        data-hide-header-divider="true"
        data-rail-open={railOpen ? "true" : "false"}
        data-side-open={sideOpen ? "true" : "false"}
        style={headerStyle}
      >
        <div aria-hidden="true" className="lens-header-divider" />
        {/* (Operator): this slot sits over the top of the left rail, where
          the spine's Projects button is. The header is a window drag region,
          and the OS takes a real press inside one before the page sees it
          (pointer-events: none does not exempt it; 034e8def fixed only the
          page's own hit-testing). The slot is no drag area, so presses reach
          the spine. Same rule in the app-page and rail-only branches. */}
        <div className="lens-header-edge-slot lens-header-edge-slot-start" data-no-drag="">
          {/* Header is a transparent overlay sitting on top of the layout
            panels. Each control re-enables pointer events so clicks land,
            but the strip itself shows whichever panel background is behind
            it — rail-control buttons sit over the rail surface, the title
            sits over the chat surface, side controls sit over the side.

            When the rail is open, this section reserves the rail's width
            via --rail-width so the title lands at the rail's right edge
            (matching the panel boundary below). When closed, the section
            collapses to fit-content and the title hugs the nav buttons. */}
          <TitlebarPortal slot="start">
            <HeaderNavigationControls
              canGoBack={canGoBack}
              canGoForward={canGoForward}
              onBack={back}
              onForward={forward}
              onToggleRail={onToggleRail}
              railOpen={railPanelExpanded}
              railToggleDisabled={leftRailLocked}
            />
          </TitlebarPortal>
        </div>

        <div
          className="lens-header-main-strip"
          data-main-split={mainSplit ? "true" : undefined}
          data-no-drag=""
        >
          <div
            className="lens-header-right-zone"
            data-hidden={headerContract.hidden.conversationChrome ? "true" : "false"}
          >
            {headerContract.rightZone.house.map((item) =>
              item === "spacer" ? (
                <div className="u-flex-1" data-header-house="spacer" key={item} />
              ) : (
                <div
                  className="lens-header-dev-lane"
                  data-header-house="dev-lane"
                  data-hidden={headerContract.hidden.conversationChrome ? "true" : "false"}
                  key={item}
                  title="Isolated UI test lane"
                >
                  {DEV_LANE_LABEL}
                </div>
              ),
            )}
          </div>
        </div>

        {/* The active view's slot locks govern the side cluster: while a
            view locks the right slot closed (settings), the toggle/tabs/+
            would be one click from violating it — so they don't render. */}
        {headerContract.sideStrip.kind === "suppressed" ? null : (
          <HeaderSideControls
            freezeSideHeader={false}
            isSideHeaderClosing={false}
            onToggleSide={onToggleSide}
            sideHeaderMinWidth={
              stripShown
                ? "min(var(--lens-header-side-width), 16rem)"
                : "var(--lens-header-side-closed-width)"
            }
            sideHeaderWidth="var(--lens-header-side-width)"
            sideOpen={sideOpen}
            stripShown={stripShown}
          >
            {reviewing && (
              <HeaderIcon title="Back from Mock-ups" onClick={leaveReview}>
                <ArrowLeft aria-hidden size={15} />
              </HeaderIcon>
            )}
            {rightPaneTabs}
            {railSeatSurface ? (
              <div className="lens-header-rail-seat">
                <SurfaceFrameRailSeat surface={railSeatSurface} port={layout} />
              </div>
            ) : null}
          </HeaderSideControls>
        )}
      </div>
    </>
  );
}

function HeaderEditorTabs({
  activeId,
  exclusive = false,
  onAddPane,
  onClosePane,
  onOpenSession,
  onSelect,
  panes,
  sessionActive = false,
  sessionSurfaceId,
  sessionAvailable = false,
  surfaces = [],
  port,
  ownTabs = [],
  activeOwnTabId = null,
  onSelectOwnTab,
  dockedChat = null,
  dockedChatActive = false,
  onSelectDockedChat,
  onCloseDockedChat,
}: {
  /** The rail's surfaces, for each tab's right-click menu (the frame's ⋯ rows). */
  surfaces?: readonly SurfaceInstance[];
  port?: LayoutPort;
  activeId: string | null;
  /** The region is held by an exclusive surface: window chrome, not tabs. */
  exclusive?: boolean;
  onAddPane: () => void;
  onClosePane: (pane: WorkbenchPane) => void;
  onOpenSession: () => void;
  onSelect: (id: string) => void;
  panes: WorkbenchPane[];
  /** The ⓘ chip IS the session-brief tab: highlighted while the inspector
   *  surface is the region's active display. */
  sessionActive?: boolean;
  sessionSurfaceId: string | null;
  /** ⓘ is selectable only while a session owns the main region. */
  sessionAvailable?: boolean;
  /** Unclosable tool tabs owned by the active whole-screen surface. */
  ownTabs?: readonly WholeScreenRightTabSpec[];
  activeOwnTabId?: string | null;
  onSelectOwnTab?: (tabId: string) => void;
  /** Corner small chat docked into the regular right rail during whole-screen. */
  dockedChat?: DockedWholeScreenChat | null;
  dockedChatActive?: boolean;
  onSelectDockedChat?: () => void;
  onCloseDockedChat?: () => void;
}) {
  // The active tab is always in view: a tab opened past the strip's edge
  // (a ticket opened from the board) is scrolled to, never hidden.
  const strip = useRef<HTMLDivElement>(null);
  const hasOwnTabs = ownTabs.length > 0;
  const hasDockedItems =
    Boolean(dockedChat) || panes.length > 0 || sessionAvailable || sessionActive;
  useEffect(() => {
    strip.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeId, activeOwnTabId, dockedChatActive, sessionActive, panes.length, ownTabs.length]);
  return (
    <div
      className="u-row u-flex-1 u-min-w-0 u-h-full u-items-center u-gap-1"
      role={exclusive ? undefined : "tablist"}
      {...paneTabStripShortcuts(sessionActive ? sessionSurfaceId : activeId, (id) => {
        if (port) runSurfaceFrameAction(port, "close", id);
      }, (id, step) => { if (port) stepTab(port, id, step); })}
    >
      <SurfaceTabStripMenu
        surfaces={surfaces}
        port={port}
        disabled={exclusive}
        stripRef={strip}
      >
        <div
          ref={strip}
          className="lens-header-side-tabs"
        >
          {ownTabs.map((tab) => {
            const isActive = activeOwnTabId === tab.id;
            return (
              <Button
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                data-active={isActive ? "true" : undefined}
                data-whole-screen-own-tab={tab.id}
                className="lens-pane-tab"
                size="xs"
                variant="ghost"
                onClick={() => onSelectOwnTab?.(tab.id)}
              >
                <span className="lens-header-pane-tab-label">{tab.label}</span>
                {typeof tab.badge === "number" && tab.badge > 0 ? (
                  <span className="lens-ws-right-badge">{tab.badge}</span>
                ) : null}
              </Button>
            );
          })}
          {hasOwnTabs && hasDockedItems ? (
            <span
              className="lens-ws-right-tab-sep"
              role="separator"
              aria-orientation="vertical"
            />
          ) : null}
          {/* Brief mini tab (B-077): ⓘ only, first, never closable. It is
              offered only while the main window is a chat (or the Brief is
              already showing); on other screens it is not in the strip. */}
          {sessionAvailable || sessionActive ? (
            <Button
              {...paneTabShortcutTarget(sessionSurfaceId)}
              data-frame-shortcut-owner={sessionSurfaceId ?? ""}
              aria-selected={exclusive ? undefined : sessionActive}
              aria-label="Session"
              className="lens-header-brief-tab"
              size="xs"
              disabled={!sessionAvailable}
              onClick={onOpenSession}
              role={exclusive ? undefined : "tab"}
              title="Session brief"
              variant="ghost"
              data-active={sessionActive ? "true" : undefined}
            >
              <span className="lens-header-pane-tab-label">
                <Info aria-hidden="true" className="lens-shell-glyph-sm u-shrink-0" />
              </span>
            </Button>
          ) : null}
          {dockedChat ? (
            <div
              role="tab"
              tabIndex={0}
              aria-selected={dockedChatActive}
              data-active={dockedChatActive ? "true" : undefined}
              data-whole-screen-docked-chat=""
              className="lens-pane-tab"
              onClick={() => onSelectDockedChat?.()}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelectDockedChat?.();
                }
              }}
            >
              {dockedChat.avatar ? (
                <span className="lens-ws-docked-chat-avatar" aria-hidden="true">
                  {dockedChat.avatar}
                </span>
              ) : null}
              <span className="lens-header-pane-tab-label">{dockedChat.title}</span>
              <button
                type="button"
                className="lens-ws-docked-chat-undock"
                aria-label={`Return ${dockedChat.title} to corner`}
                title="Return chat to corner"
                onClick={(event) => {
                  event.stopPropagation();
                  onCloseDockedChat?.();
                }}
              >
                <X aria-hidden="true" />
              </button>
            </div>
          ) : null}
          {panes.map((pane) => {
            const surface = surfaces.find(
              (candidate) => candidate.id === (pane.surfaceId ?? pane.id),
            );
            return (
              <PaneTab
                size="xs"
                key={pane.id}
                pane={pane}
                surface={surface}
                port={port}
                exclusive={exclusive}
                isActive={!sessionActive && !activeOwnTabId && !dockedChatActive && pane.id === activeId}
                onClose={onClosePane}
                onSelect={onSelect}
              />
            );
          })}
        </div>
      </SurfaceTabStripMenu>
      {exclusive ? null : (
        <IconButton
          aria-label="New pane"
          title="New pane"
          variant="ghost"
          size="icon-xs"
          className="lens-header-add-pane u-shrink-0"
          data-testid="header-add-pane"
          onClick={onAddPane}
        >
          <Plus className="lens-shell-glyph-sm" />
        </IconButton>
      )}
    </div>
  );
}

function preferredNumber(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  if (typeof a === "number" && Number.isFinite(a)) return a;
  if (typeof b === "number" && Number.isFinite(b)) return b;
  return null;
}
