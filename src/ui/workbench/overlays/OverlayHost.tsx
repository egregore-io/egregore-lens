import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import {
  closeOverlay,
  consumeSkipOverlayFocusRestore,
  peekTopModalOverlay,
  registerOverlayHostMount,
  useOverlays,
  type CloseOverlayOptions,
  type OverlayInstance,
} from "@/stores/workbench/overlays/overlayStore";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { resolveRegionExit } from "@/ui/workbench/contracts";
import { assertOverlayHostSingleton } from "@/ui/workbench/contracts/conformanceGate";
import { ReferenceTicketOpener } from "@/ui/features/references/chips/referenceOverlay";
import {
  getDismissal,
  getOverlay,
  getOverlayBandMeta,
  type OverlayComponent,
  type OverlayDismissal,
} from "./overlayRegistry";
import { buildEscapeCoordinator } from "./escapeCoordinator";
import "./overlays.css";

// L7 I1 — single-mount counter. OverlayHost owns the one escape coordinator over
// the whole overlay stack; a second mount would install a competing coordinator
// and break singleton de-dupe + escape precedence. The assert fires on mount.
let overlayHostMountCount = 0;

function findOverlayBandElement(overlayId: string): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const bands = document.querySelectorAll<HTMLElement>("[data-overlay-id]");
  for (const band of bands) {
    if (band.dataset.overlayId === overlayId) return band;
  }
  return null;
}

function OverlayBandItem({
  instance,
  Component,
  dismissal,
  bandClassName,
  bandPlacement,
  close,
}: {
  instance: OverlayInstance;
  Component: OverlayComponent<OverlayInstance["ref"]["kind"]>;
  dismissal: OverlayDismissal | null;
  bandClassName?: string;
  bandPlacement?: "center" | "sheet";
  close: (options?: CloseOverlayOptions) => void;
}) {
  const bandRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(instance.returnFocusTo ?? null);
  if (instance.returnFocusTo !== undefined) {
    returnFocusRef.current = instance.returnFocusTo;
  }

  // Centralized focus restoration on modal unmount:
  // - skipped when the close explicitly suppressed focus restore (navigation / origin return)
  // - skipped when focus was already moved intentionally to another interactive element
  // - if another modal remains on top of the stack, restores only when the trigger lives
  //   inside that now-top modal (e.g. closing a Decision dialog over a Ticket pop-up).
  useEffect(() => {
    const id = instance.id;
    return () => {
      if (consumeSkipOverlayFocusRestore(id)) return;
      const target = returnFocusRef.current;
      if (!target || !target.isConnected) return;
      const active = document.activeElement;
      const band = bandRef.current;
      const focusEligible =
        !active ||
        active === document.body ||
        active === document.documentElement ||
        (band !== null && band.contains(active));
      if (!focusEligible) return;
      const remainingTop = peekTopModalOverlay();
      if (remainingTop) {
        const topBand = findOverlayBandElement(remainingTop.id);
        if (!topBand || !topBand.contains(target)) return;
      }
      target.focus({ preventScroll: true });
    };
  }, [instance.id]);

  const handleBackdropDismiss = dismissal?.backdrop
    ? (event: { target: EventTarget | null; currentTarget: EventTarget | null }) => {
        if (event.target === event.currentTarget) close();
      }
    : undefined;

  return (
    <div
      ref={bandRef}
      className={cn("lens-overlay-band", bandClassName)}
      data-band={instance.band}
      data-overlay-kind={instance.ref.kind}
      data-overlay-id={instance.id}
      {...(bandPlacement ? { "data-placement": bandPlacement } : {})}
      onMouseDown={handleBackdropDismiss}
      onPointerDown={handleBackdropDismiss}
    >
      <Component
        overlayRef={instance.ref}
        close={close}
        overlayId={instance.id}
      />
    </div>
  );
}

/**
 * OverlayHost is the single centralized modal host for the entire workbench.
 * It renders all open modal overlays (Command Palette, Session Search, Create
 * Project, Action Board Ticket Pop-up, Reference Overlays, Overview Decision
 * Pop-up) into portals on document.body, owns the single Escape-key coordinator,
 * centralizes scrim/backdrop dismissal, and restores focus to trigger origins.
 *
 * Floating pop-outs live in LayoutStore (FloatingSurfaceLayer); Hover Peeks
 * (ReferencePeek) live in their own transient pointer-preview layer.
 *
 * Mount this once at the App root, as a sibling of ToastHost / ControlRequestsHost.
 */
export function OverlayHost() {
  const stack = useOverlays();
  const layout = useLayoutPortOptional();

  // L7 I1 — fail loud if a second OverlayHost is mounted (e.g. by a feature that
  // re-creates the chrome). The counter and host-mount registration balance on unmount.
  useEffect(() => {
    overlayHostMountCount += 1;
    assertOverlayHostSingleton("OverlayHost", overlayHostMountCount > 1);
    const releaseHost = registerOverlayHostMount();
    return () => {
      releaseHost();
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
  // Pass a getter for non-takeover exclusive exits so step 4 of the precedence
  // can invoke the active exclusive region's exit when no takeover is present.
  useEffect(() => {
    function getExclusiveRegionExit(): (() => void) | null {
      const currentLayout = layoutRef.current;
      if (!currentLayout) return null;
      const { state, closeSurface, replaceRegionSurface, openSurface } =
        currentLayout;

      // Resolve the exit only for the ACTIVE/focused region. Scanning all
      // regions in insertion order would fire the exit of an inactive exclusive
      // region instead of the one the user is actually working in.
      const region = state.regions[state.activeRegionId];
      if (!region?.activeSurfaceId) return null;
      const surface = state.surfaces[region.activeSurfaceId];
      if (!surface) return null;
      if (surface.regionClaim !== "exclusive") return null;
      if (!surface.exit) return null;
      // If exit is deactivate-view the takeover step already covers it; skip to
      // avoid double-firing.
      if (surface.exit.kind === "deactivate-view") return null;

      const ports = {
        deactivateView: () => {
          /* covered by takeover step */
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

  return (
    <>
      <ReferenceTicketOpener />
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
        const bandMeta = getOverlayBandMeta(instance.ref.kind);
        const close = (options?: CloseOverlayOptions) =>
          closeOverlay(instance.id, options);

        // createPortal's third argument is the React key for reconciliation.
        return createPortal(
          <OverlayBandItem
            instance={instance}
            Component={Component}
            dismissal={dismissal}
            {...(bandMeta?.bandClassName ? { bandClassName: bandMeta.bandClassName } : {})}
            {...(bandMeta?.bandPlacement ? { bandPlacement: bandMeta.bandPlacement } : {})}
            close={close}
          />,
          document.body,
          instance.id,
        );
      })}
    </>
  );
}
