import { useEffect, useId, useState } from "react";
import { usePhoneOverlay } from "@/lib/phoneHistory";
import { lensRuntimeVisit } from "@/runtime";
import { CheckCircle2, ChevronRight, ListTodo, PanelsTopLeft, RotateCcw, Sparkles } from "lucide-react";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhoneLayout, usePhonePeekGesture } from "@/ui/design/utils/phonePeek";
import { isTicketClosed } from "@/ui/extensions/host";
import { actionDisplayTitle, statusLabel, type ActionItem } from "./actionBoardModel";
import { descriptionPreviewText } from "./taskDescriptionText";
import "./action-board-mobile.css";

type RowActions = {
  item: ActionItem;
  enabled?: boolean;
  onOpen(from: HTMLElement): void;
  onCloseTicket?(item: ActionItem, invoker?: HTMLElement | null): void;
  onReopenTicket?(item: ActionItem): void;
  onMoveToIdeas?(item: ActionItem): void;
};

/** Both list projections already have a live ticket (even before it has an
 * alias). Use that record and the same open and write callbacks as desktop. */
export function usePhoneTicketRow({ item, enabled = true, onOpen, onCloseTicket, onReopenTicket, onMoveToIdeas }: RowActions) {
  const phone = usePhoneLayout();
  const [visit, setVisit] = useState<{ menu: boolean; from: HTMLElement } | null>(null);
  const rowId = useId();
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
  // Both row primitives forward data attributes; the React id belongs to just
  // this mount, while the history target can be reacquired on a fresh mount.
  const gesture = { ...handlers, "data-phone-ticket-row": target ? rowId : undefined };
  const restore = (menu: boolean) => {
    const from = document.querySelector<HTMLElement>(`[data-phone-ticket-row="${rowId}"]`);
    if (!from || !target || runtime !== lensRuntimeVisit()) return false;
    setVisit({ menu, from });
    return true;
  };
  usePhoneOverlay(!!target && visit?.menu === false, () => restore(false), target);
  usePhoneOverlay(!!target && visit?.menu === true, () => restore(true), target && `menu:${target}`);
  if (!phone || !enabled || !visit) return { phone, gesture, sheet: null };

  const { from, menu } = visit;
  const open = () => { close(); onOpen(from); };
  const sheet = (
    <PhoneSheet
      sheetGesture={sheetGesture}
      label={item.ref || "Ticket"}
      subtitle={statusLabel(item.status, item)}
      mark={<ListTodo aria-hidden="true" size={20} />}
      onClose={close}
    >
      {menu ? <>
        <button type="button" className="lens-phone-sheet-action" onClick={() => setVisit({ menu: false, from })}>
          <PanelsTopLeft aria-hidden="true" size={20} /> Peek
        </button>
        <button type="button" className="lens-phone-sheet-action" onClick={open}>
          <ListTodo aria-hidden="true" size={20} /> Open ticket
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
        <p className="lens-board-phone-title">{actionDisplayTitle(item)}</p>
        {item.description?.trim() && <p className="lens-board-phone-description">
          {descriptionPreviewText(item.description.slice(0, 800)).slice(0, 400)}
        </p>}
        <button type="button" className="lens-phone-sheet-primary" onClick={open}>
          Open ticket <ChevronRight aria-hidden="true" size={20} />
        </button>
      </>}
    </PhoneSheet>
  );
  return { phone, gesture, sheet };
}
