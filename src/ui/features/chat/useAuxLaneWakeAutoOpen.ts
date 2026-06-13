import { useEffect, useRef } from "react";
import { useChatPort } from "@/stores/session/sessions";
import { requestPaneActivation } from "@/ui/workbench/routing";

// A live wake is at most this old; anything older is cold hydration replaying
// history and must not pop the lane surface open.
const LIVE_WAKE_WINDOW_MS = 20_000;

/** Opens the auxiliary lane surface when an auxiliary actually wakes: a NEW
 * lane turn with a fresh timestamp on the active session. Each wake opens at
 * most once; hydrated history never triggers. */
export function useAuxLaneWakeAutoOpen(): void {
  const chat = useChatPort();
  const openedWakesRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const now = Date.now();
    for (const lane of Object.values(chat.auxLaneState)) {
      for (const turn of lane.turns) {
        const key = `${turn.sessionId}:${lane.laneId}:${turn.turnId ?? turn.id}`;
        if (openedWakesRef.current.has(key)) continue;
        openedWakesRef.current.add(key);
        if (now - turn.timestamp > LIVE_WAKE_WINDOW_MS) continue;
        requestPaneActivation("aux_lane", { slot: "right" });
        return;
      }
    }
  }, [chat.auxLaneState]);
}
