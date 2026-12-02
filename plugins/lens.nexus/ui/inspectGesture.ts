// The kernel's inspect gesture (lens:session-inspect, from a chat's ⓘ and the
// rail toggle) names the main pane it is for: its contribution, surface id and
// params. The brief opened is that pane's, never a global "last active" lane:
// a side or floating conversation can be the active one while the header still
// belongs to main (Bravo, 2026-12-02).

export type InspectGestureDetail = {
  mainContributionId?: string | null;
  mainPanePresentation?: string | null;
  mainSurfaceId?: string | null;
  mainSurfaceParams?: Record<string, unknown> | null;
};

export type InspectLane =
  | { mode: "thread"; target: string; gatewayUrl?: string }
  | { mode: "session" | "dm"; target: string; agentId?: string; sessionId?: string; gatewayUrl?: string };

export function inspectGestureDetail(event: Event): InspectGestureDetail | null {
  if (!(event instanceof CustomEvent)) return null;
  const detail = event.detail as unknown;
  return detail && typeof detail === "object" ? (detail as InspectGestureDetail) : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The main Nexus conversation's lane, read from the pane the gesture names. */
export function mainInspectLane(detail: InspectGestureDetail | null): InspectLane | null {
  if (detail?.mainContributionId !== "nexus-conversation") return null;
  const params = detail.mainSurfaceParams;
  if (!params || typeof params !== "object") return null;
  const target = text(params.target);
  if (!target) return null;
  const gatewayUrl = text(params.gatewayUrl);
  const mode = params.mode === "session" || params.mode === "dm" ? params.mode : params.mode === "thread" ? "thread" : null;
  if (!mode) return null;
  if (mode === "thread") return { mode, target, ...(gatewayUrl ? { gatewayUrl } : {}) };
  const agentId = text(params.agentId);
  const sessionId = text(params.sessionId);
  return {
    mode,
    target,
    ...(agentId ? { agentId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(gatewayUrl ? { gatewayUrl } : {}),
  };
}

/** A side or floating conversation claims a gesture only when it names that
 *  conversation's own surface; a gesture for the main pane is not its own. */
export function gestureIsForSurface(detail: InspectGestureDetail | null, surfaceId: string | null): boolean {
  if (!detail || detail.mainSurfaceId === undefined) return true; // an older caller names no surface
  return detail.mainSurfaceId !== null && detail.mainSurfaceId === surfaceId;
}
