import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { useLayoutPort } from "@/stores/workbench/layout";
import { canGoBack } from "@/stores/workbench/navigation/navigationStore";
import { deriveViewState } from "@/stores/workbench/navigation/viewState";
import { viewRefEquals, viewRefKey } from "@/stores/workbench/navigation/viewRef";
import type { AppPageId, MarketplaceSubViewRef, ViewRef } from "@/stores/workbench/navigation/viewRef";
import type { NavigationStore } from "@/stores/workbench/navigation/navigationStore";
import { restorableParamsFor } from "@/stores/workbench/navigation/restorableParams";
import { getExtensionSurface } from "@/stores/extensions/extensionStore";
import { getWorkbenchView } from "@/ui/workbench/protocol/views";
import {
  activeWorkbenchViewIdFromSnapshot,
  WORKBENCH_VIEW_DEACTIVATED_EVENT,
} from "@/ui/workbench/routing/viewActivation";

// lens:activate-workbench-view is a private constant in viewActivation.ts;
// reproduce the string literal so we can listen for takeover activation.
const WORKBENCH_VIEW_ACTIVATED_EVENT = "lens:activate-workbench-view";

export type UseNavigationRecordingArgs = {
  navStore: NavigationStore;
  activePage: AppPageId | null;
  activeSessionId: string | null;
  mainSurfaceKind: string | null;
  restoringViewRef: MutableRefObject<ViewRef | null>;
};

export type MarketplaceNavigationState = {
  activePage: "profiles" | "scaffolds" | null;
  canGoBack: boolean;
  canGoForward: boolean;
};

/** A sub-view tagged with the marketplace page it belongs to. The page tag lets
 * derivation reject a sub-view left over from a previous page (see
 * `subViewForPage`). */
export type StoredMarketplaceSubView = {
  page: "profiles" | "scaffolds";
  sub: MarketplaceSubViewRef;
};

/**
 * Apply a stored sub-view ONLY when it belongs to the page that is active right
 * now. `marketplaceSubView` is updated by a passive effect that can lag a page
 * switch by a render, so without this synchronous page match the recorder would
 * derive the PREVIOUS page's sub-view for one render and append a bogus
 * cross-page history entry (e.g. a `scaffolds` page recording a `profiles`
 * agent sub-view). A mismatch falls back to the page's default (catalog).
 */
export function subViewForPage(
  stored: StoredMarketplaceSubView | null,
  activePage: AppPageId | null,
): MarketplaceSubViewRef | null {
  if (stored === null) return null;
  return stored.page === activePage ? stored.sub : null;
}

export function toSubView(view: unknown): MarketplaceSubViewRef | null {
  const v = view as { kind?: string; profileId?: string; scaffoldId?: string } | null;
  if (v?.kind === "catalog") return { kind: "catalog" };
  if (v?.kind === "auxiliaries") return { kind: "auxiliaries" };
  if (v?.kind === "agent-current") return { kind: "agent-current" };
  if (v?.kind === "agent" && typeof v.profileId === "string") {
    return { kind: "agent", profileId: v.profileId };
  }
  if (v?.kind === "scaffold-profile" && typeof v.profileId === "string") {
    return { kind: "scaffold-profile", profileId: v.profileId };
  }
  if (
    v?.kind === "scaffold-config" &&
    typeof v.profileId === "string" &&
    typeof v.scaffoldId === "string"
  ) {
    return { kind: "scaffold-config", profileId: v.profileId, scaffoldId: v.scaffoldId };
  }
  // agent-draft and any unrecognised kind hold non-serialisable draft state;
  // they are not restorable, so we return null to keep the last good sub-view.
  return null;
}

export function useNavigationRecording(
  args: UseNavigationRecordingArgs,
): { marketplaceNav: MarketplaceNavigationState } {
  const { navStore, activePage, activeSessionId, restoringViewRef } = args;

  const layout = useLayoutPort();

  const [marketplaceSubView, setMarketplaceSubView] =
    useState<StoredMarketplaceSubView | null>(null);

  const [marketplaceNav, setMarketplaceNav] = useState<MarketplaceNavigationState>({
    activePage: null,
    canGoBack: false,
    canGoForward: false,
  });

  // Force a re-render when a workbench-view takeover activates or deactivates
  // so that activeWorkbenchViewIdFromSnapshot() (localStorage) is re-read and
  // the derived ViewRef updates before the recording effect fires.
  const [, setTakeoverTick] = useState(0);
  useEffect(() => {
    const bump = () => setTakeoverTick((n) => n + 1);
    window.addEventListener(WORKBENCH_VIEW_ACTIVATED_EVENT, bump);
    window.addEventListener(WORKBENCH_VIEW_DEACTIVATED_EVENT, bump);
    return () => {
      window.removeEventListener(WORKBENCH_VIEW_ACTIVATED_EVENT, bump);
      window.removeEventListener(WORKBENCH_VIEW_DEACTIVATED_EVENT, bump);
    };
  }, []);

  // Marketplace nav-state listener: update marketplaceSubView (flows into
  // current ref) and marketplaceNav (UI state). Does NOT call record() here —
  // the state change triggers a re-render that recomputes current, which fires
  // the recording effect below.
  useEffect(() => {
    if (!activePage) {
      setMarketplaceNav({ activePage: null, canGoBack: false, canGoForward: false });
      return;
    }
    // Reset on every page change so a stale sub-view from the previous
    // marketplace page is never used before the new nav-state event fires.
    setMarketplaceSubView(null);
    const updateNavState = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const page = event.detail?.activePage;
      const activeMarketplacePage =
        page === "profiles" || page === "scaffolds" ? page : null;
      setMarketplaceNav({
        activePage: activeMarketplacePage,
        canGoBack: Boolean(event.detail?.canGoBack),
        canGoForward: Boolean(event.detail?.canGoForward),
      });
      // Update the sub-view state so the derived ref (and recording effect)
      // pick it up on the next render. Null-returning toSubView (agent-draft /
      // unrecognised kinds) keeps the last restorable sub-view rather than
      // recording a bogus catalog entry.
      if (activeMarketplacePage) {
        const sub = toSubView(event.detail?.view);
        if (sub !== null) {
          setMarketplaceSubView({ page: activeMarketplacePage, sub });
        }
      } else {
        setMarketplaceSubView(null);
      }
    };
    window.addEventListener("lens:marketplace-nav-state", updateNavState);
    return () => {
      window.removeEventListener("lens:marketplace-nav-state", updateNavState);
    };
  }, [activePage]);

  // Derive the current ViewRef from layout + reactive state.
  const current: ViewRef | null = deriveViewState({
    layout: layout.state,
    activeSessionId,
    activeTakeoverViewId: activeWorkbenchViewIdFromSnapshot(),
    activePage,
    // Synchronous page-guard: never feed a sub-view from a different page into
    // derivation, even if the passive reset effect has not run yet this render.
    marketplaceSubView: subViewForPage(marketplaceSubView, activePage),
    // Bind the resolver to the live registries. The resolver is pure and
    // injected here so deriveViewState never imports the registries directly.
    paramPolicy: (ref: ViewRef): readonly string[] =>
      restorableParamsFor(ref, {
        getSurfaceContribution: (extensionId, surfaceId) =>
          getExtensionSurface(extensionId, surfaceId)?.surface ?? null,
        getViewDefinition: (viewId) => getWorkbenchView(viewId),
      }),
  }).ref;

  // Stable ref so the recording effect body can read the latest args without
  // being re-triggered by them (only the derived key should trigger it).
  const recordingArgsRef = useRef({ navStore, restoringViewRef });
  recordingArgsRef.current = { navStore, restoringViewRef };

  // Track the previous non-null, non-takeover ViewRef so it can serve as the
  // navigation predecessor when a takeover activates with no prior history.
  const prevNonTakeoverRef = useRef<ViewRef | null>(null);

  const currentKey = current ? viewRefKey(current) : null;

  useEffect(() => {
    if (current === null) return;
    const { navStore: store, restoringViewRef: restoringRef } =
      recordingArgsRef.current;

    // GENERAL restore suppression (all kinds, not just sessions): while a
    // history materialization (Back/Forward, or openView) is in flight,
    // `restoringRef` holds its target. Skip recording the intermediate views it
    // opens; clear the marker once the target ref is observed (its entry is
    // already at the current history index, so it must NOT be re-recorded).
    const restoring = restoringRef.current;
    if (restoring) {
      if (viewRefEquals(restoring, current)) restoringRef.current = null;
      return;
    }

    // Predecessor guarantee: a takeover must never land at nav-stack index 0
    // (which would make canGoBack false and trap the user inside the takeover).
    // When entering a takeover and the stack has no usable predecessor, record
    // the last known non-takeover ref first so Back can always exit.
    if (
      current.kind === "takeover" &&
      !canGoBack(store.getState()) &&
      prevNonTakeoverRef.current !== null
    ) {
      store.getState().actions.recordWithPredecessor(prevNonTakeoverRef.current, current);
    } else {
      store.getState().actions.record(current);
    }

    // Only non-takeover views serve as navigation predecessors — a takeover
    // exiting to another takeover should land back at the real base view.
    if (current.kind !== "takeover") {
      prevNonTakeoverRef.current = current;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentKey]);

  return { marketplaceNav };
}
