import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import {
  closeOverlay,
  closesForNavigation,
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
import { WindowLeaves } from "@/ui/design/motion/useOutOf";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { buildEscapeCoordinator, isTopModalLayer } from "./escapeCoordinator";
import { workbenchShortcutOwner } from "./workbenchShortcutOwner";
import { canTakeWholeScreen } from "@/ui/workbench/wholeScreen";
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

/** Longer than the movement back into what it came out of. */
const MOVEMENT_MS = 260;

/** Pop-ups that are closed but still have to be taken apart. A new one of the same kind never waits for them. */
function useLeaving(stack: OverlayInstance[]) {
  const [seen, setSeen] = useState(stack);
  const [leaving, setLeaving] = useState<OverlayInstance[]>([]);
  if (seen !== stack) {
    const gone = typeof requestIdleCallback !== "function" ? [] : seen.filter((one) =>
      !stack.some((open) => open.id === one.id) && getOverlayBandMeta(one.ref.kind)?.takenApartLater && !closesForNavigation(one.id));
    setSeen(stack);
    setLeaving([...leaving, ...gone].filter((one) => !stack.some((open) => open.ref.kind === one.ref.kind)));
  }
  useEffect(() => {
    if (!leaving.length) return;
    let idle = 0;
    const timer = setTimeout(() => { idle = requestIdleCallback(() => setLeaving([]), { timeout: 2000 }); }, MOVEMENT_MS);
    return () => { clearTimeout(timer); if (idle) cancelIdleCallback(idle); };
  }, [leaving]);
  return leaving;
}

function OverlayBandItem({
  instance,
  Component,
  dismissal,
  bandClassName,
  bandPlacement,
  isTop,
  leaves,
  close,
}: {
  instance: OverlayInstance;
  Component: OverlayComponent<OverlayInstance["ref"]["kind"]>;
  dismissal: OverlayDismissal | null;
  bandClassName?: string;
  bandPlacement?: "center" | "top" | "sheet";
  isTop: boolean;
  leaves: boolean;
  close: (options?: CloseOverlayOptions) => void;
}) {
  const bandRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(instance.returnFocusTo ?? null);
  if (instance.returnFocusTo !== undefined) {
    returnFocusRef.current = instance.returnFocusTo;
  }

  // The window inside has measured itself for its way back by now.
  useLayoutEffect(() => {
    const band = bandRef.current;
    if (!leaves || !band) return;
    band.inert = true;
    band.style.display = "none";
  }, [leaves]);

  // Centralized focus restoration when a modal closes:
  // - skipped when the close explicitly suppressed focus restore (navigation / origin return)
  // - skipped when focus was already moved intentionally to another interactive element
  // - if another modal remains on top of the stack, restores only when the trigger lives
  //   inside that now-top modal (e.g. closing a Decision dialog over a Ticket pop-up).
  useEffect(() => {
    if (leaves) return;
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
  }, [instance.id, leaves]);

  // Fence scrim dismissal strictly to the true topmost modal band (same top
  // witness used by Escape and focus trapping) so background bands cannot
  // dismiss out of order.
  const handleBackdropDismiss = dismissal?.backdrop
    ? (event: { target: EventTarget | null; currentTarget: EventTarget | null }) => {
        if (event.target === event.currentTarget && isTopModalLayer(instance.id)) {
          close();
        }
      }
    : undefined;

  return (
    <div
      ref={bandRef}
      className={cn("lens-overlay-band", bandClassName)}
      data-band={instance.band}
      data-overlay-kind={instance.ref.kind}
      data-overlay-id={instance.id}
      data-overlay-top={isTop ? "true" : "false"}
      {...(bandPlacement ? { "data-placement": bandPlacement } : {})}
      onMouseDown={handleBackdropDismiss}
      onPointerDown={handleBackdropDismiss}
    >
      <WindowLeaves.Provider value={leaves}>
        <Component
          overlayRef={instance.ref}
          close={close}
          overlayId={instance.id}
        />
      </WindowLeaves.Provider>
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
  const leaving = useLeaving(stack);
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
  const phone = usePhoneLayout();
  const phoneRef = useRef(phone);
  phoneRef.current = phone;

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

    function getLargePaneExit(event: KeyboardEvent): (() => void) | null {
      const port = layoutRef.current;
      const maximized = port?.state.maximized;
      if (!port || phoneRef.current || !maximized) return null;
      const surface = port.state.surfaces[maximized.surfaceId];
      // Eligible whole-screen surfaces (any non-chat, non-brief surface) and
      // expanded right-rail panes restore on Escape when nothing inside owns it.
      if (maximized.regionId !== "right" && !canTakeWholeScreen(surface)) return null;
      // A field that Escape has just taken away used the key, whether or not it said so.
      if (event.target instanceof Node && !event.target.isConnected) return null;
      if (event.target instanceof Element) {
        // A field beside the maximized pane (e.g. in the Workspace rail) keeps its own Escape.
        if (
          event.target.closest("input, textarea, [contenteditable]") &&
          !event.target.closest(".lens-tile-maximized-layer, [data-in-place]")
        ) {
          return null;
        }
        // Inside the pane, yield to search boxes, code/rich/multi-line editors, and open menus/listboxes.
        if (
          event.target.closest(
            'input[type="search"], [role="searchbox"], [role="search"], textarea, select, [contenteditable="true"], [contenteditable=""], [role="combobox"], [role="menu"], [role="listbox"], .cm-editor',
          )
        ) {
          return null;
        }
      }
      return workbenchShortcutOwner(event.target) === "pane" ? port.restoreMaximizedSurface : null;
    }

    return buildEscapeCoordinator({ getExclusiveRegionExit, getLargePaneExit });
  }, []);

  const bands =
    stack.length + leaving.length > 0 && typeof document !== "undefined"
      ? createPortal(
          <>
            {[...stack, ...leaving].map((instance, index) => {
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

              // All modal bands render as keyed siblings inside ONE document.body
              // portal so reordering a replaced singleton reorders the real DOM
              // nodes in lockstep with the stack (paint order === Escape order).
              return (
                <OverlayBandItem
                  key={instance.id}
                  instance={instance}
                  Component={Component}
                  dismissal={dismissal}
                  isTop={index === stack.length - 1}
                  leaves={index >= stack.length}
                  {...(bandMeta?.bandClassName ? { bandClassName: bandMeta.bandClassName } : {})}
                  {...(bandMeta?.bandPlacement ? { bandPlacement: bandMeta.bandPlacement } : {})}
                  close={close}
                />
              );
            })}
          </>,
          document.body,
        )
      : null;

  return (
    <>
      <ReferenceTicketOpener />
      {bands}
    </>
  );
}
