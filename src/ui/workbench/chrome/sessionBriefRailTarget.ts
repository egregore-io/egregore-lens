import type { SurfaceAssociation } from "@/ui/workbench/protocol";

export type ClosedRightRailTarget =
  | "egregore-session-brief"
  | "new-pane"
  | "default";

export type SessionInspectTarget =
  | "egregore-session-brief"
  | "extension-session-brief"
  | "new-chat"
  | "unavailable";

export function resolveChatPaneSessionId({
  associations,
  params,
  sessionId,
}: {
  associations?: readonly SurfaceAssociation[] | null;
  params?: Record<string, unknown> | null;
  sessionId?: string | null;
}): string | null {
  const direct = normalizeSessionId(sessionId);
  if (direct) return direct;

  const paramSessionId = normalizeSessionId(params?.sessionId);
  if (paramSessionId) return paramSessionId;

  for (const association of associations ?? []) {
    if (association.type !== "session") continue;
    const associatedSessionId = normalizeSessionId(association.sessionId);
    if (associatedSessionId) return associatedSessionId;
  }

  return null;
}

export function resolveClosedRightRailTarget({
  activeSessionId,
  mainPaneKind,
  mainPanePresentation,
  mainPaneSessionId,
}: {
  activeSessionId?: string | null;
  mainPaneKind?: string | null;
  mainPanePresentation?: string | null;
  mainPaneSessionId?: string | null;
}): ClosedRightRailTarget {
  const target = resolveSessionInspectTarget({
    activeSessionId,
    mainPaneKind,
    mainPanePresentation,
    mainPaneSessionId,
  });
  if (target === "egregore-session-brief") return "egregore-session-brief";
  if (target === "new-chat") return "new-pane";
  return "default";
}

export function resolveSessionInspectTarget({
  activeSessionId,
  mainPaneKind,
  mainPanePresentation,
  mainPaneSessionId,
}: {
  activeSessionId?: string | null;
  mainPaneKind?: string | null;
  mainPanePresentation?: string | null;
  mainPaneSessionId?: string | null;
}): SessionInspectTarget {
  if (mainPaneKind !== "chat" && mainPanePresentation === "chat") {
    return "extension-session-brief";
  }
  if (mainPaneKind !== "chat") return "unavailable";
  return normalizeSessionId(mainPaneSessionId) ||
    normalizeSessionId(activeSessionId)
    ? "egregore-session-brief"
    : "new-chat";
}

function normalizeSessionId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}
