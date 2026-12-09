import { toast } from "@/stores/toasts";
import { requestMockupOpen } from "@/stores/workbench/mockups";
import { MOCKUPS_SURFACE_ID } from "@/ui/features/mockups/mockupsSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";

/** Reveal the Mock-ups pane on the right, then hand it the file to show. */
export function openMockupInPane(path: string, options?: { ticketId?: string; sourceAgent?: string }): boolean {
  const targetSurfaceId = requestPaneActivation(MOCKUPS_SURFACE_ID, { slot: "right", reveal: true });
  if (!targetSurfaceId) {
    toast({ kind: "error", message: "Could not open the mock-up." });
    return false;
  }
  // An untargeted request could be consumed by another pane before this one opens.
  requestMockupOpen(path, {
    ...(options?.ticketId ? { ticketId: options.ticketId } : {}),
    ...(options?.sourceAgent ? { sourceAgent: options.sourceAgent } : {}),
    targetSurfaceId,
  });
  return true;
}
