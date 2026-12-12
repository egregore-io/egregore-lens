// The kernel's inspect gesture (lens:session-inspect, from a chat's ⓘ and the
// rail toggle) names the main pane it is for: its contribution, surface id and
// params. The brief opened is that pane's, never a global "last active" lane:
// a side or floating conversation can be the active one while the header still
// belongs to main (Bravo, 2026-12-02).

export type InspectGestureDetail = {
  mainContributionId?: string | null;
  mainExtensionId?: string | null;
  mainChatBinding?: {
    resolverId?: string;
    target?: Record<string, unknown>;
  } | null;
  mainPanePresentation?: string | null;
  mainSurfaceId?: string | null;
  mainSurfaceParams?: Record<string, unknown> | null;
};

export type InspectLane =
  | { mode: "thread"; target: string; threadId?: string; gatewayUrl?: string }
  | { mode: "session" | "dm"; target: string; agentId?: string; sessionId?: string; node?: string; gatewayUrl?: string };

const NEXUS_EXTENSION_ID = "lens.nexus";
const NEXUS_BINDING_RESOLVER_ID = "lens.nexus.conversation";

export function inspectGestureDetail(event: Event): InspectGestureDetail | null {
  if (!(event instanceof CustomEvent)) return null;
  const detail = event.detail as unknown;
  return detail && typeof detail === "object" ? (detail as InspectGestureDetail) : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Validate a stamped resolver-owned ChatPaneBinding against the surface params.
 *  Returns false if the binding belongs to another resolver or contradicts any
 *  identity field carried in params (Bravo follow-up, 2026-12-02). */
function bindingMatchesParams(
  binding: NonNullable<InspectGestureDetail["mainChatBinding"]>,
  params: Record<string, unknown>,
): boolean {
  if (binding.resolverId !== NEXUS_BINDING_RESOLVER_ID) return false;
  const bt = binding.target;
  if (!bt || typeof bt !== "object") return false;
  for (const field of ["mode", "target", "agentId", "sessionId", "gatewayUrl", "threadId"] as const) {
    const bVal = text(bt[field]);
    const pVal = text(params[field]);
    if (bVal !== undefined && pVal !== undefined && bVal !== pVal) return false;
  }
  const bNode = text(bt.node)?.toLowerCase();
  const pNode = text(params.node)?.toLowerCase();
  if (bNode !== undefined && pNode !== undefined && bNode !== pNode) return false;
  return true;
}

/** The main Nexus conversation's lane, read from the pane the gesture names. */
export function mainInspectLane(detail: InspectGestureDetail | null): InspectLane | null {
  if (detail?.mainContributionId !== "nexus-conversation") return null;
  // Refuse gestures stamped with a different owning extension.
  if (
    detail.mainExtensionId !== undefined &&
    detail.mainExtensionId !== null &&
    detail.mainExtensionId !== NEXUS_EXTENSION_ID
  ) {
    return null;
  }
  const params = detail.mainSurfaceParams;
  if (!params || typeof params !== "object") return null;
  if (detail.mainChatBinding && !bindingMatchesParams(detail.mainChatBinding, params)) {
    return null;
  }
  const bt = detail.mainChatBinding?.target;
  const target = text(bt?.target) ?? text(params.target);
  if (!target) return null;
  const gatewayUrl = text(bt?.gatewayUrl) ?? text(params.gatewayUrl);
  const rawMode = bt?.mode ?? params.mode;
  const mode = rawMode === "session" || rawMode === "dm" ? rawMode : rawMode === "thread" ? "thread" : null;
  if (!mode) return null;
  if (mode === "thread") {
    const threadId = text(bt?.threadId) ?? text(params.threadId);
    return {
      mode,
      target,
      ...(threadId ? { threadId } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
    };
  }
  const agentId = text(bt?.agentId) ?? text(params.agentId);
  const sessionId = text(bt?.sessionId) ?? text(params.sessionId);
  const node = (text(bt?.node) ?? text(params.node))?.toLowerCase();
  return {
    mode,
    target,
    ...(agentId ? { agentId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(node ? { node } : {}),
    ...(gatewayUrl ? { gatewayUrl } : {}),
  };
}

/** A side or floating conversation claims a gesture only when it names that
 *  conversation's own surface; a gesture for the main pane is not its own. */
export function gestureIsForSurface(detail: InspectGestureDetail | null, surfaceId: string | null): boolean {
  if (!detail || detail.mainSurfaceId === undefined) return true; // an older caller names no surface
  return detail.mainSurfaceId !== null && detail.mainSurfaceId === surfaceId;
}
