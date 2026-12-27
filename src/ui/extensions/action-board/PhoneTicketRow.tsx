import { useEffect, useState } from "react";
import { usePhonePreview } from "@/lib/phoneHistory";
import { lensRuntimeVisit } from "@/runtime";
import { CheckCircle2, ChevronRight, ListTodo, RotateCcw, Sparkles } from "lucide-react";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhoneLayout, usePhonePeekGesture } from "@/ui/design/utils/phonePeek";
import { isTicketClosed, useWholeTicket } from "@/ui/extensions/host";
import { actionDisplayTitle, normalizeActionItem, statusLabel, type ActionItem } from "./actionBoardModel";
import { descriptionPreviewText } from "./taskDescriptionText";
import { TicketLifecycle } from "./TicketLifecycle";
import "./action-board-mobile.css";
import { said } from "@/lib/boardWord";

type RowActions = {
  item: ActionItem;
  enabled?: boolean;
  onOpen(from: HTMLElement): void;
  onCloseTicket?(item: ActionItem, invoker?: HTMLElement | null): void;
  onReopenTicket?(item: ActionItem): void;
  onMoveToIdeas?(item: ActionItem): void;
};

function PhoneTicketText({ item }: { item: ActionItem }) {
  const { state, ticket } = useWholeTicket(item, normalizeActionItem);
  const text = state === "loading" ? "Loading the text…" : state === "failed" ? "The text could not be loaded."
    : ticket?.description?.trim() ? descriptionPreviewText(ticket.description.slice(0, 800)).slice(0, 400) : "";
  return text ? <p className="lens-board-phone-description">{text}</p> : null;
}

/** Both list projections already have a live ticket (even before it has an
 * alias). Use that record and the same open and write callbacks as desktop. */
export function usePhoneTicketRow({ item, enabled = true, onOpen, onCloseTicket, onReopenTicket, onMoveToIdeas }: RowActions) {
  const phone = usePhoneLayout();
  const [visit, setVisit] = useState<{ menu: boolean; from: HTMLElement } | null>(null);
  const runtime = lensRuntimeVisit();
  const target = phone && enabled ? JSON.stringify(["ticket-row", runtime, item.egregoreProjectId, item.id]) : undefined;
  useEffect(() => { setVisit(null); }, [target]);
  const close = () => setVisit(null);
  const { gesture: handlers, sheetGesture } = usePhonePeekGesture({
    enabled,
    open: visit?.menu === false,
    dismiss: close,
    peek: (from) => setVisit({ menu: false, from }),
    go: onOpen,
    menu: (from) => setVisit({ menu: true, from }),
  });
  const gesture = handlers;
  usePhonePreview(!!target && !!visit, close);
  if (!phone || !enabled || !visit) return { phone, gesture, sheet: null };

  const { from, menu } = visit;
  const open = () => { close(); onOpen(from); };
  const sheet = (
    <PhoneSheet
      sheetGesture={sheetGesture}
      label={item.ref || said(item.egregoreProjectId, "Ticket")}
      subtitle={statusLabel(item.status, item)}
      mark={<ListTodo aria-hidden="true" size={20} />}
      onClose={close}
    >
      <p className="lens-board-phone-title">{actionDisplayTitle(item)}</p>
      <PhoneTicketText item={item} />
      {menu ? <>
        {item.status === "in_progress" && <TicketLifecycle item={item} />}
        <button type="button" className="lens-phone-sheet-action" onClick={open}>
          <ListTodo aria-hidden="true" size={20} /> {said(item.egregoreProjectId, "Open ticket")}
        </button>
        {onCloseTicket && onReopenTicket && (isTicketClosed(item) ? (
          <button type="button" className="lens-phone-sheet-action" onClick={() => { close(); onReopenTicket(item); }}>
            <RotateCcw aria-hidden="true" size={20} /> Reopen
          </button>
        ) : (
          <button type="button" className="lens-phone-sheet-action" onClick={() => { close(); onCloseTicket(item, from); }}>
            <CheckCircle2 aria-hidden="true" size={20} /> Close…
          </button>
        ))}
        {onMoveToIdeas && (
          <button type="button" className="lens-phone-sheet-action" onClick={() => { close(); onMoveToIdeas(item); }}>
            <Sparkles aria-hidden="true" size={20} /> Move to Ideas
          </button>
        )}
        <button type="button" className="lens-phone-sheet-cancel" onClick={close}>Cancel</button>
      </> : <>
        <button type="button" className="lens-phone-sheet-primary" onClick={open}>
          Open ticket <ChevronRight aria-hidden="true" size={20} />
        </button>
      </>}
    </PhoneSheet>
  );
  return { phone, gesture, sheet };
}
