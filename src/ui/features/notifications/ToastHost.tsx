import {
  dismissToast,
  runToastAction,
  useToasts,
} from "@/stores/toasts";
import {
  Toast,
  ToastAction,
  ToastDismiss,
  ToastViewport,
} from "@/ui/design/patterns";
import { BannerMount, useBannerBounds } from "./PhoneBanner";
import { useContext, useEffect, useState } from "react";
import { assertOverlayHostSingleton } from "@/ui/workbench/contracts/conformanceGate";

// L7 I1 — single-mount counter for ToastHost (parallel authority to OverlayHost).
let toastHostMountCount = 0;

export function ToastHost() {
  const toasts = useToasts();
  const mount = useContext(BannerMount);
  const [lane, setLane] = useState<HTMLDivElement | null>(null);
  useBannerBounds(mount ? lane : null, toasts.length > 0);

  // L7 I1 — fail loud if a second ToastHost is mounted. ToastHost is the single
  // mount for the toast lane; a second would render a parallel viewport.
  useEffect(() => {
    toastHostMountCount += 1;
    assertOverlayHostSingleton("ToastHost", toastHostMountCount > 1);
    return () => {
      toastHostMountCount -= 1;
    };
  }, []);

  if (!mount && toasts.length === 0) return null;
  return (
    <ToastViewport viewportRef={mount ? setLane : undefined}>
      {mount && <div className="lens-phone-controls" ref={mount} />}
      {toasts.map((entry) => (
        <Toast key={entry.id} tone={entry.kind}>
          <span className="u-min-w-0 u-flex-1 u-truncate">{entry.message}</span>
          {entry.actionLabel ? (
            <ToastAction
              label={entry.actionLabel}
              onClick={() => runToastAction(entry.id)}
            />
          ) : null}
          <ToastDismiss
            onClick={() => dismissToast(entry.id, { expire: true })}
          />
        </Toast>
      ))}
    </ToastViewport>
  );
}
