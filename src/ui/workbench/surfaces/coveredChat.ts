import { isChatSurface } from "@/ui/features/chat/lastChatTarget";
import { leaves } from "@/ui/workbench/protocol/layoutReducer";
import type { SurfaceInstance, WorkbenchLayoutState } from "@/ui/workbench/protocol";
import { readSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import { surfaceForDisplay } from "./surfaceForDisplay";

/** What is looked at, in the words of somebody who points at it. */
export type InFront = Readonly<{ surface: SurfaceInstance; words: string }>;

const LOOKED_AT: Partial<Record<SurfaceInstance["kind"], string>> = {
  mockups: "this mock-up",
  browser: "this page",
  files: "this file",
  "tool-detail": "this file",
};

/** What stands in a pane: the document rather than the kind of pane, where that is known. */
export function titleInFront(surface: SurfaceInstance): string {
  const header = readSurfaceHeader(surface.id);
  const file = surface.kind === "files" ? header?.link?.split(/[\\/]/).pop() : undefined;
  return header?.identity?.title?.trim() || file || surface.title;
}

/** Every pane that can be seen now. */
export function inSight(state: WorkbenchLayoutState): SurfaceInstance[] {
  const ids = state.maximized ? [state.maximized.surfaceId] : (["main", "right", "bottom"] as const)
    .filter((id) => state.regions[id].mode === "open")
    .flatMap((id) => leaves(state.regions[id].tree).map((leaf) => leaf.surfaceId));
  for (const { ref, state: shown } of state.floating) if (shown !== "minimized") ids.push(ref.surfaceId);
  return ids.flatMap((id) => surfaceForDisplay(state.surfaces[id]) ?? []);
}

/** The pane the person works in: the one that fills the window, else the main one. */
export function surfaceInFront(state: WorkbenchLayoutState): SurfaceInstance | null {
  const id = state.maximized?.surfaceId ?? state.regions.main.activeSurfaceId;
  return (id && surfaceForDisplay(state.surfaces[id])) || null;
}

/**
 * What the person looks at while no chat is in sight, or null: then the chat is
 * there already. Every page counts, so an agent can be written to from
 * everywhere; only a tab that is still being chosen does not.
 */
export function coversChat(state: WorkbenchLayoutState): InFront | null {
  if (inSight(state).some(isChatSurface)) return null;
  // The side pane, when that is where they were last.
  const { right } = state.regions;
  const beside = !state.maximized && state.activeRegionId === "right" && right.mode === "open" && right.activeSurfaceId
    ? surfaceForDisplay(state.surfaces[right.activeSurfaceId]) : null;
  const surface = beside ?? surfaceInFront(state);
  if (!surface || surface.kind === "picker") return null;
  return { surface, words: lookedAtWords(surface) };
}

export function lookedAtWords(surface: SurfaceInstance): string {
  return LOOKED_AT[surface.kind] ?? "this page";
}

/** The chat that is behind it: the one looked at last while it is open, else the one opened last. */
export function chatBehind(state: WorkbenchLayoutState, last: string | null): SurfaceInstance | null {
  const chats = Object.values(state.surfaces).filter((surface) => isChatSurface(surfaceForDisplay(surface)));
  return chats.find(({ id }) => id === last) ?? chats.at(-1) ?? null;
}
