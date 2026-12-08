import { createContext } from "react";
import { toast } from "@/stores/toasts";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { isMockupPath } from "@/ui/features/mockups/mockupPaths";
import { openMockupInPane } from "./openMockup";

/** Shared Markdown/chips also render outside chat. Only the transcript sets this. */
export const ChatFileOpenContext = createContext(false);

/** Open the existing Editor on the right without ever promoting it into chat's seat. */
export function openChatFileInRail(
  path: string,
  options?: { commentThreadRef?: string },
): boolean {
  // A mock-up opens in the Mock-ups pane (C47).
  if (isMockupPath(path)) return openMockupInPane(path);
  const targetSurfaceId = requestPaneActivation(FILES_SURFACE_ID, { slot: "right", reveal: true, filesMode: "edit" });
  if (!targetSurfaceId) {
    toast({ kind: "error", message: "Could not open the file in the right rail." });
    return false;
  }
  // An untargeted request could be consumed by another pane before the rail opens.
  requestExplorerFileOpen(path, {
    targetSurfaceId,
    ...(options?.commentThreadRef ? { commentThreadRef: options.commentThreadRef } : {}),
  });
  return true;
}
