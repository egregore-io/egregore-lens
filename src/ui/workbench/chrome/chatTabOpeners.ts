/**
 * T-910 story 1: a chat is a tab in the work area, never a separate floating
 * window. A Fleet chat request (from the Projects page) and the last-chat
 * corner both open the chat through navigation, which opens it as a tab in
 * the main pane, or focuses and flashes its tab when it is already open.
 * (Before T-910 both opened FloatingChatWindow, outside the layout.)
 */
import { useCallback } from "react";
import type { LayoutPort } from "@/ports";
import type { Navigation } from "@/stores/workbench/navigation/NavigationProvider";
import {
  useFleetChatWindowRequests,
  type FleetChatSessionTarget,
} from "@/ui/features/chat/fleetChatEvents";
import type { FloatingChatSurfaceTarget } from "@/ui/features/chat/lastChatTarget";

export function useChatTabOpeners({
  navigationRef,
  layoutRef,
  runAfterTakeoverExit,
  openSurfaceInMain,
}: {
  navigationRef: { readonly current: Pick<Navigation, "to"> };
  layoutRef: { readonly current: LayoutPort };
  runAfterTakeoverExit: (action: () => void) => void;
  /** A captured chat surface that is not an extension surface (rare). */
  openSurfaceInMain: (layout: LayoutPort, target: FloatingChatSurfaceTarget) => void;
}) {
  const openChatTab = useCallback(
    (target: FleetChatSessionTarget) => {
      runAfterTakeoverExit(() => {
        navigationRef.current.to({ kind: "session", sessionId: target.id });
      });
    },
    [navigationRef, runAfterTakeoverExit],
  );

  const openSurfaceChatTab = useCallback(
    (target: FloatingChatSurfaceTarget) => {
      const s = target.surface;
      runAfterTakeoverExit(() => {
        if (s.extensionId && s.extensionSurfaceId) {
          const navParams: Record<string, string | number | boolean> = {};
          for (const [key, value] of Object.entries(s.params ?? {})) {
            if (
              typeof value === "string" ||
              typeof value === "number" ||
              typeof value === "boolean"
            ) {
              navParams[key] = value;
            }
          }
          navigationRef.current.to({
            kind: "extension-surface",
            extensionId: s.extensionId,
            extensionSurfaceId: s.extensionSurfaceId,
            params: navParams,
            title: target.title,
            ...(s.chatBinding ? { chatBinding: s.chatBinding } : {}),
            ...(s.paneContextBinding ? { paneContextBinding: s.paneContextBinding } : {}),
          });
          return;
        }
        openSurfaceInMain(layoutRef.current, target);
      });
    },
    [layoutRef, navigationRef, openSurfaceInMain, runAfterTakeoverExit],
  );

  useFleetChatWindowRequests(openChatTab);
  return { openChatTab, openSurfaceChatTab };
}
