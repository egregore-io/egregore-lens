import { useSteadyHandle } from "@/lib/steadyHandle";
import { usePhoneHistory } from "@/lib/phoneHistory";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { extensionSubViewFor, hasExtensionSubView, requestExtensionSubView } from "./extensionSubView";
import { useStore } from "zustand";
import {
  LAYOUT_MAIN_SURFACE_FOCUSED_EVENT,
  useLayoutPort,
} from "@/stores/workbench/layout";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import { usePaneNavigation } from "@/stores/workbench/windows";
import {
  requestWorkbenchViewActivation,
  requestWorkbenchViewDeactivation,
  WORKBENCH_VIEW_DEACTIVATED_EVENT,
} from "@/ui/workbench/routing/viewActivation";
import { setPendingMarketplaceRestore } from "./marketplaceRestore";
import {
  canGoBack as navCanGoBack,
  canGoForward as navCanGoForward,
  createNavigationStore,
} from "./navigationStore";
import { createNavigationEffects } from "./navigationEffects";
import type { ViewRef } from "./viewRef";
import { viewRefKey } from "./viewRef";
import { deriveViewState, type DeriveViewStateInput } from "./viewState";
import { restorableParamsFor } from "./restorableParams";
import {
  buildExtensionSurfaceOpenInputs,
  getExtensionSurface,
} from "@/stores/extensions/extensionStore";
import {
  cardinalOccupant,
  chatPaneBindingEquals,
  egregoreSessionChatBinding,
  findCrossRegionMatch,
  findSurfaceRegion,
  regionHasExclusiveOccupant,
  surfaceIdsInTree,
  type ChatPaneBinding,
  type RegionId,
  type SurfaceInstance,
  type SurfaceOpenInput,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { getWorkbenchView } from "@/ui/workbench/protocol/views";
import { activeWorkbenchViewIdFromSnapshot } from "@/ui/workbench/routing/viewActivation";
import {
  useMarketplaceNavState,
  subViewForPage,
  type MarketplaceNavigationState,
} from "./marketplaceNavState";
import { appPageFromContributionId } from "@/ui/workbench/chrome/header/appPage";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { resolvePaneContribution } from "@/ui/workbench/protocol";
import { assertNavHeadMatchesView } from "./navHeadInvariant";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { openWorkspaceFilesPane } from "@/ui/workbench/routing/openWorkspaceFilesPane";
import { notifySurfaceRevealed } from "@/stores/workbench/layout/surfaceReveal";

export type { MarketplaceNavigationState };

export type Navigation = {
  to(ref: ViewRef): void;
  /**
   * Record `ref` in the global nav stack WITHOUT realizing it (no side-effects).
   * Use this at sites that already materialize their own view (e.g. the
   * marketplace, which manages its own tab/view state). `to` is record + realize.
   */
  record(ref: ViewRef): void;
  back(): void;
  forward(): void;
  canGoBack: boolean;
  canGoForward: boolean;
  reconcile(): void;
  /** Evict any non-exclusive page surface from main and focus the chat surface.
   * Use this after a synchronous newChat() to make the empty draft composer visible. */
  focusMainChat(sessionId?: string): void;
  marketplaceNav: MarketplaceNavigationState;
};

const NavigationContext = createContext<Navigation | null>(null);
const NavigationOnPressContext = createContext<Navigation | null>(null);

/**
 * Focus the follow-active main chat surface, opening it if absent.
 * Relocated verbatim from `focusMainChatForNav` in AppHeader.tsx.
 *
 * - pages are tabs. A non-exclusive page in main (Extensions, Agents,
 *   etc.) stays open as a tab; the chat is focused where it lives, or opened
 * as a tab in the main pane. (Before the page was evicted so the
 *   chat could take the single main view.)
 *
 * - Exclusive surfaces (full-region takeovers such as the coding-mode view)
 *   own their own exit lifecycle — bail without touching main.
 *
 * Exported as `focusMainChatForLayout` for unit tests (pure layout port, no
 * React required).
 */
function clearMaximizeIfCovering(
  layout: ReturnType<typeof useLayoutPort>,
  surfaceId?: string,
): void {
  const maximized = layout.state.maximized;
  if (maximized && maximized.surfaceId !== surfaceId) {
    layout.restoreMaximizedSurface();
  }
}

/**
 * One instance per thing: an open chat is focused where it lives (a
 * pane, the rail, a float) and its tab flashes; it is never moved or copied.
 */
function focusSurfaceWhereItLives(
  layout: ReturnType<typeof useLayoutPort>,
  surface: SurfaceInstance,
): void {
  clearMaximizeIfCovering(layout, surface.id);
  const floatingOverlay = layout.state.floating.find(
    (overlay) => overlay.ref.surfaceId === surface.id,
  );
  if (floatingOverlay) {
    layout.focusFloatingSurface(floatingOverlay.id);
    notifySurfaceRevealed(surface.id);
    return;
  }
  const preservedRegion = (["right", "bottom"] as const).find((id) => {
    const region = layout.state.regions[id];
    return (
      region.mode !== "open" &&
      surfaceIdsInTree(region.previousTree ?? null).includes(surface.id)
    );
  });
  if (preservedRegion) layout.restoreRegion(preservedRegion);
  layout.focusSurface(surface.id);
  notifySurfaceRevealed(surface.id);
}

/** Open a tab in the work area, or fall back to a main tab open. */
function openWorkAreaTab(
  layout: ReturnType<typeof useLayoutPort>,
  input: SurfaceOpenInput,
): string {
  if (layout.openTab) return layout.openTab(input);
  return layout.openSurface({ ...input, placement: "tab", regionAffinity: "main" });
}

export function focusMainChatForLayout(
  layout: ReturnType<typeof useLayoutPort>,
  targetSessionId?: string,
): void {
  const cleanSessionId = targetSessionId?.trim() || undefined;
  const sessionBinding = cleanSessionId
    ? egregoreSessionChatBinding(cleanSessionId)
    : undefined;
  // Guard: an exclusive takeover in main owns its own exit — leave it.
  // (a non-exclusive page is just another tab now; it is no longer
  // evicted. The chat is focused or opened as a tab beside it.)
  const mainRegion = layout.state.regions.main;
  const activeSurfaceId = mainRegion?.activeSurfaceId;
  if (activeSurfaceId) {
    const activeSurface = layout.state.surfaces[activeSurfaceId];
    if (activeSurface?.kind === "page" && activeSurface.regionClaim === "exclusive") {
      return;
    }
  }

  if (cleanSessionId && sessionBinding) {
    const matchingExisting = Object.values(layout.state.surfaces).find(
      (surface) =>
        surface.kind === "chat" &&
        ((surface.chatBinding &&
          chatPaneBindingEquals(surface.chatBinding, sessionBinding)) ||
          (!surface.chatBinding && surface.sessionId === cleanSessionId)),
    );
    if (matchingExisting) {
      focusSurfaceWhereItLives(layout, matchingExisting);
      if (!matchingExisting.chatBinding) {
        layout.openSurface({
          kind: "chat",
          navProvenance: markNavDriven("to"),
          placement: "tab",
          regionAffinity: "main",
          surfaceId: matchingExisting.id,
          sessionId: cleanSessionId,
          chatBinding: sessionBinding,
          title: matchingExisting.title || "Chat",
        });
      }
      return;
    }
    clearMaximizeIfCovering(layout);
    openWorkAreaTab(layout, {
      kind: "chat",
      navProvenance: markNavDriven("to"),
      placement: "tab",
      regionAffinity: "main",
      sessionId: cleanSessionId,
      chatBinding: sessionBinding,
      title: "Chat",
    });
    return;
  }

  // Original logic: focus the existing follow-active chat or open a new one.
  const followActiveChat = Object.values(layout.state.surfaces).find(
    (surface) =>
      surface.kind === "chat" &&
      surface.regionAffinity === "main" &&
      !surface.sessionId,
  );
  if (followActiveChat) {
    focusSurfaceWhereItLives(layout, followActiveChat);
    return;
  }
  clearMaximizeIfCovering(layout);
  openWorkAreaTab(layout, {
    kind: "chat",
    navProvenance: markNavDriven("to"),
    placement: "tab",
    regionAffinity: "main",
    title: "Chat",
  });
}

type MountedExtensionMatch =
  | { placement: "floating"; overlayId: string; surface: SurfaceInstance }
  | { placement: "tiled"; regionId: RegionId; surface: SurfaceInstance };

function extensionSurfaceMatchesEntry(
  surface: SurfaceInstance | undefined,
  entry: {
    extensionId: string;
    extensionSurfaceId: string;
    chatBinding?: ChatPaneBinding;
  },
): surface is SurfaceInstance {
  return (
    surface?.kind === "extension" &&
    surface.extensionId === entry.extensionId &&
    surface.extensionSurfaceId === entry.extensionSurfaceId &&
    (entry.chatBinding
      ? surface.chatBinding !== undefined &&
        chatPaneBindingEquals(surface.chatBinding, entry.chatBinding)
      : surface.chatBinding === undefined)
  );
}

function liveLocationOfSurface(
  state: WorkbenchLayoutState,
  surface: SurfaceInstance,
  includeFloating = true,
): MountedExtensionMatch | null {
  if (includeFloating) {
    const overlay = state.floating.find(
      (candidate) => candidate.ref.surfaceId === surface.id,
    );
    if (overlay) {
      return { placement: "floating", overlayId: overlay.id, surface };
    }
  }
  const regionId = findSurfaceRegion(state, surface.id);
  if (regionId) {
    return { placement: "tiled", regionId, surface };
  }
  for (const id of ["right", "bottom", "left"] as const) {
    const region = state.regions[id];
    if (
      region.mode !== "open" &&
      surface.regionAffinity === id &&
      surfaceIdsInTree(region.previousTree ?? null).includes(surface.id)
    ) {
      return { placement: "tiled", regionId: id, surface };
    }
  }
  return null;
}

function findMountedExtensionSurface(
  state: WorkbenchLayoutState,
  entry: {
    extensionId: string;
    extensionSurfaceId: string;
    surfaceId?: string;
    chatBinding?: ChatPaneBinding;
  },
  deterministicSurfaceId?: string,
  options?: { includeFloating?: boolean },
): MountedExtensionMatch | null {
  const includeFloating = options?.includeFloating ?? true;
  if (entry.surfaceId) {
    const direct = state.surfaces[entry.surfaceId];
    if (extensionSurfaceMatchesEntry(direct, entry)) {
      const located = liveLocationOfSurface(state, direct, includeFloating);
      if (located) return located;
    }
  }
  if (!entry.chatBinding) {
    if (deterministicSurfaceId && deterministicSurfaceId !== entry.surfaceId) {
      const direct = state.surfaces[deterministicSurfaceId];
      if (extensionSurfaceMatchesEntry(direct, entry)) {
        const located = liveLocationOfSurface(state, direct, includeFloating);
        if (located) return located;
      }
    }
    if (deterministicSurfaceId) {
      const isRemappedSlotOwner = (
        surface: SurfaceInstance | undefined,
      ): surface is SurfaceInstance =>
        extensionSurfaceMatchesEntry(surface, entry) &&
        surface.remappedFromSurfaceId === deterministicSurfaceId;

      for (const surface of Object.values(state.surfaces)) {
        if (!isRemappedSlotOwner(surface)) continue;
        const located = liveLocationOfSurface(state, surface, false);
        if (located) return located;
      }
      if (includeFloating) {
        for (const overlay of state.floating) {
          const candidate = state.surfaces[overlay.ref.surfaceId];
          if (isRemappedSlotOwner(candidate)) {
            return { placement: "floating", overlayId: overlay.id, surface: candidate };
          }
        }
      }
    }
    return null;
  }
  for (const surface of Object.values(state.surfaces)) {
    if (!extensionSurfaceMatchesEntry(surface, entry)) continue;
    const located = liveLocationOfSurface(state, surface, includeFloating);
    if (located) return located;
  }
  return null;
}

function resolvesToFloatingExtensionSurface(
  state: WorkbenchLayoutState,
  ref: ViewRef,
): boolean {
  if (ref.kind !== "extension-surface") return false;
  const inputs = buildExtensionSurfaceOpenInputs({
    extensionId: ref.extensionId,
    surfaceId: ref.extensionSurfaceId,
    params: ref.params,
    title: ref.title,
    ...(ref.paneContextBinding
      ? { paneContextBinding: ref.paneContextBinding }
      : {}),
    ...(ref.chatBinding
      ? { chatBinding: ref.chatBinding, regionAffinity: "main" }
      : {}),
  });
  const deterministicMainId =
    !ref.chatBinding && inputs[0]?.regionAffinity === "main"
      ? inputs[0].surfaceId
      : undefined;
  const mounted = findMountedExtensionSurface(state, ref, deterministicMainId);
  if (mounted?.placement === "floating") return true;
  // an open surface outside main (the rail, the drawer) is focused
  // where it lives; main does not change, so history does not either.
  if (mounted?.placement === "tiled" && mounted.regionId !== "main") return true;
  if (!mounted && inputs[0]) {
    const crossRegion = findCrossRegionMatch(state, inputs[0]);
    if (
      crossRegion &&
      state.floating.some(
        (overlay) => overlay.ref.surfaceId === crossRegion.surface.id,
      )
    ) {
      return true;
    }
  }
  return false;
}

/** A session already open outside main is focused there: main does
 * not change, so the visit is not recorded in main's history. */
function resolvesToSessionOutsideMain(
  state: WorkbenchLayoutState,
  ref: ViewRef,
): boolean {
  if (ref.kind !== "session") return false;
  const sessionId = ref.sessionId.trim();
  if (!sessionId) return false;
  const binding = egregoreSessionChatBinding(sessionId);
  const surface = Object.values(state.surfaces).find(
    (candidate) =>
      candidate.kind === "chat" &&
      ((candidate.chatBinding && chatPaneBindingEquals(candidate.chatBinding, binding)) ||
        (!candidate.chatBinding && candidate.sessionId === sessionId)),
  );
  if (!surface) return false;
  if (state.floating.some((overlay) => overlay.ref.surfaceId === surface.id)) return true;
  const region = findSurfaceRegion(state, surface.id);
  return region !== null && region !== "main";
}

function focusMainChat(
  layout: ReturnType<typeof useLayoutPort>,
  targetSessionId?: string,
): void {
  focusMainChatForLayout(layout, targetSessionId);
}

export function NavigationProvider({ children }: { children: ReactNode }) {
  const layout = useLayoutPort();
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const navigatingHistoryRef = useRef(false);
  const sessionChrome = useSessionChromePort();
  const panes = usePaneNavigation();

  const storeRef = useRef<ReturnType<typeof createNavigationStore> | null>(null);
  if (storeRef.current === null) storeRef.current = createNavigationStore();
  const store = storeRef.current;

  // Effect deps — relocated verbatim from useHeaderNavigation / AppHeader. Reads
  // live port refs via the closure (layout/sessionChrome/panes are re-read each
  // render). useMemo keeps identities stable across renders so the store callbacks
  // don't recreate on every layout state change.
  //
  // NOTE: setRestoringView / restoringViewRef have been removed. With the observer
  // deleted there is no recording that needs to be suppressed during a history
  // materialization. The explicit record-at-navigation hooks (Tasks 6–10) record
  // EXACTLY when the user navigates — no mid-restore suppression needed.
  const effects = useMemo(
    () =>
      createNavigationEffects({
        activateView: (viewDefId, params) =>
          requestWorkbenchViewActivation(viewDefId, { params }),
        deactivateView: (viewDefId) => requestWorkbenchViewDeactivation(viewDefId),
        focusMainChat: (sessionId) => focusMainChat(layout, sessionId),
        loadSession: sessionChrome.loadSession,
        resolveExtensionSurfaceTitle: (extensionId, extensionSurfaceId) =>
          getExtensionSurface(extensionId, extensionSurfaceId)?.surface.label,
        requestExtensionSubView,
        openExtensionSurface: (entry) => {
          const inputs = buildExtensionSurfaceOpenInputs({
            extensionId: entry.extensionId,
            surfaceId: entry.extensionSurfaceId,
            params: entry.params,
            title: entry.title,
            ...(entry.paneContextBinding
              ? { paneContextBinding: entry.paneContextBinding }
              : {}),
            ...(entry.chatBinding
              ? { chatBinding: entry.chatBinding, regionAffinity: "main" }
              : {}),
          });
          const isHistoryNav = navigatingHistoryRef.current;
          const deterministicMainId =
            !entry.chatBinding && inputs[0]?.regionAffinity === "main"
              ? inputs[0].surfaceId
              : undefined;
          const mounted = findMountedExtensionSurface(
            layout.state,
            entry,
            deterministicMainId,
            { includeFloating: !isHistoryNav },
          );
          const wantsMain =
            Boolean(entry.chatBinding) ||
            inputs[0]?.regionAffinity === "main" ||
            getExtensionSurface(entry.extensionId, entry.extensionSurfaceId)?.surface
              .preferredSlot === "main";
          const refreshesThroughOpen =
            !entry.chatBinding &&
            inputs.length > 0 &&
            inputs[0]?.regionAffinity === "main";

          let restoredToMain = false;
          if (mounted) {
            if (
              layout.state.maximized &&
              layout.state.maximized.surfaceId !== mounted.surface.id
            ) {
              layout.restoreMaximizedSurface();
            }
            // A history step (Back/Forward) restores what main showed: the
            // entry's surface comes back to main. That is a restore of main's
            // view, not an open, so it does not follow the focus-in-place rule.
            if (
              isHistoryNav &&
              mounted.placement === "tiled" &&
              mounted.regionId !== "main" &&
              wantsMain
            ) {
              const canMoveToMain =
                mounted.surface.closePolicy !== "locked" &&
                mounted.surface.regionClaim !== "exclusive" &&
                !regionHasExclusiveOccupant(layout.state, "main", mounted.surface.id) &&
                !cardinalOccupant(layout.state, "main", mounted.surface, mounted.surface.id);
              if (canMoveToMain) {
                layout.moveSurface(mounted.surface.id, "main");
                if (!refreshesThroughOpen) return mounted.surface.id;
                restoredToMain = true;
              }
            }
            // One instance per thing: an open surface is focused
            // where it lives and its tab flashes; it is not moved into main.
            if (restoredToMain) {
              // Falls through to the refreshing open below, now in main.
            } else if (mounted.placement === "floating") {
              if (!refreshesThroughOpen) {
                layout.focusFloatingSurface(mounted.overlayId);
                notifySurfaceRevealed(mounted.surface.id);
                return mounted.surface.id;
              }
            } else if (!refreshesThroughOpen || mounted.regionId !== "main") {
              if (
                mounted.regionId !== "main" &&
                mounted.regionId !== "left" &&
                layout.state.regions[mounted.regionId].mode !== "open"
              ) {
                layout.restoreRegion(mounted.regionId);
              }
              layout.focusSurface(mounted.surface.id);
              // An open that refreshes through its params still refreshes
              // them where the surface lives.
              if (refreshesThroughOpen && inputs[0]?.params) {
                layout.updateSurfaceParams(
                  mounted.surface.id,
                  inputs[0].params,
                  inputs[0].title ? { title: inputs[0].title } : undefined,
                );
              }
              notifySurfaceRevealed(mounted.surface.id);
              return mounted.surface.id;
            }
          }

          if (inputs.length === 0) return undefined;
          if (!entry.chatBinding && inputs[0]!.regionAffinity !== "main") return undefined;

          const navInputs = inputs.map((input, index) => ({
            ...input,
            ...(index === 0 && mounted ? { surfaceId: mounted.surface.id } : {}),
            ...(index === 0 && isHistoryNav ? { ignoreFloatingMatch: true } : {}),
            ...(index === 0 && entry.chatBinding
              ? { regionAffinity: "main" as const, placement: "tab" as const }
              : {}),
            navProvenance: markNavDriven("to"),
          }));
          const refreshingMountedInMain =
            Boolean(mounted) &&
            mounted!.placement === "tiled" &&
            mounted!.regionId === "main" &&
            !restoredToMain;
          const openedId = wantsMain
            ? openWorkAreaTab(layout, navInputs[0]!)
            : layout.openSurface(navInputs[0]!);
          if (!refreshingMountedInMain) {
            for (const input of navInputs.slice(1)) {
              layout.openSurface(input);
            }
            if (navInputs.length > 1) layout.focusSurface(openedId);
          }
          return openedId;
        },
        openAppPage: (page) => {
          panes.openContributionPane(page, {
            closable: true,
            navProvenance: markNavDriven("to"),
          });
        },
        openSettings: () => {
          const open = surfaceIdsInTree(layout.state.regions.main.tree)
            .map((id) => layout.state.surfaces[id])
            .find((surface) => surface?.kind === "settings");
          if (open) {
            focusSurfaceWhereItLives(layout, open);
            return;
          }
          clearMaximizeIfCovering(layout);
          const input: SurfaceOpenInput = {
            kind: "settings",
            title: "Settings",
            regionAffinity: "main",
            placement: "tab",
            navProvenance: markNavDriven("to"),
          };
          // A tab of its own: it never takes the place of the one in front.
          if (layout.openTab) layout.openTab(input, { target: "main", asTab: true });
          else layout.openSurface(input);
        },
        openTerminalSurface: (entry) => {
          openWorkAreaTab(layout, {
            kind: "terminal",
            regionAffinity: "main",
            placement: "tab",
            navProvenance: markNavDriven("to"),
            ...(entry.title ? { title: entry.title } : {}),
            terminalBinding: entry.terminalBinding,
          });
        },
        openFilesSurface: (entry) => Boolean(openWorkspaceFilesPane(layoutRef.current, {
          target: "main",
          mode: "edit",
          input: {
            kind: "files",
            navProvenance: markNavDriven("to"),
            ...(entry.contextScopeBinding ? { contextScopeBinding: entry.contextScopeBinding } : {}),
          },
        })),
        closePane: () => {
          panes.closeActivePane();
        },
        restoreMarketplace: (page, subView) => {
          // Park the request synchronously so a not-yet-mounted marketplace page
          // drains it on mount; ALSO dispatch the event for the already-mounted
          // case (Back/Forward within an open marketplace). The page de-dupes.
          setPendingMarketplaceRestore({ tab: page, view: subView });
          window.requestAnimationFrame(() => {
            window.dispatchEvent(
              new CustomEvent("lens:marketplace-restore", {
                detail: { tab: page, view: subView },
              }),
            );
          });
        },
      }),
    // Rebuild effects only when stable port identities change (not on every layout
    // state update — the callbacks close over the live `layout`/`panes` refs).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layout, sessionChrome.loadSession, panes],
  );

  // Derive the active page — byte-for-byte equivalent to AppHeader's derivation:
  //   appPageFromContributionId(mainPageContribution?.id ?? activePaneContribution?.id)
  // Primary: MAIN REGION's active surface contribution.
  // Fallback: panes.activePane contribution (mirrors AppHeader's activePaneContribution).
  const mainRegion = layout.state.regions.main;
  const mainSurface = mainRegion?.activeSurfaceId
    ? layout.state.surfaces[mainRegion.activeSurfaceId]
    : null;
  const mainPane = mainSurface ? surfaceToPane(mainSurface, true) : null;
  const mainContribution = mainPane ? resolvePaneContribution(mainPane) : null;
  const activePaneContribution = panes.activePane
    ? resolvePaneContribution(panes.activePane)
    : null;
  const activePage = appPageFromContributionId(
    mainContribution?.id ?? activePaneContribution?.id,
  );

  // Stable param policy: injects live registries into deriveViewState so the
  // pure reducer never imports them directly.
  function buildParamPolicy(ref: ViewRef): readonly string[] {
    return restorableParamsFor(ref, {
      getSurfaceContribution: (extensionId, surfaceId) =>
        getExtensionSurface(extensionId, surfaceId)?.surface ?? null,
      getViewDefinition: (viewId) => getWorkbenchView(viewId),
    });
  }

  // Marketplace nav state: event-fed, not derived from the global nav store.
  // marketplaceSubView feeds deriveInput so derivation includes the current
  // marketplace sub-view (needed for seeding and for reconcile).
  const { marketplaceNav, marketplaceSubView } = useMarketplaceNavState(activePage);

  // Assembles a DeriveViewStateInput from the current reactive values.
  // Used by both the boot-seed effect and `reconcile` so they stay in sync.
  function deriveInput(overrides?: Partial<DeriveViewStateInput>): DeriveViewStateInput {
    return {
      layout: layout.state,
      activeSessionId: sessionChrome.sessionId,
      activeTakeoverViewId: activeWorkbenchViewIdFromSnapshot(),
      activePage,
      marketplaceSubView: subViewForPage(marketplaceSubView, activePage),
      paramPolicy: buildParamPolicy,
      extensionSubView: (surfaceInstanceId) => extensionSubViewFor(surfaceInstanceId),
      extensionSubViewSeat: hasExtensionSubView,
      ...overrides,
    };
  }

  // One-shot boot seed: record the hydrated main view as history[0] so the
  // stack starts at index 0, not -1. A null ref — no navigable main yet (a
  // blank New conversation, or a session not yet hydrated) — is TOLERATED: the
  // effect waits and re-runs when seedRefKey flips to a real ref. Boot must
  // never fail-loud here, since it cannot distinguish "not ready" from
  // "broken"; runtime "a change bypassed navigation" violations stay fail-loud
  // in navHeadInvariant.
  const seedRef = deriveViewState(deriveInput()).ref;        // nullable
  const seedRefKey = seedRef ? viewRefKey(seedRef) : null;
  const seededRef = useRef(false);
  useEffect(() => {
    if (seededRef.current) return;
    if (store.getState().stack.length > 0) { seededRef.current = true; return; }
    // Re-derive at effect time and TOLERATE a null ref. A main that yields no
    // navigable ref is "not ready yet" — a blank New conversation before its
    // session is active, or a session not yet hydrated — NOT a broken
    // invariant. Boot must WAIT (this effect re-runs when seedRefKey flips to a
    // real ref), never crash. Using the strict seed here white-screened the app
    // whenever render saw a session but the effect re-derived a blank chat.
    // (Runtime "a change bypassed navigation" violations stay fail-loud in
    // navHeadInvariant, where null genuinely is a violation.)
    const freshRef = deriveViewState(deriveInput()).ref;
    if (freshRef === null) return;
    store.getState().actions.record(freshRef);
    seededRef.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedRefKey]);

  // ── Deactivation reconcile ─────────────────────────────────────────────────
  //
  // When a takeover exits via its affordance (Done button / ESC / RailFrame exit),
  // `requestWorkbenchViewDeactivation` fires and `viewActivation.ts` dispatches
  // `WORKBENCH_VIEW_DEACTIVATED_EVENT` AFTER restoring the layout. At that point
  // the nav head is still the exited-takeover entry; `reconcile()` records the
  // now-restored main view, realigning the head.
  //
  // Why idempotent: if the exit was via Back (`navigate(-1)`), the index was
  // already moved to the pre-takeover entry BEFORE the event fires, so
  // `reconcile()` → `record(derived)` dedupes via `recordTx` (no-op). If it was
  // an affordance exit, the head is the stale takeover entry and `reconcile()`
  // records the restored view — advancing head to the correct position.
  //
  // Stable ref pattern: `reconcileRef` holds the latest `reconcile` closure so
  // the window listener is registered ONCE (not re-subscribed on every render).
  // The closure reads `deriveInput()` which captures live reactive values via the
  // enclosing component scope.
  //
  // Timing: we defer via `requestAnimationFrame` so we read the layout AFTER
  // `restoreLayout` has committed to the tiled store state. The
  // `WORKBENCH_VIEW_DEACTIVATED_EVENT` fires synchronously at the end of
  // `handleDeactivateView`, which runs inside a `window.addEventListener`
  // callback — the layout store's `restoreLayout` call (line ~554 in
  // viewActivation.ts) dispatches a store update that the tiled store commits
  // synchronously, but React state updates batch until the next paint. rAF fires
  // after paint, so by the time `reconcile()` calls `deriveViewState(deriveInput())`
  // the React re-render for the restored layout has completed and `layout.state`
  // reflects the restored surfaces.
  const reconcileRef = useRef<() => void>(() => {});
  reconcileRef.current = () => {
    const derived = deriveViewState(deriveInput()).ref;
    if (derived) store.getState().actions.record(derived);
  };

  useEffect(() => {
    const handleDeactivated = () => {
      window.requestAnimationFrame(() => reconcileRef.current());
    };
    window.addEventListener(WORKBENCH_VIEW_DEACTIVATED_EVENT, handleDeactivated);
    return () => {
      window.removeEventListener(WORKBENCH_VIEW_DEACTIVATED_EVENT, handleDeactivated);
    };
  }, []);

  useEffect(() => {
    const handleMainSurfaceFocused = () => {
      window.requestAnimationFrame(() => reconcileRef.current());
    };
    window.addEventListener(
      LAYOUT_MAIN_SURFACE_FOCUSED_EVENT,
      handleMainSurfaceFocused,
    );
    return () => {
      window.removeEventListener(
        LAYOUT_MAIN_SURFACE_FOCUSED_EVENT,
        handleMainSurfaceFocused,
      );
    };
  }, []);

  useEffect(() => {
    const handleNewChatCreated = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: unknown }>).detail;
      const sessionId =
        typeof detail?.sessionId === "string" ? detail.sessionId.trim() : "";
      if (!sessionId) return;
      store.getState().actions.record({ kind: "session", sessionId });
    };
    window.addEventListener("lens:new-chat-created", handleNewChatCreated);
    return () => {
      window.removeEventListener("lens:new-chat-created", handleNewChatCreated);
    };
  }, [store]);

  // ── Head-matches-view invariant (dev/test only) ────────────────────────────
  //
  // After each render, compare the history head to the derived main view.
  // This catches main-view changes that bypassed navigation.to/reconcile.
  //
  // Settle-aware (avoids transient false-positives): `navigation.to` records the
  // head FIRST, then realizes the view over several renders/commits (evict page →
  // open chat → async `loadSession`), during which head≠derived transiently. We
  // DEBOUNCE the check — every render resets the timer, so the assertion only
  // runs once renders have been quiet (the transition + async load have settled).
  // A PERSISTENT mismatch (main changed with NO record — a real bypass) survives
  // the quiet window and fires; an in-flight transition never does.
  //   - `derived === null` → silent (no navigable main, e.g. pre-seed).
  //   - DEV: console.error (non-crashing). TEST (`import.meta.env.MODE==="test"`):
  //     hard throw. Production (`import.meta.env.DEV` false): never scheduled.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const handle = window.setTimeout(() => {
      const s = store.getState();
      const derived = deriveViewState(deriveInput()).ref;
      try {
        assertNavHeadMatchesView(s.stack[s.index], derived);
      } catch (err) {
        if (import.meta.env.MODE === "test") throw err;
        console.error("[nav-invariant]", err);
      }
    }, 750);
    return () => window.clearTimeout(handle);
  });

  const phoneHistory = usePhoneHistory();
  const canGoBack = useStore(store, navCanGoBack);
  const canGoForward = useStore(store, navCanGoForward);

  const value = useMemo<Navigation>(
    () => ({
      to: (ref) => {
        if (
          resolvesToFloatingExtensionSurface(layout.state, ref) ||
          resolvesToSessionOutsideMain(layout.state, ref)
        ) {
          // Float-only focus/refresh leaves center unchanged — keep it out of center history.
          effects.enterView(ref);
          return;
        }
        store.getState().actions.openView(ref, effects);
      },
      record: (ref) => store.getState().actions.record(ref),
      back: () => {
        navigatingHistoryRef.current = true;
        try {
          store.getState().actions.navigate(-1, effects);
        } finally {
          navigatingHistoryRef.current = false;
        }
      },
      forward: () => {
        navigatingHistoryRef.current = true;
        try {
          store.getState().actions.navigate(1, effects);
        } finally {
          navigatingHistoryRef.current = false;
        }
      },
      reconcile: () => {
        // Derive the current ViewRef using the existing nullable deriveViewState
        // (the strict-throwing variant is Task 4). No-ops when there is no
        // navigable main view (ref is null).
        const derived = deriveViewState(deriveInput()).ref;
        if (derived) store.getState().actions.record(derived);
      },
      focusMainChat: (sessionId) => focusMainChat(layout, sessionId),
      canGoBack,
      canGoForward,
      marketplaceNav,
      ...(phoneHistory.active ? phoneHistory : {}),
    }),
    // `activePage` and `sessionChrome.sessionId` are captured inside `reconcile` via
    // `activePage` / `sessionChrome` — listing them ensures `reconcile` always closes
    // over fresh values. The exhaustive-deps rule flags `activePage` as derived (not a
    // hook return), but it IS a reactive value that must invalidate the memo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, effects, layout, sessionChrome, panes, canGoBack, canGoForward, marketplaceNav, activePage, phoneHistory],
  );

  return (
    <NavigationOnPressContext.Provider value={useSteadyHandle(value)}>
      <NavigationContext.Provider value={value}>
        {children}
      </NavigationContext.Provider>
    </NavigationOnPressContext.Provider>
  );
}

/** Null outside a NavigationProvider (a leaf that degrades instead of throwing). */
export function useNavigationOptional(): Navigation | null {
  return useContext(NavigationContext);
}

/** The same for a part that only acts on a press: it is not drawn again when the person goes somewhere else. */
export function useNavigationOnPress(): Navigation | null {
  return useContext(NavigationOnPressContext);
}

export function useNavigation(): Navigation {
  const ctx = useContext(NavigationContext);
  if (ctx === null)
    throw new Error("useNavigation must be used within a NavigationProvider");
  return ctx;
}
