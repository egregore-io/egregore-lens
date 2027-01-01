import { deliberateMainTabActive } from "@/stores/workbench/layout/deliberateMainTab";
import { toast } from "@/stores/toasts";
import { isPhoneWorkbench, setPhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
import { requestMockupOpen } from "@/stores/workbench/mockups";
import { MOCKUPS_SURFACE_ID } from "@/ui/features/mockups/mockupsSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";

/** A null path explicitly shows All mock-ups, including on a reused pane. */
export function openMockupInPane(path: string | null, options?: { ticketId?: string; sourceAgent?: string }): boolean {
  const slot = !isPhoneWorkbench() && deliberateMainTabActive() ? "main" : "right";
  const targetSurfaceId = requestPaneActivation(MOCKUPS_SURFACE_ID, { slot, reveal: true });
  if (!targetSurfaceId) {
    toast({ kind: "error", message: "Could not open the mock-up." });
    return false;
  }
  if (isPhoneWorkbench()) setPhoneFilesDrawer(targetSurfaceId);
  // An untargeted request could be consumed by another pane before this one opens.
  requestMockupOpen(path, {
    ...(options?.ticketId ? { ticketId: options.ticketId } : {}),
    ...(options?.sourceAgent ? { sourceAgent: options.sourceAgent } : {}),
    targetSurfaceId,
  });
  return true;
}
