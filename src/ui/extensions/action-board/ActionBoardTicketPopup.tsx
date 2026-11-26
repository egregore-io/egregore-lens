// The dedicated ticket pop-up (Earl approved 2026-11-25, mock-ups v4 screens
// 18 to 24): the same ticket component as the rail, over the board at
// reading width, the board dimmed behind; Esc or a click outside closes it.
// Its header carries Dock (send it to the right rail), Link (copy the
// ticket's alias, which opens it wherever Lens shows text) and Close. Below
// 760 px it is a sheet from the top edge down. One pop-up at a time, drawn
// by the latest mounted host (a board instance, the Overview widget).
import { AgentLaneOpened } from "@/ui/extensions/host";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link2, PanelRight, X } from "lucide-react";
import { IconButton } from "@/ui/design/primitives";
import {
  closeTicketPopup,
  registerTicketPopupHost,
  useOpenTicket,
  useTicketPopup,
  type TicketPopupState,
} from "./actionBoardTicketOpen";
import { ActionBoardTicketDetail } from "./ActionBoardSurface";
import { useTicketOpenCue } from "./actionBoardTicketCue";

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
  const [copied, setCopied] = useState(false);
  const openTicket = useOpenTicket({ items: [{ id: popup.taskId, ref: popup.taskRef }] });
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.focus({ preventScroll: true });
    return () => before?.focus({ preventScroll: true });
  }, [popup.taskId]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      closeTicketPopup();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // Dock: the rail takes it (the cue travels from the pop-up); the pop-up closes.
  const dock = () => void openTicket(popup.taskId, "rail", dialog.current);
  const copy = () => {
    if (!popup.taskRef) return;
    void navigator.clipboard?.writeText(popup.taskRef).then(() => setCopied(true), () => undefined);
  };
  const actions = (
    <>
      <IconButton type="button" variant="ghost" size="icon" aria-label="Dock in the right rail" title="Dock: send it to the right rail" onClick={dock}>
        <PanelRight className="lens-board-rail-heading-glyph" />
      </IconButton>
      {popup.taskRef ? (
        <IconButton type="button" variant="ghost" size="icon" aria-label={`Copy ${popup.taskRef}`}
          title={copied ? `Copied ${popup.taskRef}` : `Link: copy ${popup.taskRef}, which opens it anywhere in Lens`} onClick={copy}>
          <Link2 className="lens-board-rail-heading-glyph" />
        </IconButton>
      ) : null}
      <IconButton type="button" variant="ghost" size="icon" aria-label="Close" title="Close (Esc)" onClick={closeTicketPopup}>
        <X className="lens-board-rail-heading-glyph" />
      </IconButton>
    </>
  );
  return (
    <div className="lens-ticket-popup-layer" onPointerDown={(event) => { if (event.target === event.currentTarget) closeTicketPopup(); }}>
      <div ref={dialog} className="lens-ticket-popup" role="dialog" aria-modal="true" aria-label={popup.taskRef ?? "Ticket"} tabIndex={-1}
        data-ticket-popup={popup.taskId}>
        <AgentLaneOpened.Provider value={closeTicketPopup}>
          <ActionBoardTicketDetail taskId={popup.taskId} headerActions={actions} showBack={false} onClose={closeTicketPopup} />
        </AgentLaneOpened.Provider>
      </div>
    </div>
  );
}
