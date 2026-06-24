// src/stores/bus/useBusChannel.ts
// The app's single bus-listen subscription. Mounted once (beside useGlobalAguiBridge).
// Opens a per-subscriber `bus:<id>` channel, feeds every fact into busRouter. The id
// isolates this webview's feed (detached windows each get their own).
import { useEffect } from "react";
import { nativeListen } from "@/runtime/transports/nativeEvents";
import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { BUS_CHANNEL_PREFIX } from "@/lib/protocol";
import { dispatchBusFact } from "./busRouter";

interface BusFrame {
  kind: string;
  payload: unknown;
}

export function useBusChannel(): void {
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    // App-code randomness is fine here (this is not a deterministic workflow script).
    const channelId = `c-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;

    void nativeListen<BusFrame>(`${BUS_CHANNEL_PREFIX}${channelId}`, ({ payload: frame }) => {
      if (cancelled || !frame || typeof frame !== "object") return;
      const { kind, payload } = frame as BusFrame;
      if (typeof kind === "string") dispatchBusFact(kind, payload);
    }).then((dispose) => {
      if (cancelled) {
        dispose();
        return;
      }
      unlisten = dispose;
      // Fire-and-forget: in a backend-less renderer (tests/preview) this rejects;
      // swallow it so the absent bus endpoint never surfaces an unhandled rejection.
      void invokeBackend("bus.subscribe", { channel_id: channelId }).catch(() => {});
    });

    return () => {
      cancelled = true;
      unlisten?.();
      void invokeBackend("bus.unsubscribe", { channel_id: channelId }).catch(() => {});
    };
  }, []);
}
