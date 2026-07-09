import { useEffect, useRef } from "react";
import { useChatPort } from "@/stores/session/sessions";
import { useSessionAgentLanes } from "@/stores/session/agentLanes";
import { useLayoutPort } from "@/stores/workbench/layout";

const LIVE_WAKE_WINDOW_MS = 20_000;

/** Opens an agent lane surface when a non-main agent starts running live. */
export function useAgentLaneWakeAutoOpen(): void {
  const chat = useChatPort();
  const sessionId = chat.sessionId;
  const lanes = useSessionAgentLanes(sessionId ?? "");
  const layout = useLayoutPort();
  const openedAgentsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!sessionId) return;
    const now = Date.now();
    for (const lane of Object.values(lanes)) {
      if (lane.isMain || lane.status !== "running") continue;
      const key = `${sessionId}:${lane.agentId}`;
      if (openedAgentsRef.current.has(key)) continue;
      if (now - lane.updatedAt > LIVE_WAKE_WINDOW_MS) continue;
      openedAgentsRef.current.add(key);
      const existing = Object.values(layout.state.surfaces).find(
        (surface) =>
          surface.kind === "auxiliary" &&
          surface.sessionId === sessionId &&
          surface.params?.agentId === lane.agentId,
      );
      if (existing) {
        layout.focusSurface(existing.id);
      } else {
        layout.openSurface({
          kind: "auxiliary",
          title: lane.agentId,
          placement: "split",
          regionAffinity: "right",
          sessionId,
          params: { sessionId, agentId: lane.agentId },
        });
      }
      return;
    }
  }, [lanes, layout, sessionId]);
}
