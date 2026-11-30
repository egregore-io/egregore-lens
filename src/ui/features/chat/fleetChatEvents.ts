import { useEffect } from "react";
import type { SessionMeta } from "@/ports";

export const FLEET_CHAT_OPEN_EVENT = "lens:fleet-chat-open";

export type FleetChatSessionTarget = {
  id: string;
  title: string;
  provider?: string | null;
  profileName?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  running?: boolean;
  kind?: "fleet" | "concierge" | "last-chat";
};

export function requestFleetChatWindow(
  session: SessionMeta,
  options?: {
    kind?: FleetChatSessionTarget["kind"];
    projectName?: string | null;
  },
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<FleetChatSessionTarget>(FLEET_CHAT_OPEN_EVENT, {
      detail: {
        id: session.id,
        kind: options?.kind ?? "fleet",
        profileName: session.profile_name ?? null,
        projectId: session.project_id ?? null,
        projectName: options?.projectName ?? null,
        provider: session.provider ?? null,
        running: Boolean(session.is_running),
        title: session.title || "Untitled session",
      },
    }),
  );
}

export function useFleetChatWindowRequests(
  onOpen: (target: FleetChatSessionTarget) => void,
): void {
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOpen = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const target = fleetChatTarget(event.detail);
      if (target) onOpen(target);
    };
    window.addEventListener(FLEET_CHAT_OPEN_EVENT, handleOpen);
    return () => {
      window.removeEventListener(FLEET_CHAT_OPEN_EVENT, handleOpen);
    };
  }, [onOpen]);
}

function fleetChatTarget(value: unknown): FleetChatSessionTarget | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!id) return null;
  const title = typeof record.title === "string" ? record.title.trim() : "";
  return {
    id,
    kind: record.kind === "concierge" ? "concierge" : "fleet",
    profileName:
      typeof record.profileName === "string" ? record.profileName : null,
    projectId: typeof record.projectId === "string" ? record.projectId : null,
    projectName:
      typeof record.projectName === "string" ? record.projectName : null,
    provider: typeof record.provider === "string" ? record.provider : null,
    running: Boolean(record.running),
    title: title || "Untitled session",
  };
}
