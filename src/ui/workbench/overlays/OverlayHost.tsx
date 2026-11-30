import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  closeOverlay,
  useOverlays,
} from "@/stores/workbench/overlays/overlayStore";
import { useLayoutPort } from "@/stores/workbench/layout";
import { resolveRegionExit } from "@/ui/workbench/contracts";
import { assertOverlayHostSingleton } from "@/ui/workbench/contracts/conformanceGate";
import { getOverlay, getDismissal } from "./overlayRegistry";
import { buildEscapeCoordinator } from "./escapeCoordinator";
import "./overlays.css";

// L7 I1 — single-mount counter. OverlayHost owns the one escape coordinator over
// the whole overlay stack; a second mount would install a competing coordinator
// and break singleton de-dupe + escape precedence. The assert fires on mount.
let overlayHostMountCount = 0;

/**
 * OverlayHost renders all open overlays into portals on document.body.
 * It owns the single Escape-key coordinator (host modal overlays & registered
 * portaled dialogs first → floating workbench windows second → active takeover
 * exit third → non-takeover exclusive region exit fourth). The coordinator is
 * always armed — it does not gate on whether overlays are currently open, so
 * Escape can fall through to a region exit even with an empty overlay stack.
 *
 * Backdrop-click dismissal is also centralized here: when an overlay's
 * `dismissal.backdrop` is true, clicking the `.lens-overlay-band` wrapper
 * (outside the modal panel) closes it. Individual overlays must NOT add their
 * own backdrop `onMouseDown` handler — the host owns this invariant.
 *
 * Mount this once at the App root, as a sibling of ToastHost / ControlRequestsHost.
 * It renders null when the stack is empty.
 */
export function OverlayHost() {
  const stack = useOverlays();
  const layout = useLayoutPort();

  // L7 I1 — fail loud if a second OverlayHost is mounted (e.g. by a feature that
  // re-creates the chrome). The counter is balanced on unmount.
  useEffect(() => {
    overlayHostMountCount += 1;
    assertOverlayHostSingleton("OverlayHost", overlayHostMountCount > 1);
    return () => {
      overlayHostMountCount -= 1;
    };
  }, []);

  // Keep a ref to the freshest layout port so the coordinator closure never
  // captures a stale value (the ref updates on every render; the coordinator
  // listener is registered exactly once).
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  // Single, always-armed Escape coordinator. No dependency on stack.length —
  // the coordinator itself reads overlay + takeover state at event time.
  // Pass a getter for non-takeover exclusive exits so step 3 of the precedence
  // can invoke the active exclusive region's exit when no takeover is present.
  useEffect(() => {
    function getExclusiveRegionExit(): (() => void) | null {
      const { state, closeSurface, replaceRegionSurface, openSurface } =
        layoutRef.current;

      // Resolve the exit only for the ACTIVE/focused region. Scanning all
      // regions in insertion order would fire the exit of an inactive exclusive
      // region instead of the one the user is actually working in.
      const region = state.regions[state.activeRegionId];
      if (!region?.activeSurfaceId) return null;
      const surface = state.surfaces[region.activeSurfaceId];
      if (!surface) return null;
      if (surface.regionClaim !== "exclusive") return null;
      if (!surface.exit) return null;
      // If exit is deactivate-view the takeover step (step 2) already covers
      // it; skip to avoid double-firing.
      if (surface.exit.kind === "deactivate-view") return null;

      const ports = {
        deactivateView: () => {
          /* covered by step 2 */
        },
        closeSurface,
        replaceRegionSurface: (regionId: string, base: Parameters<typeof replaceRegionSurface>[1]) =>
          replaceRegionSurface(
            regionId as Parameters<typeof replaceRegionSurface>[0],
            base,
          ),
        openSurface,
      };
      return resolveRegionExit(surface.exit, ports);
    }

    return buildEscapeCoordinator({ getExclusiveRegionExit });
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
          // L7 I4 makes this unreachable in normal flow: openOverlay hard-rejects
          // unregistered kinds before they reach the stack. Throw on drift so a
          // registry/state desync never silently renders nothing.
          throw new Error(
            `[overlay-gate] OverlayHost: instance kind "${instance.ref.kind}"` +
              ` has no registered component but reached the render stack.` +
              ` This is a registry/state desync — the I4 gate should have rejected it at openOverlay.`,
          );
        }

        const dismissal = getDismissal(instance.ref.kind);
        const close = () => closeOverlay(instance.id);

        // createPortal's third argument is the React key for reconciliation.
        return createPortal(
          <div
            className="lens-overlay-band"
            data-band={instance.band}
            data-overlay-kind={instance.ref.kind}
            onMouseDown={
              dismissal?.backdrop
                ? (event) => {
                    if (event.target === event.currentTarget) close();
                  }
                : undefined
            }
          >
            <Component overlayRef={instance.ref} close={close} />
          </div>,
          document.body,
          instance.id,
        );
      })}
    </>
  );
}
