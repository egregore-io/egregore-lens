import { useEffect } from "react";
import { createPortal } from "react-dom";
import {
  closeOverlay,
  useOverlays,
} from "@/stores/workbench/overlays/overlayStore";
import { getOverlay } from "./overlayRegistry";
import { buildEscapeCoordinator } from "./escapeCoordinator";
import "./overlays.css";

/**
 * OverlayHost renders all open overlays into portals on document.body.
 * It owns the single Escape-key coordinator (overlays first → active takeover
 * exit second). The coordinator is always armed — it does not gate on whether
 * overlays are currently open, so Escape can fall through to the takeover exit
 * even with an empty overlay stack.
 *
 * Mount this once at the App root, as a sibling of ToastHost / ControlRequestsHost.
 * It renders null when the stack is empty.
 */
export function OverlayHost() {
  const stack = useOverlays();

  // Single, always-armed Escape coordinator. No dependency on stack.length —
  // the coordinator itself reads overlay + takeover state at event time.
  useEffect(() => {
    return buildEscapeCoordinator();
  }, []);

  if (stack.length === 0) return null;

  return (
    <>
      {stack.map((instance) => {
        // The registry stores components typed to the full OverlayRef union, so
        // `overlayRef={instance.ref}` (an OverlayRef) is directly assignable —
        // no cast needed. The prop is NOT named `ref` (React reserves that).
        const Component = getOverlay(instance.ref.kind);
        if (!Component) {
          console.warn(
            `[OverlayHost] No component registered for overlay kind "${instance.ref.kind}". ` +
              `This is a bug — call registerOverlay("${instance.ref.kind}", ...) before opening this overlay.`,
          );
          return null;
        }

        // createPortal's third argument is the React key for reconciliation.
        return createPortal(
          <div className="lens-overlay-band" data-band={instance.band}>
            <Component
              overlayRef={instance.ref}
              close={() => closeOverlay(instance.id)}
            />
          </div>,
          document.body,
          instance.id,
        );
      })}
    </>
  );
}
