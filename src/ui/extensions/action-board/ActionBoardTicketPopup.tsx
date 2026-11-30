// The dedicated ticket pop-up (Owner approved 2026-11-25, mock-ups v4 screens
// 18 to 24): the same ticket component as the rail, over the board at
// reading width, the board dimmed behind. It wears the ONE surface frame
// (surface header v2): the ticket's own row, and close only; "pop out just
// pops out", so there is no Dock. Close, Esc or a click outside puts a ticket
// back in the pane it came from. One centred pop-up at a time, drawn by the
// latest mounted host (a board instance, the Overview widget).
import { useCallback, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { AgentLaneOpened } from "@/ui/extensions/host";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import {
  closeTicketPopup,
  closeTicketPopupToOrigin,
  registerTicketPopupHost,
  useTicketPopup,
  type TicketPopupState,
} from "./actionBoardTicketOpen";
import { ActionBoardTicketDetail } from "./ActionBoardSurface";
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

function TicketPopup({ popup }: { popup: TicketPopupState }) {
  const dialog = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const close = useCallback(() => {
    if (!popup.origin) trigger.current?.focus({ preventScroll: true });
    closeTicketPopupToOrigin(popup, dialog.current);
  }, [popup]);
  useEffect(() => {
    if (!trigger.current && document.activeElement instanceof HTMLElement) trigger.current = document.activeElement;
    dialog.current?.focus({ preventScroll: true });
  }, [popup.taskId]);
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => bindModalEscapeDismissal(() => closeRef.current()), []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const closeKey = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "w" && !event.altKey && !event.shiftKey;
      if (!closeKey || event.defaultPrevented) return;
      event.preventDefault();
      if (!event.repeat) close();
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
          <TicketFrameControls.Provider value={{ taskId: popup.taskId }}>
            <AgentLaneOpened.Provider value={closeTicketPopup}>
              <ActionBoardTicketDetail taskId={popup.taskId} initialThreadRef={popup.origin?.threadRef} showBack={false} onClose={close} />
            </AgentLaneOpened.Provider>
          </TicketFrameControls.Provider>
        </SurfaceFrame>
      </div>
    </div>
  );
}
