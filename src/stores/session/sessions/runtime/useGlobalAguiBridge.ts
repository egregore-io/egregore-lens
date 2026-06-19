import { useEffect } from "react";
import { nativeListen } from "@/runtime/transports/nativeEvents";
import { GLOBAL_AGUI_CHANNEL, decodeAguiFrame } from "@/runtime/agui/types";
import { decodeRuntimeEvent } from "@/runtime/agui/runtimeEvents";
import {
  ingestControlRequest,
  ingestControlResolved,
} from "@/stores/controlRequests/controlRequests";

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
// `session.turn.*` telemetry rides the per-session channel and is handled there
// (`applyTurnStatusEvent`), so it never reaches this switch.
const CHANGE_REFRESH_EVENTS: Record<string, string> = {
  "sessions.changed": "lens:sessions-refresh",
};

export function useGlobalAguiBridge(): void {
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void nativeListen<string>(GLOBAL_AGUI_CHANNEL, ({ payload }) => {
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
          case "sessions.changed": {
            const refreshEvent = CHANGE_REFRESH_EVENTS[runtime.kind];
            if (refreshEvent) window.dispatchEvent(new CustomEvent(refreshEvent));
            break;
          }
          default:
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
