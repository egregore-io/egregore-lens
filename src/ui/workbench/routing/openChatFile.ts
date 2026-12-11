import { createContext } from "react";
import { toast } from "@/stores/toasts";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { mockupEntryPath } from "@/ui/features/mockups/mockupPaths";
import { openMockupInPane } from "./openMockup";

/** Shared Markdown/chips also render outside chat. Only the transcript sets this. */
export const ChatFileOpenContext = createContext(false);

/**
 * The agent whose chat message holds a link (T-1172), set per agent row by the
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

/** Open a file in the window's one Files tab (T-1019's shared Editor): focused
 * where it already is (where the user put it), else opened in the right rail
 * (T-910 railfix, Owner 2026-12-10). The open addresses that exact Editor surface. */
export function openChatFileInRail(
  path: string,
  options?: { commentThreadRef?: string; sourceAgent?: string | null },
): boolean {
  // A mock-up, or a link to a mock-up folder, opens in the Mock-ups pane (C47, T-1172).
  const mockup = mockupEntryPath(path);
  if (mockup) return openMockupInPane(mockup, options?.sourceAgent ? { sourceAgent: options.sourceAgent } : undefined);
  const targetSurfaceId = requestPaneActivation(FILES_SURFACE_ID, { reveal: true, filesMode: "edit" });
  if (!targetSurfaceId) {
    toast({ kind: "error", message: "Could not open the file." });
    return false;
  }
  // An untargeted request could be consumed by another pane before the rail opens.
  requestExplorerFileOpen(path, {
    targetSurfaceId,
    ...(options?.commentThreadRef ? { commentThreadRef: options.commentThreadRef } : {}),
  });
  return true;
}
