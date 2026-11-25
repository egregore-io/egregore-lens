// Opening a ticket (Earl 2026-11-25, mock-ups v3 and v4): ONE action,
// `openTicket(id, target)`, called by the list, the board and the Overview
// widget. The default target is the right rail (fixed, as ruled: no
// remembered preference); Ctrl+click or a middle click asks for the pop-up.
// In the rail, the board keeps one ticket tab and swaps it as another ticket
// is clicked; a ticket's row or card stays collapsed and is outlined as the
// open one. The pop-up is a dedicated overlay over the board (one at a time,
// drawn by the board instance that opened it: see ActionBoardTicketPopup).
import { useCallback, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from "react";
import { useOpenTaskTabReplacing } from "@/ui/extensions/host";
import type { ActionItem } from "./actionBoardModel";

export type TicketTarget = "rail" | "popup";

/** Where a click asks to open: Ctrl (or Cmd) or the middle button ask for the pop-up. */
export function ticketTargetOf(event: Pick<ReactMouseEvent, "ctrlKey" | "metaKey" | "button">): TicketTarget {
  return event.ctrlKey || event.metaKey || event.button === 1 ? "popup" : "rail";
}

// --- The cue (the travelling outline) ---------------------------------------
//
// THE ANIMATION HOOK. Every open publishes one cue: the element clicked and
// where the ticket went. `ActionBoardTicketCue` draws the travelling outline
// from it (respecting reduced motion); anything else may listen too.

export type TicketOpenCue = {
  taskId: string;
  taskRef: string | null;
  target: TicketTarget;
  /** The row or card clicked (or the rail or pop-up the ticket left), when known. */
  from: Element | null;
  /** The rail's task tab, when the ticket went to the rail. */
  surfaceId: string | null;
};

const cueListeners = new Set<(cue: TicketOpenCue) => void>();

export function subscribeTicketOpenCue(listener: (cue: TicketOpenCue) => void): () => void {
  cueListeners.add(listener);
  return () => void cueListeners.delete(listener);
}

export function publishTicketOpenCue(cue: TicketOpenCue): void {
  for (const listener of [...cueListeners]) listener(cue);
}

// --- The rail ---------------------------------------------------------------

/** The rail ticket tab the board opened last: the next click swaps it (one per window). */
let railTab: string | null = null;

// --- The pop-up -------------------------------------------------------------

export type TicketPopupState = Readonly<{ taskId: string; taskRef: string | null; host: string }>;

let popup: TicketPopupState | null = null;
const popupListeners = new Set<() => void>();
const hosts: string[] = [];

function setPopup(next: TicketPopupState | null) {
  popup = next;
  for (const listener of [...popupListeners]) listener();
}

export function readTicketPopup(): TicketPopupState | null {
  return popup;
}

export function subscribeTicketPopup(listener: () => void): () => void {
  popupListeners.add(listener);
  return () => void popupListeners.delete(listener);
}

export function useTicketPopup(): TicketPopupState | null {
  return useSyncExternalStore(subscribeTicketPopup, readTicketPopup, readTicketPopup);
}

/** A place that can draw the pop-up (a board instance, the widget, a rail tab); the latest mounted draws it. */
export function registerTicketPopupHost(id: string): () => void {
  hosts.push(id);
  if (popup && !hosts.includes(popup.host)) setPopup({ ...popup, host: id });
  return () => {
    const index = hosts.lastIndexOf(id);
    if (index >= 0) hosts.splice(index, 1);
    if (popup?.host === id) setPopup(hosts.length ? { ...popup, host: hosts[hosts.length - 1]! } : null);
  };
}

export function hasTicketPopupHost(except?: string): boolean {
  return hosts.some((host) => host !== except);
}

export function openTicketPopup(ticket: Pick<ActionItem, "id" | "ref">): boolean {
  const host = hosts[hosts.length - 1];
  if (!host) return false;
  setPopup({ taskId: ticket.id, taskRef: ticket.ref ?? null, host });
  return true;
}

export function closeTicketPopup(): void {
  if (popup) setPopup(null);
}

// --- The one action ---------------------------------------------------------

export type OpenTicketOptions = {
  /** The tickets the caller shows (the id is resolved to its ref here). */
  items: readonly Pick<ActionItem, "id" | "ref">[];
  /** The ticket is now the open one: the caller outlines its row or card. */
  onOpened?(id: string): void;
  /** Where no rail exists (no workbench layout, or a ticket with no ref yet). */
  fallback?(id: string): void;
};

export type OpenTicket = (id: string, target?: TicketTarget, from?: Element | null) => TicketTarget | "fallback";

/**
 * `openTicket(id, target)`: the rail by default (swapping the board's rail
 * tab), the pop-up when asked; a pop-up nobody can draw opens in the rail.
 * Returns where the ticket went.
 */
export function useOpenTicket({ items, onOpened, fallback }: OpenTicketOptions): OpenTicket {
  const openInRail = useOpenTaskTabReplacing();
  return useCallback<OpenTicket>((id, target = "rail", from = null) => {
    const ticket = items.find((item) => item.id === id);
    onOpened?.(id);
    if (target === "popup" && ticket && openTicketPopup(ticket)) {
      publishTicketOpenCue({ taskId: id, taskRef: ticket.ref ?? null, target: "popup", from, surfaceId: null });
      return "popup";
    }
    if (ticket?.ref && openInRail) {
      closeTicketPopup();
      const surfaceId = openInRail(ticket.ref, railTab);
      railTab = surfaceId;
      publishTicketOpenCue({ taskId: id, taskRef: ticket.ref, target: "rail", from, surfaceId });
      return "rail";
    }
    fallback?.(id);
    return "fallback";
  }, [fallback, items, onOpened, openInRail]);
}

/** Tests only. */
export function resetTicketOpenForTest(): void {
  railTab = null;
  popup = null;
  hosts.length = 0;
  cueListeners.clear();
  popupListeners.clear();
}
