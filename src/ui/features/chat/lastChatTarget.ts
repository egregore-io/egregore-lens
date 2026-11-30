import type { PaneContribution, SurfaceInstance } from "@/ui/workbench/protocol";

export type FloatingChatSurfaceTarget = Readonly<{
  key: string;
  title: string;
  subtitle?: string | null;
  surface: SurfaceInstance;
}>;

export type LastChatTarget =
  | Readonly<{
      kind: "egregore";
      id: string;
      title: string;
      profileName?: string | null;
    }>
  | Readonly<{
      kind: "surface";
      surfaceTarget: FloatingChatSurfaceTarget;
    }>;

function isConciergeLabel(value: string | null | undefined): boolean {
  const lower = value?.trim().toLowerCase() ?? "";
  return lower.includes("concierge");
}

function isConciergeSurface(surface: SurfaceInstance | null): boolean {
  if (!surface) return false;
  const binding = surface.chatBinding;
  if (binding?.metadata && typeof binding.metadata === "object") {
    const meta = binding.metadata as Record<string, unknown>;
    if (meta.kind === "concierge" || meta.role === "concierge") return true;
  }
  const params = surface.params as Record<string, unknown> | undefined;
  if (params && (params.kind === "concierge" || params.role === "concierge")) {
    return true;
  }
  return false;
}

function surfaceTargetKey(surface: SurfaceInstance): string {
  const params = surface.params ? Object.entries(surface.params).sort(([a], [b]) => a.localeCompare(b)) : [];
  return `${surface.extensionId ?? ""}:${surface.extensionSurfaceId ?? ""}:${JSON.stringify(params)}`;
}

/**
 * Derive a last-chat target from the currently active surface when that surface
 * is a non-concierge chat (native Lens chat OR a plugin surface declaring
 * `presentation: "chat"`). Returns `null` for non-chat surfaces so callers
 * retain the chat the user was last in.
 */
export function captureLastChatTarget(args: {
  activeSurface: SurfaceInstance | null;
  activeContribution?: PaneContribution | null;
  activeChatSessionId: string | null;
  activeSessionTitle: string | null;
  activeProfileName: string | null;
}): LastChatTarget | null {
  const {
    activeSurface,
    activeContribution,
    activeChatSessionId,
    activeSessionTitle,
    activeProfileName,
  } = args;

  if (!activeSurface || isConciergeSurface(activeSurface)) return null;

  if (
    activeSurface.kind === "extension" &&
    activeSurface.presentation === "chat" &&
    activeSurface.extensionId &&
    activeSurface.extensionSurfaceId
  ) {
    const key = surfaceTargetKey(activeSurface);
    const title =
      activeSurface.title?.trim() || activeContribution?.title?.trim() || "Chat";
    if (isConciergeLabel(title)) return null;
    const contributionTitle = activeContribution?.title?.trim() ?? "";
    const normalizedTitle = title.replace(/^#\s*/, "").toLowerCase();
    const subtitle =
      contributionTitle &&
      contributionTitle.toLowerCase() !== normalizedTitle
        ? contributionTitle
        : null;
    const clonedSurface: SurfaceInstance = {
      ...activeSurface,
      id: `floating-last-chat:${key}`,
      params: activeSurface.params ? { ...activeSurface.params } : undefined,
    };
    return {
      kind: "surface",
      surfaceTarget: {
        key,
        title,
        subtitle,
        surface: clonedSurface,
      },
    };
  }

  if (activeSurface.kind === "chat") {
    const boundSessionId =
      activeSurface.chatBinding?.resolverId === "egregore.session" &&
      typeof activeSurface.chatBinding.target?.sessionId === "string"
        ? activeSurface.chatBinding.target.sessionId.trim()
        : "";
    const sessionId = boundSessionId || activeChatSessionId?.trim() || "";
    if (!sessionId) return null;
    if (isConciergeLabel(activeProfileName)) return null;
    const title =
      (boundSessionId ? activeSurface.title?.trim() : "") ||
      activeSessionTitle?.trim() ||
      activeSurface.title?.trim() ||
      "Chat";
    if (isConciergeLabel(title)) return null;
    return {
      kind: "egregore",
      id: sessionId,
      title,
      profileName: activeProfileName,
    };
  }

  return null;
}

/** Fallback when the window started on a non-chat surface before visiting a chat. */
export function fallbackLastChatTarget(args: {
  activeChatSessionId: string | null;
  activeSessionTitle: string | null;
  activeProfileName: string | null;
}): LastChatTarget | null {
  const sessionId = args.activeChatSessionId?.trim() || "";
  if (!sessionId || isConciergeLabel(args.activeProfileName)) return null;
  const title = args.activeSessionTitle?.trim() || "Chat";
  if (isConciergeLabel(title)) return null;
  return {
    kind: "egregore",
    id: sessionId,
    title,
    profileName: args.activeProfileName,
  };
}

export function isChatSurface(
  surface: SurfaceInstance | null | undefined,
): boolean {
  if (!surface) return false;
  return (
    surface.kind === "chat" ||
    (surface.kind === "extension" && surface.presentation === "chat")
  );
}

export function sameLastChatTarget(
  a: LastChatTarget | null,
  b: LastChatTarget | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "egregore" && b.kind === "egregore") {
    return a.id === b.id && a.title === b.title && a.profileName === b.profileName;
  }
  if (a.kind === "surface" && b.kind === "surface") {
    return (
      a.surfaceTarget.key === b.surfaceTarget.key &&
      a.surfaceTarget.title === b.surfaceTarget.title
    );
  }
  return false;
}
