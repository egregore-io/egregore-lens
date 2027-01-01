// The dedicated ticket pop-up (Operator approved mock-ups revision 4 screens
// 18 to 24): the same ticket component as the rail, over the board at
// reading width, the board dimmed behind. It wears the ONE surface frame
// (surface header revision 2): the ticket's own row, Dock in right rail (C-119)
// and close. Close, Esc or a click outside puts a ticket back in the pane it
// came from; Dock puts it in the right rail. Hosted by the single centralized OverlayHost
// (Step 6: no separate createPortal or competing host registry).
import { SurfacePending } from "@/ui/design/primitives/display/SurfacePending";
import { lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import {
  AgentLaneOpened,
  getOverlay,
  goToSource,
  isTopModalLayer,
  registerOverlay,
  useLayoutPortOptional,
  useNavigationOptional,
  type OverlayRenderProps,
} from "@/ui/extensions/host";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { useOutOf, WindowLeaves } from "@/ui/design/motion/useOutOf";
import {
  canDockTicketPopup,
  closeTicketPopup,
  closeTicketPopupToOrigin,
  dockTicketPopup,
  useTicketPopup,
  type TicketPopupState,
} from "./actionBoardTicketOpen";
import { useTicketOpenCue } from "./actionBoardTicketCue";
import { TicketFrameControls } from "./actionBoardTicketHeader";
import "./action-board-list.css";

const ActionBoardTicketDetail = lazy(() =>
  // With what draws its text: the ticket is whole in its first picture.
  Promise.all([import("./ActionBoardSurface"), import("./ActionBoardTaskOpen").then((m) => m.ticketTextReady)])
    .then(([m]) => ({ default: m.ActionBoardTicketDetail })),
);

const MODAL_FOCUSABLE = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(",");

function modalFocusables(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE)].filter(
    (el) => !el.hasAttribute("inert") && !el.closest("[hidden],[inert]"),
  );
}

function insideOwnedPortal(target: Node): boolean {
  return target instanceof Element && Boolean(
    target.closest('[data-radix-popper-content-wrapper], .lens-peek-card'),
  );
}

/**
 * Centralized OverlayHost modal component for Action Board ticket pop-ups.
 * Backdrop scrim (.lens-ticket-popup-layer), Escape dismissal, and trigger
 * focus restoration are owned by OverlayHost + escapeCoordinator.
 */
export function ActionBoardTicketModal({ overlayId }: OverlayRenderProps<"ticket-popup">) {
  useTicketOpenCue();
  const open = useTicketPopup();
  const leaves = useContext(WindowLeaves);
  const shown = useRef(open);
  if (!leaves) shown.current = open;
  const popup = shown.current;
  if (!popup) return null;
  return (
    <Suspense fallback={<SurfacePending />}>
      <TicketPopup popup={popup} overlayId={overlayId} />
    </Suspense>
  );
}

/** Register the Action Board ticket pop-up with the single centralized OverlayHost (idempotent). */
export function registerTicketPopupOverlay(): void {
  // Fast Refresh re-evaluates this module with a new function identity, and
  // boot may have already registered a lazy wrapper for this kind.
  if (getOverlay("ticket-popup") !== null) return;
  registerOverlay(
    "ticket-popup",
    ActionBoardTicketModal,
    { escape: true, backdrop: true },
    { bandClassName: "lens-ticket-popup-layer", takenApartLater: true },
  );
}

registerTicketPopupOverlay();

function TicketPopup({
  popup,
  overlayId,
}: {
  popup: TicketPopupState;
  overlayId?: string;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const lastInsideFocusRef = useRef<HTMLElement | null>(null);
  useOutOf(dialog, popup.returnFocusTo);
  const goesElsewhere = useCallback(() => { if (dialog.current) dialog.current.dataset.goesElsewhere = ""; }, []);
  const layout = useLayoutPortOptional();
  const navigation = useNavigationOptional();
  const runtime = useLensRuntimeOptional();

  const isTopModal = useCallback(
    () => (overlayId ? isTopModalLayer(overlayId) : true),
    [overlayId],
  );

  const close = useCallback(() => {
    closeTicketPopupToOrigin(popup, dialog.current);
  }, [popup]);

  // Dock in right rail (C-119): back to the rail tab it came from, or into the board's rail tab.
  const dock = useMemo(
    () => (canDockTicketPopup(popup) ? () => { goesElsewhere(); void dockTicketPopup(popup, dialog.current); } : undefined),
    [goesElsewhere, popup],
  );

  const closeForNavigation = useCallback(() => {
    goesElsewhere();
    closeTicketPopup({ restoreFocus: false });
  }, [goesElsewhere]);

  useEffect(() => {
    dialog.current?.focus({ preventScroll: true });
    lastInsideFocusRef.current = dialog.current;
  }, [popup.returnFocusTo, popup.taskId]);

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      // Yield focus management while a higher-layer modal (e.g. Decision overlay
      // opened from a D-### chip inside the ticket, or Command Palette) owns the top layer.
      if (!isTopModal()) return;
      const container = dialog.current;
      if (!container) return;
      const target = event.target;
      if (target instanceof Node && (container.contains(target) || insideOwnedPortal(target))) {
        if (target instanceof HTMLElement && container.contains(target)) {
          lastInsideFocusRef.current = target;
        }
        return;
      }
      const fallback =
        lastInsideFocusRef.current &&
        lastInsideFocusRef.current.isConnected &&
        container.contains(lastInsideFocusRef.current)
          ? lastInsideFocusRef.current
          : container;
      fallback.focus({ preventScroll: true });
    };
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, [isTopModal]);

  const goToActionBoard = useMemo(() => {
    if (!popup.outsideBoard) return undefined;
    const alias = popup.taskRef ?? popup.taskId;
    return () => {
      goesElsewhere();
      closeTicketPopup({ restoreFocus: false });
      void goToSource(
        { kind: "ticket", alias },
        {
          ...(layout ? { layout } : {}),
          ...(navigation ? { navigation } : {}),
          ...(runtime ? { runtime } : {}),
        },
      );
    };
  }, [goesElsewhere, layout, navigation, popup.outsideBoard, popup.taskId, popup.taskRef, runtime]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isTopModal()) return;
      const closeKey = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "w" && !event.altKey && !event.shiftKey;
      if (closeKey && !event.defaultPrevented) {
        event.preventDefault();
        if (!event.repeat) close();
        return;
      }
      if (event.key !== "Tab" || event.defaultPrevented) return;
      const container = dialog.current;
      if (!container) return;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      // Allow Tab navigation inside owned portaled popovers (nested ticket previews, Radix poppers).
      if (active && insideOwnedPortal(active)) return;
      const items = modalFocusables(container);
      if (items.length === 0) {
        event.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (event.shiftKey) {
        if (!active || active === container || active === first || !container.contains(active)) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (!active || active === last || !container.contains(active)) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, isTopModal]);

  // Closing only takes the window away: the ticket in it is not drawn once more for that.
  const ticket = useMemo(() => (
    <SurfaceFrame
      frameKey={`ticket-popup:${popup.taskId}`}
      placement="overlay"
      title={popup.taskRef ?? "Task"}
      generalAlwaysVisible
      policy={() => ({ placement: "overlay", title: popup.taskRef ?? "Task", handlers: { close } })}
      className="lens-ticket-popup-frame"
      data-frame-owns-identity="true"
    >
      <TicketFrameControls.Provider value={{ taskId: popup.taskId, ...(dock ? { dock } : {}), ...(goToActionBoard ? { goToActionBoard } : {}) }}>
        <AgentLaneOpened.Provider value={closeForNavigation}>
          <ActionBoardTicketDetail
            taskId={popup.taskId}
            initialTask={popup.initialTask}
            initialThreadRef={popup.threadRef ?? popup.origin?.threadRef}
            showBack={false}
            outsideBoard={Boolean(popup.outsideBoard)}
            onClose={close}
          />
        </AgentLaneOpened.Provider>
      </TicketFrameControls.Provider>
    </SurfaceFrame>
  ), [close, closeForNavigation, dock, goToActionBoard, popup]);

  return (
    <div
      ref={dialog}
      className="lens-ticket-popup"
      role="dialog"
      aria-modal="true"
      aria-label={popup.taskRef ?? "Task"}
      tabIndex={-1}
      data-ticket-popup={popup.taskId}
    >
      {ticket}
    </div>
  );
}
