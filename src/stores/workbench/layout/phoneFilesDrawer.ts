import { useSyncExternalStore } from "react";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { phoneMedia } from "@/lib/phoneMedia";
import { surfaceIdsInTree } from "@/ui/workbench/protocol";
import { requestNarrowRightRailHide } from "./narrowRightRail";
import { notifySurfaceOpenRequested } from "./surfaceReveal";

// Presentation only. Files tabs, drafts and file selection stay in the single
// workspace pane; browser history can restore only that pane, never a new one.
let drawerId: string | null = null;
const listeners = new Set<() => void>();

export function isPhoneWorkbench() {
  const media = phoneMedia();
  return !!media && (media.matches || document.documentElement.hasAttribute("data-lens-phone"));
}

export function setPhoneFilesDrawer(id: string | null) {
  if (id === drawerId) return;
  drawerId = id;
  for (const listener of listeners) listener();
}

export function getPhoneFilesDrawer() {
  return drawerId;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePhoneFilesDrawer() {
  return useSyncExternalStore(subscribe, getPhoneFilesDrawer, () => null);
}

export function closePhoneFilesDrawer() {
  if (!drawerId) return;
  requestNarrowRightRailHide();
  setPhoneFilesDrawer(null);
}

export function reopenPhoneFilesDrawer(layout: LayoutPort, id: string): boolean {
  const state = layout.getState?.() ?? layout.state;
  const right = state.regions.right;
  const kind = state.surfaces[id]?.kind;
  if (!isPhoneWorkbench() || (kind !== "files" && kind !== "browser" && kind !== "mockups") || right.mode !== "open"
    || !surfaceIdsInTree(right.tree).includes(id)) return false;
  layout.focusSurface(id);
  notifySurfaceOpenRequested({ surfaceId: id });
  setPhoneFilesDrawer(id);
  return true;
}
