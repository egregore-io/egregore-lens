import {
  chatPaneBindingKey,
  isChatPaneBinding,
  type PaneContribution,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";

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
  const bindingKey = isChatPaneBinding(surface.chatBinding)
    ? chatPaneBindingKey(surface.chatBinding)
    : "";
  const params = surface.params
    ? Object.entries(surface.params).sort(([a], [b]) => a.localeCompare(b))
    : [];
  return `${surface.extensionId ?? ""}:${surface.extensionSurfaceId ?? ""}:${bindingKey}:${JSON.stringify(params)}`;
}

/**
 * True when an extension surface is an admitted chat — either a primary chat
 * projection (`presentation: "chat"`) or a bound chat surface carrying a valid
 * `chatBinding` (such as a right-rail project side chat), excluding brief-only
 * inspector views (`presentation: "inspector"`).
 */
export function isExtensionChatSurface(
  surface: SurfaceInstance | null | undefined,
): boolean {
  if (!surface || surface.kind !== "extension") return false;
  if (!surface.extensionId || !surface.extensionSurfaceId) return false;
  if (surface.presentation === "inspector") return false;
  return (
    surface.presentation === "chat" ||
    isChatPaneBinding(surface.chatBinding)
  );
}

/**
 * Derive a last-chat target from the currently active surface when that surface
 * is a non-concierge chat (native Lens chat, extension surface declaring
 * `presentation: "chat"`, or a bound chat surface carrying a valid `chatBinding`).
 * Returns `null` for non-chat surfaces and inspector briefs so callers retain
 * the chat the user was last in.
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

  if (isExtensionChatSurface(activeSurface)) {
    const key = surfaceTargetKey(activeSurface);
    const bindingTitle = activeSurface.chatBinding?.bindingRef?.title?.trim();
    const title =
      activeSurface.title?.trim() ||
      bindingTitle ||
      activeContribution?.title?.trim() ||
      "Chat";
    if (isConciergeLabel(title)) return null;
    const contributionTitle =
      activeSurface.presentation === "chat"
        ? activeContribution?.title?.trim() ?? ""
        : "";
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
    const surfaceSessionId =
      typeof activeSurface.sessionId === "string"
        ? activeSurface.sessionId.trim()
        : "";
    const anchoredSessionId = boundSessionId || surfaceSessionId;
    const sessionId = anchoredSessionId || activeChatSessionId?.trim() || "";
    if (!sessionId) return null;
    if (isConciergeLabel(activeProfileName)) return null;
    const title =
      (anchoredSessionId ? activeSurface.title?.trim() : "") ||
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
  return surface.kind === "chat" || isExtensionChatSurface(surface);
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

export function isLastChatCornerHidden(args: {
  floatingChatOpen: boolean;
  maximizedSurface: SurfaceInstance | null;
  activeTakeover: boolean;
  rightActiveSurface: SurfaceInstance | null;
  mainChatTarget: LastChatTarget | null;
  resolvedLastChat: LastChatTarget | null;
}): boolean {
  if (args.floatingChatOpen) return true;
  if (args.maximizedSurface) {
    return isChatSurface(args.maximizedSurface);
  }
  return (
    !args.activeTakeover &&
    (isChatSurface(args.rightActiveSurface) ||
      sameLastChatTarget(args.mainChatTarget, args.resolvedLastChat))
  );
}
