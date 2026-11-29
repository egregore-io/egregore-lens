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
import { useEffect } from "react";
import type { WaitingAgentRequest } from "@/ports/attention";
import { WaitingAgentToast } from "@/ui/features/attention";
import { assertOverlayHostSingleton } from "@/ui/workbench/contracts/conformanceGate";

// L7 I1 — single-mount counter for ToastHost (parallel authority to OverlayHost).
let toastHostMountCount = 0;

export function ToastHost({
  waiting,
}: {
  waiting?: {
    requests: readonly WaitingAgentRequest[];
    onOpenRequest(requestKey: string): void;
  };
}) {
  const toasts = useToasts();

  // L7 I1 — fail loud if a second ToastHost is mounted. ToastHost is the single
  // mount for the toast lane; a second would render a parallel viewport.
  useEffect(() => {
    toastHostMountCount += 1;
    assertOverlayHostSingleton("ToastHost", toastHostMountCount > 1);
    return () => {
      toastHostMountCount -= 1;
    };
  }, []);

  if (toasts.length === 0 && !waiting?.requests.length) return null;
  return (
    <ToastViewport>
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
      {waiting ? <WaitingAgentToast {...waiting} /> : null}
    </ToastViewport>
  );
}
