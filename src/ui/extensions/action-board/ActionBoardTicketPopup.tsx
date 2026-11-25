// The dedicated ticket pop-up (Earl approved 2026-11-25, mock-ups v4 screens
// 18 to 24): the same ticket component as the rail, over the board at
// reading width, the board dimmed behind. It wears the ONE surface frame
// (surface header v2): the ticket's own row, and close only; "pop out just
// pops out", so there is no Dock. Close, Esc or a click outside puts a ticket
// popped out of the rail back in the rail tab it came from. Below 760 px it
// is a sheet from the top edge down. One pop-up at a time, drawn by the
// latest mounted host (a board instance, the Overview widget).
import { useCallback, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import {
  closeTicketPopupToOrigin,
  registerTicketPopupHost,
  useOpenTicket,
  useTicketPopup,
  type TicketPopupState,
} from "./actionBoardTicketOpen";
import { ActionBoardTicketDetail } from "./ActionBoardSurface";
import { useTicketOpenCue } from "./actionBoardTicketCue";
import { usePersistentActionItems } from "./actionBoardStore";
import { useTicketFrameHeader } from "./actionBoardTicketHeader";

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

/** Declares the ticket's header to the pop-up's frame (inside the frame's context). */
function TicketPopupHeader({ taskId, panel }: { taskId: string; panel: React.RefObject<HTMLElement | null> }) {
  const [items] = usePersistentActionItems();
  const task = items.find((item) => item.id === taskId) ?? null;
  useTicketFrameHeader({ task, panel });
  return null;
}

function TicketPopup({ popup }: { popup: TicketPopupState }) {
  const dialog = useRef<HTMLDivElement>(null);
  const openTicket = useOpenTicket({ items: [{ id: popup.taskId, ref: popup.taskRef }] });
  const close = useCallback(
    () => closeTicketPopupToOrigin(popup, openTicket, dialog.current),
    [openTicket, popup],
  );
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.focus({ preventScroll: true });
    return () => before?.focus({ preventScroll: true });
  }, [popup.taskId]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      close();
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
          <TicketPopupHeader taskId={popup.taskId} panel={dialog} />
          <ActionBoardTicketDetail taskId={popup.taskId} showBack={false} onClose={close} />
        </SurfaceFrame>
      </div>
    </div>
  );
}
