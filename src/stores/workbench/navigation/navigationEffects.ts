import { egregoreChatEnabled } from "@/lib/buildFeatures";
import type { NavigationEffects } from "./navigationStore";
import type { AppPageId, MarketplaceSubViewRef, ViewRef } from "./viewRef";
import type { ChatPaneBinding } from "@/ui/workbench/protocol/chatPaneBinding";
import type { PaneContextBinding } from "@/ui/workbench/protocol/paneContextBinding";
import type { TerminalPaneBinding } from "@/ui/workbench/protocol/terminalBinding";

/**
 * The concrete side-effects the navigation store invokes when entering/exiting a
 * view. Extracted from `useHeaderNavigation` so the per-kind routing — especially
 * that a takeover is RE-ACTIVATED (not deactivated) on entry — is unit-testable
 * without React.
 *
 * NOTE: `setRestoringView` has been removed.  With the observe-and-derive
 * recorder deleted (Task 11), there is no recording that needs to be suppressed
 * during a history materialization.  The explicit record-at-navigation hooks
 * (Tasks 6–10) record EXACTLY when the user navigates — no mid-restore
 * suppression is needed.
 */
export type NavigationEffectDeps = {
  activateView(viewDefId: string, params: Record<string, string | number | boolean>): void;
  deactivateView(viewDefId: string): void;
  focusMainChat(sessionId?: string): void;
  loadSession(sessionId: string): Promise<void>;
  resolveExtensionSurfaceTitle?(extensionId: string, extensionSurfaceId: string): string | undefined;
  openExtensionSurface(entry: {
    extensionId: string;
    extensionSurfaceId: string;
    params: Record<string, string | number | boolean>;
    title?: string;
    surfaceId?: string;
    chatBinding?: ChatPaneBinding;
    paneContextBinding?: PaneContextBinding;
    /** The instance navigation realized (opened, moved or focused), when known. */
  }): string | void;
  openAppPage(page: AppPageId): void;
  openFilesSurface?(ref: Extract<ViewRef, { kind: "files" }>): boolean;
  openSettings?(): void;
  openTerminalSurface(entry: {
    terminalBinding: TerminalPaneBinding;
    title?: string;
  }): void;
  closePane(): void;
  restoreMarketplace(page: "profiles" | "scaffolds", subView: MarketplaceSubViewRef): void;
  /** Hands an extension-surface ref's sub-view (or its default) to the surface. */
  requestExtensionSubView?(entry: {
    extensionId: string;
    extensionSurfaceId: string;
    params: Record<string, string | number | boolean>;
    subView?: Record<string, string | number | boolean>;
    surfaceId?: string;
  }): void;
};

export function createNavigationEffects(deps: NavigationEffectDeps): NavigationEffects {
  return {
    deactivateView: (viewDefId) => deps.deactivateView(viewDefId),
    enterView: (ref: ViewRef, onError?: () => void) => {
      switch (ref.kind) {
        case "session":
          deps.closePane();
          deps.focusMainChat(ref.sessionId);
          void deps.loadSession(ref.sessionId).catch(() => {
            // Session deleted/corrupt: roll the history index back so
            // Back/Forward don't operate from a failed entry.
            onError?.();
          });
          return;
        case "settings":
          deps.closePane();
          deps.openSettings?.();
          return;
        case "extension-surface":
          const title =
            ref.title?.trim() ||
            deps.resolveExtensionSurfaceTitle?.(
              ref.extensionId,
              ref.extensionSurfaceId,
            );
          deps.closePane();
          const realizedSurfaceId = deps.openExtensionSurface({
            extensionId: ref.extensionId,
            extensionSurfaceId: ref.extensionSurfaceId,
            params: ref.params,
            ...(title ? { title } : {}),
            ...(ref.surfaceId ? { surfaceId: ref.surfaceId } : {}),
            ...(ref.chatBinding ? { chatBinding: ref.chatBinding } : {}),
            ...(ref.paneContextBinding
              ? { paneContextBinding: ref.paneContextBinding }
              : {}),
          });
          if (!ref.chatBinding) {
            deps.requestExtensionSubView?.({
              extensionId: ref.extensionId,
              extensionSurfaceId: ref.extensionSurfaceId,
              params: ref.params,
              ...(ref.subView ? { subView: ref.subView } : {}),
              // The seat navigation actually realized takes the restore: not
              // the ref's old seat (it may be floated or closed, and history
              // opens a separate tiled seat then), and not any same-project
              // sibling.
              ...(typeof realizedSurfaceId === "string" ? { surfaceId: realizedSurfaceId } : {}),
            });
          }
          return;
        case "app-page":
          if (!egregoreChatEnabled && ref.page !== "extensions") return;
          deps.openAppPage(ref.page);
          return;
        case "marketplace":
          if (!egregoreChatEnabled) return;
          deps.openAppPage(ref.page);
          deps.restoreMarketplace(ref.page, ref.subView);
          return;
        case "takeover":
          // Entering a takeover from history (Forward / Back-into) RE-ACTIVATES
          // it with its original params — it does NOT deactivate it.
          deps.activateView(ref.viewDefId, ref.params);
          return;
        case "terminal":
          deps.closePane();
          deps.openTerminalSurface({
            terminalBinding: ref.terminalBinding,
            ...(ref.title ? { title: ref.title } : {}),
          });
          return;
        case "files":
          if (deps.openFilesSurface?.(ref)) deps.closePane();
          else onError?.();
          return;
        default: {
          const _exhaustive: never = ref;
          throw new Error(
            `navigationEffects: unhandled ViewRef kind ${JSON.stringify(_exhaustive)}`,
          );
        }
      }
    },
  };
}
