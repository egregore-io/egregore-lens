import { useEffect } from "react";
import { nativeListen } from "@/runtime/transports/nativeEvents";
import { GLOBAL_AGUI_CHANNEL, decodeAguiFrame } from "@/runtime/agui/types";

// App-level consumer for the GLOBAL `agui` channel.
//
// The backend routes change-notifications (`bridge_events.emit_change` → `sessions_changed`,
// `projects_changed`, …) through the AG-UI seam as CUSTOM events on the GLOBAL `agui` channel —
// NOT the per-session `agui:<id>` channel the native reader subscribes to. The CopilotKit
// transport used to own the global-channel listen; deleting it left these app-level signals with
// no consumer, so a freshly minted/renamed/archived session never told the rail to refresh.
//
// This translates each change-notification into the frontend's existing refresh signal (the rail
// listens for `lens:sessions-refresh`). Mounted once. Extend the map as other domains grow a
// window-event refresh listener (today only sessions does; profiles/projects/scaffolds refresh via
// their own ports and are intentionally not bridged here yet).
const CHANGE_REFRESH_EVENTS: Record<string, string> = {
  sessions_changed: "lens:sessions-refresh",
};

export function useGlobalAguiBridge(): void {
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void nativeListen<string>(GLOBAL_AGUI_CHANNEL, ({ payload }) => {
      if (cancelled) return;
      for (const event of decodeAguiFrame(payload)) {
        const { type, name } = event as { type?: string; name?: string };
        if (type !== "CUSTOM" || typeof name !== "string") continue;
        const refreshEvent = CHANGE_REFRESH_EVENTS[name];
        if (refreshEvent) window.dispatchEvent(new CustomEvent(refreshEvent));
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
