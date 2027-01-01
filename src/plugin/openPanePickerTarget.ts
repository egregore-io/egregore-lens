import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { buildExtensionSurfaceOpenInputs } from "@/stores/extensions/extensionStore";
import { findSurfaceRegion } from "@/ui/workbench/protocol";
import type { PanePickerTarget } from "@/ui/workbench/protocol/panePickerSource";
import { openOrMoveBoundChatSurface } from "./sessionSurfaceMove";

/**
 * Turns the pane of the picker into a window of `extensionId`. A chat that is
 * open somewhere already comes here instead of being opened a second time.
 */
export function openPanePickerTarget(layout: LayoutPort, pickerId: string, extensionId: string, target: PanePickerTarget): boolean {
  const read = () => layout.getState?.() ?? layout.state;
  const params = { ...target.params };
  const { chatBinding, title } = target;
  const [input] = buildExtensionSurfaceOpenInputs({
    extensionId,
    surfaceId: target.surfaceId,
    params,
    regionAffinity: "right",
    ...(title ? { title } : {}),
    ...(chatBinding ? { chatBinding } : {}),
    ...(target.paneContextBinding ? { paneContextBinding: target.paneContextBinding } : {}),
  });
  if (!input) return false;
  if (chatBinding && findSurfaceRegion(read(), pickerId) === "right") {
    const outcome = openOrMoveBoundChatSurface({
      layout, extensionId, targetRegion: "right", params, chatBinding, openInputs: [input], ...(title ? { title } : {}),
    });
    if (outcome === "moved") {
      layout.closeSurface(pickerId);
      return true;
    }
  }
  layout.convertSurface(pickerId, input);
  return true;
}
