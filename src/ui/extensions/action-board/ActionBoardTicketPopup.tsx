// The dedicated ticket pop-up (Owner approved 2026-11-25, mock-ups v4 screens
// 18 to 24): the same ticket component as the rail, over the board at
// reading width, the board dimmed behind. It wears the ONE surface frame
// (surface header v2): the ticket's own row, and close only; "pop out just
// pops out", so there is no Dock. Close, Esc or a click outside puts a ticket
// back in the pane it came from. One centred pop-up at a time, drawn by the
// latest mounted host (a board instance, the Overview widget).
import { useCallback, useEffect, useId, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useLensRuntimeOptional } from "@/runtime";
import { AgentLaneOpened, goToSource, useLayoutPortOptional, useNavigationOptional } from "@/ui/extensions/host";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { bindModalLayer } from "@/ui/workbench/overlays/escapeCoordinator";
import {
  closeTicketPopup,
  closeTicketPopupToOrigin,
  registerTicketPopupHost,
  useTicketPopup,
  type TicketPopupState,
} from "./actionBoardTicketOpen";
import { ActionBoardTicketDetail } from "./ActionBoardSurface";
import "./action-board-list.css";
import { useTicketOpenCue } from "./actionBoardTicketCue";
import { TicketFrameControls } from "./actionBoardTicketHeader";

/** Mount once per place that can show the pop-up; the latest mounted draws it (and the cue). */
export function ActionBoardTicketPopupHost() {
  const id = useId();
  useEffect(() => registerTicketPopupHost(id), [id]);
  useTicketOpenCue();
  const popup = useTicketPopup();
  return popup && popup.host === id && typeof document !== "undefined"
    ? createPortal(<TicketPopup popup={popup} />, document.body)
    : null;
}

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

function TicketPopup({ popup }: { popup: TicketPopupState }) {
  const dialog = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const lastInsideFocusRef = useRef<HTMLElement | null>(null);
  const restoreFocusOnUnmountRef = useRef(false);
  const returnFocusTargetRef = useRef<HTMLElement | null>(null);
  const isTopModalRef = useRef<() => boolean>(() => true);
  const layout = useLayoutPortOptional();
  const navigation = useNavigationOptional();
  const runtime = useLensRuntimeOptional();
  returnFocusTargetRef.current = popup.returnFocusTo ?? trigger.current;
  const close = useCallback(() => {
    restoreFocusOnUnmountRef.current = !popup.origin;
    closeTicketPopupToOrigin(popup, dialog.current);
  }, [popup]);
  useEffect(() => {
    if (
      !popup.returnFocusTo &&
      !trigger.current &&
      document.activeElement instanceof HTMLElement &&
      !document.activeElement.closest(".lens-ticket-popup")
    ) {
      trigger.current = document.activeElement;
    }
    returnFocusTargetRef.current = popup.returnFocusTo ?? trigger.current;
    dialog.current?.focus({ preventScroll: true });
    lastInsideFocusRef.current = dialog.current;
  }, [popup.returnFocusTo, popup.taskId]);
  useEffect(() => {
    return () => {
      if (!restoreFocusOnUnmountRef.current) return;
      const target = returnFocusTargetRef.current;
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      // Yield focus management while a higher-layer modal (e.g. Decision overlay
      // opened from a D-### chip inside the ticket, or an OverlayHost modal) owns the top layer.
      if (!isTopModalRef.current()) return;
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
  }, []);
  const goToActionBoard = useMemo(() => {
    if (!popup.outsideBoard) return undefined;
    const alias = popup.taskRef ?? popup.taskId;
    return () => {
      restoreFocusOnUnmountRef.current = false;
      closeTicketPopup();
      void goToSource(
        { kind: "ticket", alias },
        {
          ...(layout ? { layout } : {}),
          ...(navigation ? { navigation } : {}),
          ...(runtime ? { runtime } : {}),
        },
      );
    };
  }, [layout, navigation, popup.outsideBoard, popup.taskId, popup.taskRef, runtime]);
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const layer = bindModalLayer(() => closeRef.current());
    isTopModalRef.current = layer.isTop;
    return () => {
      isTopModalRef.current = () => false;
      layer.dispose();
    };
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isTopModalRef.current()) return;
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
  }, [close]);
  return (
    <div className="lens-ticket-popup-layer" onPointerDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div ref={dialog} className="lens-ticket-popup" role="dialog" aria-modal="true" aria-label={popup.taskRef ?? "Ticket"} tabIndex={-1}
        data-ticket-popup={popup.taskId}>
        <SurfaceFrame
          frameKey={`ticket-popup:${popup.taskId}`}
          placement="overlay"
          title={popup.taskRef ?? "Ticket"}
          generalAlwaysVisible
          policy={() => ({ placement: "overlay", title: popup.taskRef ?? "Ticket", handlers: { close } })}
          className="lens-ticket-popup-frame"
          data-frame-owns-identity="true"
        >
          <TicketFrameControls.Provider value={{ taskId: popup.taskId, ...(goToActionBoard ? { goToActionBoard } : {}) }}>
            <AgentLaneOpened.Provider value={closeTicketPopup}>
              <ActionBoardTicketDetail
                taskId={popup.taskId}
                initialTask={popup.initialTask}
                initialThreadRef={popup.origin?.threadRef}
                showBack={false}
                outsideBoard={Boolean(popup.outsideBoard)}
                onClose={close}
              />
            </AgentLaneOpened.Provider>
          </TicketFrameControls.Provider>
        </SurfaceFrame>
      </div>
    </div>
  );
}
