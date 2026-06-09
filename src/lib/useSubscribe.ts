// React hook over runtime event subscriptions. One-liner replacement for
// the manual `refreshKey` polling pattern: panels just call
//
//   useSubscribe("profiles_changed", refresh);
//
// and re-fetch whenever the backend emits the channel. Cleanup is
// automatic on unmount + when `channel` changes.
//
// Why a hook on top of subscribe(): listen() is async, so the unlisten
// function comes back via a Promise. The hook handles the
// "subscribe-but-component-unmounts-before-promise-resolves" race so
// callers don't have to.

import { useEffect, useRef } from "react";
import { useLensRuntime } from "@/runtime";
import type { LensChannel } from "@/runtime/types/events";
import type { UnlistenFn } from "@tauri-apps/api/event";

export function useSubscribe<T = unknown>(
  channel: LensChannel | string,
  handler: (payload: T) => void,
): void {
  const runtime = useLensRuntime();

  // Keep handler in a ref so subscribe-time captures the latest closure.
  // Otherwise we'd re-subscribe on every render where handler is a
  // new function reference (React inline functions, effect deps, etc.).
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    let cancelled = false;
    let cleanup: UnlistenFn | undefined;

    runtime.events.subscribe<T>(channel, (payload) => {
      handlerRef.current(payload);
    }).then((fn) => {
      if (cancelled) {
        // Unmounted before the listener registered — clean up immediately.
        fn();
      } else {
        cleanup = fn;
      }
    });

    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [channel, runtime]);
}
