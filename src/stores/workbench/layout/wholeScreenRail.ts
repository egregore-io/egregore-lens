import type { WorkbenchLayoutState } from "@/ui/workbench/protocol";

/**
 * The window that has the whole screen and brings a right rail of its own, or
 * null: a large chat, a narrow window and the phone have none. TiledLayout
 * knows it; the layout store reads it to put what is docked into that rail.
 * View state only, never persisted.
 */
let owner: string | null = null;

export function setWholeScreenRailOwner(surfaceId: string | null): void {
  owner = surfaceId;
}

/** Whether what is docked to the right now goes beside the window that has the whole screen. */
export function docksIntoWholeScreen(state: WorkbenchLayoutState): boolean {
  return owner !== null && state.maximized?.surfaceId === owner;
}
