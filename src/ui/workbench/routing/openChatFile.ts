import { deliberateMainTabActive } from "@/stores/workbench/layout/deliberateMainTab";
import { createContext } from "react";
import { toast } from "@/stores/toasts";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { openMediaInGallery } from "@/ui/features/chat/attachments/chatGalleryImages";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { routeFileOpen } from "@/ui/workbench/routing/routeFileOpen";
import { openFileInOtherWindow } from "@/stores/workbench/windows/osWindows";

/** Shared Markdown/chips also render outside chat. Only the transcript sets this. */
export const ChatFileOpenContext = createContext(false);

/**
 * The agent whose chat message holds a link, set per agent row by the
 * transcript. A mock-up opened from it defaults its owner to this agent.
 */
export const ChatFileSourceAgentContext = createContext<string | null>(null);

/** The agent who wrote a chat row: its byline, else the agent of its session lane. Never the operator. */
export function chatRowSourceAgent(role: string, metadata: Record<string, unknown> | undefined): string | null {
  if (role !== "assistant" || !metadata) return null;
  const author = metadata.author;
  if (author && typeof author === "object") {
    const { name, kind } = author as { name?: unknown; kind?: unknown };
    return kind === "agent" && typeof name === "string" && name.trim() ? name.trim() : null;
  }
  const lane = metadata.laneOwner;
  return typeof lane === "string" && lane.trim() ? lane.trim() : null;
}

/** A picture or video opens in the gallery unless a place for it is named. Open any other file in the window's one Files tab ('s shared Editor): focused
 * where it already is (where the user put it), else opened in the right rail
 * (railfix). The open addresses that exact Editor surface. */
export function openChatFileInRail(
  path: string,
  options?: {
    commentThreadRef?: string;
    sourceAgent?: string | null;
    line?: number;
    destination?: "main" | "right";
    /** Files itself was asked for, also for a picture or video. */
    inFiles?: boolean;
  },
): boolean {
  const named = options?.destination || options?.inFiles || options?.commentThreadRef;
  if (!named && openMediaInGallery(path, options?.sourceAgent ?? null)) return true;
  const replaceMain = options?.destination === "main" && !deliberateMainTabActive();
  return routeFileOpen(path, () => {
    // (story 4): open only in another window's Files tab: that window comes forward.
    if (!options?.commentThreadRef && openFileInOtherWindow(path)) return true;
    const targetSurfaceId = requestPaneActivation(FILES_SURFACE_ID, {
      reveal: true,
      filesMode: "edit",
      ...(replaceMain && { replaceMain: true }),
      ...(options?.destination === "right"
        ? { slot: "right" as const }
        : options?.destination === "main" && { prefers: "main" as const }),
    });
    if (!targetSurfaceId) {
      toast({ kind: "error", message: "Could not open the file." });
      return false;
    }
    // An untargeted request could be consumed by another pane before the rail opens.
    requestExplorerFileOpen(path, {
      targetSurfaceId,
      ...(options?.commentThreadRef ? { commentThreadRef: options.commentThreadRef } : {}),
      ...(typeof options?.line === "number" && options.line >= 1 ? { line: options.line } : {}),
    });
    return true;
  }, options?.sourceAgent);
}
