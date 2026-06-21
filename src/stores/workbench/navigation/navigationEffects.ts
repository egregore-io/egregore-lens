import type { NavigationEffects } from "./navigationStore";
import type { AppPageId, MarketplaceSubViewRef, ViewRef } from "./viewRef";

/**
 * The concrete side-effects the navigation store invokes when entering/exiting a
 * view. Extracted from `useHeaderNavigation` so the per-kind routing — especially
 * that a takeover is RE-ACTIVATED (not deactivated) on entry — is unit-testable
 * without React.
 */
export type NavigationEffectDeps = {
  activateView(viewDefId: string, params: Record<string, string | number | boolean>): void;
  deactivateView(viewDefId: string): void;
  focusMainChat(): void;
  loadSession(sessionId: string): Promise<void>;
  openExtensionSurface(entry: {
    extensionId: string;
    extensionSurfaceId: string;
    params: Record<string, string | number | boolean>;
    title?: string;
  }): void;
  openAppPage(page: AppPageId): void;
  closePane(): void;
  /** Mark a history materialization in flight so the recording observer skips
   * the views this restore opens (and their intermediate states) until the
   * target ref is observed. Pass null to clear (e.g. a failed session load). */
  setRestoringView(ref: ViewRef | null): void;
  restoreMarketplace(page: "profiles" | "scaffolds", subView: MarketplaceSubViewRef): void;
};

export function createNavigationEffects(deps: NavigationEffectDeps): NavigationEffects {
  return {
    deactivateView: (viewDefId) => deps.deactivateView(viewDefId),
    enterView: (ref: ViewRef, onError?: () => void) => {
      // Suppress recording for EVERY kind while this restore materializes — the
      // observer would otherwise append spurious entries (e.g. a marketplace
      // restore briefly shows the default `catalog` sub-view before its event
      // lands). The observer clears this marker once it observes the target ref.
      deps.setRestoringView(ref);
      switch (ref.kind) {
        case "session":
          deps.closePane();
          deps.focusMainChat();
          void deps.loadSession(ref.sessionId).catch(() => {
            // Session deleted/corrupt: clear the restore marker AND roll the
            // history index back so Back/Forward don't operate from a failed entry.
            deps.setRestoringView(null);
            onError?.();
          });
          return;
        case "extension-surface":
          deps.closePane();
          deps.openExtensionSurface({
            extensionId: ref.extensionId,
            extensionSurfaceId: ref.extensionSurfaceId,
            params: ref.params,
          });
          return;
        case "app-page":
          deps.openAppPage(ref.page);
          return;
        case "marketplace":
          deps.openAppPage(ref.page);
          deps.restoreMarketplace(ref.page, ref.subView);
          return;
        case "takeover":
          // Entering a takeover from history (Forward / Back-into) RE-ACTIVATES
          // it with its original params — it does NOT deactivate it.
          deps.activateView(ref.viewDefId, ref.params);
          return;
      }
    },
  };
}
