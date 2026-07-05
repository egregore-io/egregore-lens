// src/stores/bus/useBusChannel.ts
// The app's single bus-listen subscription. Mounted once (beside useGlobalAguiBridge).
// Opens a per-subscriber `bus:<id>` channel, feeds every fact into busRouter. The id
// isolates this webview's feed (detached windows each get their own).
import { useEffect } from "react";
import { openRuntimeBusChannel } from "@/runtime/busChannel";
import { dispatchBusFact } from "./busRouter";

export function useBusChannel(): void {
  useEffect(() => {
    const controller = new AbortController();
    let subscription: { close(): void } | undefined;

    void openRuntimeBusChannel(
      ({ kind, payload }) => {
        dispatchBusFact(kind, payload);
      },
      { signal: controller.signal },
    ).then((nextSubscription) => {
      subscription = nextSubscription;
      if (controller.signal.aborted) nextSubscription.close();
    });

    return () => {
      controller.abort();
      subscription?.close();
    };
  }, []);
}
