import {
  dismissToast,
  holdToast,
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
import { useContext, useEffect, useRef, useState } from "react";
import { useEdgeStack } from "@/ui/design/motion/useEdgeStack";
import { assertOverlayHostSingleton } from "@/ui/workbench/contracts/conformanceGate";

// L7 I1 — single-mount counter for ToastHost (parallel authority to OverlayHost).
let toastHostMountCount = 0;

export function ToastHost() {
  const toasts = useToasts();
  const mount = useContext(BannerMount);
  const [lane, setLane] = useState<HTMLDivElement | null>(null);
  const stack = useRef<HTMLDivElement | null>(null);
  useEdgeStack(stack, ".lens-toast", Boolean(mount));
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
    <ToastViewport viewportRef={mount ? setLane : stack}>
      {mount && <div className="lens-phone-controls" ref={mount} />}
      {toasts.map((entry) => (
        <Toast key={entry.id} tone={entry.kind}
          onPointerEnter={() => holdToast(entry.id, true)}
          onPointerLeave={(event) => {
            const el = event.currentTarget;
            if (!el.contains(document.activeElement) && !el.querySelector("details[open]")) {
              holdToast(entry.id, false);
            }
          }}
          onFocus={() => holdToast(entry.id, true)}
          onBlur={(event) => {
            const { currentTarget, relatedTarget } = event;
            if (
              !currentTarget.contains(relatedTarget) &&
              !currentTarget.matches(":hover") &&
              !currentTarget.querySelector("details[open]")
            ) {
              holdToast(entry.id, false);
            }
          }}>
          <div className="u-min-w-0 u-flex-1 lens-toast-body">
            <span className="lens-toast-message">{entry.message}</span>
            {entry.details ? (
              <details
                className="lens-toast-details"
                onToggle={(event) => {
                  const open = event.currentTarget.open;
                  const toastEl = event.currentTarget.closest(".lens-toast");
                  holdToast(
                    entry.id,
                    open || Boolean(toastEl && (toastEl.matches(":hover") || toastEl.contains(document.activeElement))),
                  );
                }}
              >
                <summary>Details</summary>
                <pre className="lens-toast-details-text">{entry.details}</pre>
              </details>
            ) : null}
          </div>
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
