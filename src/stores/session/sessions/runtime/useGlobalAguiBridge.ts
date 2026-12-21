import { useEffect } from "react";
import { listenGlobalAguiChannel } from "@/runtime/agui/channels";
import { decodeAguiFrame } from "@/runtime/agui/types";
import { decodeRuntimeEvent } from "@/runtime/agui/runtimeEvents";
import { subscribeBoardLane } from "@/runtime/lanes/boardLane";
import { subscribeCoreNoticeLanes } from "@/runtime/lanes/coreLanes";
import {
  ingestControlRequest,
  ingestControlResolved,
} from "@/stores/controlRequests/controlRequests";
import { ingestAgentLaneFact } from "@/stores/session/agentLanes";
import {
  LENS_ACTION_ITEMS_REFRESH_EVENT,
  LENS_COMMENT_THREADS_REFRESH_EVENT,
  LENS_PROJECTS_NEEDS_BADGE_EVENT,
  LENS_PROJECTS_REFRESH_EVENT,
  SESSION_AGENT_LANE_FACT_PREFIX,
} from "@/lib/protocol";
import {
  getRuntimeTurnFactSessionId,
  getRuntimeTurnFactAgentId,
  isRuntimeTurnFact,
  RUNTIME_AGENT_TURN_REFRESH_EVENT,
  RUNTIME_TURN_REFRESH_EVENT,
  runtimeTurnFactTargetsNonMainAgent,
  shouldRefreshFromRuntimeTurnFact,
} from "./turnStatusEvents";

// App-level consumer for the GLOBAL `agui` channel.
//
// The python bus relay forwards non-chat bus facts (control.*, sessions_changed,
// …) as out-of-band CUSTOM events on the GLOBAL `agui` channel — NOT the
// per-session `agui:<id>` channel the chat reader subscribes to. The CopilotKit
// transport used to own the global-channel listen; deleting it left these signals
// with no consumer (the rail stopped refreshing; control-request cards stopped
// showing). This is the one global consumer, decoding via `decodeRuntimeEvent`
// and fanning each typed `RuntimeEvent` to its domain. Mounted once.
//
// Stall telemetry rides the per-session channel and is handled there
// (`applyTurnStatusEvent`). Runtime dispatch/impose turn facts can arrive on the
// global channel; terminal runtime-driven turns notify the active matching
// session runtime to refresh chat from PACT.
// Change notifications have no dedicated transport channel: the backend's
// `emit_change` sends them only as CUSTOM events here, so this map is the one
// place they become window refresh events (with the change payload as detail).
const CHANGE_REFRESH_EVENTS: Record<string, string> = {
  "sessions.changed": "lens:sessions-refresh",
  "projects.changed": LENS_PROJECTS_REFRESH_EVENT,
  "action_items.changed": LENS_ACTION_ITEMS_REFRESH_EVENT,
  "comment_threads.changed": LENS_COMMENT_THREADS_REFRESH_EVENT,
  "projects.needs_badge_changed": LENS_PROJECTS_NEEDS_BADGE_EVENT,
};

export function useGlobalAguiBridge(): void {
  // B3: board and ticket/decision discussion changes arrive on the bus
  // lane lens.action-board/items and feed the same refresh events below.
  useEffect(() => subscribeBoardLane(), []);
  // audit D4: profile, agent, scaffold and display-shape notices.
  useEffect(() => subscribeCoreNoticeLanes(), []);
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listenGlobalAguiChannel((payload) => {
      if (cancelled) return;
      for (const event of decodeAguiFrame(payload)) {
        const runtime = decodeRuntimeEvent(event);
        if (runtime === null) continue;
        switch (runtime.kind) {
          case "control.request":
            ingestControlRequest(runtime.payload);
            break;
          case "control.resolved":
            ingestControlResolved(runtime.payload);
            break;
          case "sessions.changed":
          case "projects.changed":
          case "action_items.changed":
          case "comment_threads.changed":
          case "projects.needs_badge_changed": {
            const refreshEvent = CHANGE_REFRESH_EVENTS[runtime.kind];
            if (refreshEvent) {
              window.dispatchEvent(new CustomEvent(refreshEvent, { detail: runtime.payload }));
            }
            break;
          }
          default:
            if (
              runtime.kind.startsWith(SESSION_AGENT_LANE_FACT_PREFIX) &&
              "payload" in runtime
            ) {
              ingestAgentLaneFact(runtime.kind, runtime.payload);
              break;
            }
            if (isRuntimeTurnFact(runtime) && shouldRefreshFromRuntimeTurnFact(runtime)) {
              const sessionId = getRuntimeTurnFactSessionId(runtime);
              if (sessionId) {
                const agentId = getRuntimeTurnFactAgentId(runtime);
                if (agentId && runtimeTurnFactTargetsNonMainAgent(runtime)) {
                  window.dispatchEvent(
                    new CustomEvent(RUNTIME_AGENT_TURN_REFRESH_EVENT, {
                      detail: {
                        agentId,
                        kind: runtime.kind,
                        payload: runtime.payload,
                        sessionId,
                      },
                    }),
                  );
                  break;
                }
                window.dispatchEvent(
                  new CustomEvent(RUNTIME_TURN_REFRESH_EVENT, {
                    detail: {
                      kind: runtime.kind,
                      payload: runtime.payload,
                      sessionId,
                    },
                  }),
                );
              }
            }
            break;
        }
      }
    }).then((dispose) => {
      if (cancelled) dispose();
      else unlisten = dispose;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}
