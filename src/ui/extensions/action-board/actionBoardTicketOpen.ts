// Opening a ticket (Owner 2026-11-25, mock-ups v3 and v4): ONE action,
// `openTicket(id, target)`, called by the list, the board and the Overview
// widget. The default target is the right rail (fixed, as ruled: no
// remembered preference); Ctrl+click or a middle click asks for the pop-up.
// In the rail, the board keeps one ticket tab and swaps it as another ticket
// is clicked; a ticket's row or card stays collapsed and is outlined as the
// open one. The pop-up is a dedicated overlay over the board (one at a time,
// drawn by the board instance that opened it: see ActionBoardTicketPopup).
import { useCallback, useEffect, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from "react";
import { registerTicketOpener, useOpenTaskTabReplacing, type PersistedActionItem } from "@/ui/extensions/host";
import { alternateLinkTarget } from "@/ui/design/utils/linkActivation";
import type { ActionItem } from "./actionBoardModel";
import { readActionBoardItems } from "./actionBoardStore";

export type TicketTarget = "rail" | "popup";

/** Where a click asks to open: Ctrl (or Cmd) or the middle button ask for the pop-up. */
export function ticketTargetOf(event: Pick<ReactMouseEvent, "ctrlKey" | "metaKey" | "button">): TicketTarget {
  return alternateLinkTarget(event) ? "popup" : "rail";
}

// --- The cue (the travelling outline) ---------------------------------------
//
// THE ANIMATION HOOK. Every open publishes one cue: the element clicked and
// where the ticket went. `ActionBoardTicketCue` draws the travelling outline
// from it (respecting reduced motion); anything else may listen too.

export type TicketOpenCue = {
  taskId: string;
  taskRef: string | null;
  target: TicketTarget | "origin";
  /** The row or card clicked (or the rail or pop-up the ticket left), when known. */
  from: Element | null;
  /** The destination pane for opens and returns. */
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

type RailDoor = (taskRef: string, replacing: string | null, threadId?: string) => string | null;
/** The rail doors of the mounted boards (each bound to the workbench layout); the latest opens. */
const railDoors: RailDoor[] = [];

function openInRailDoor(door: RailDoor, id: string, taskRef: string, from: Element | null, threadId?: string): "rail" | "fallback" {
  const surfaceId = threadId ? door(taskRef, railTab, threadId) : door(taskRef, railTab);
  if (!surfaceId) return "fallback";
  closeTicketPopup();
  railTab = surfaceId;
  publishTicketOpenCue({ taskId: id, taskRef, target: "rail", from, surfaceId });
  return "rail";
}

// --- The pop-up -------------------------------------------------------------

type TicketPopupOrigin = {
  surfaceId: string;
  threadRef?: string;
  focus(): void;
};

export type TicketPopupOptions = {
  outsideBoard?: boolean;
  initialTask?: PersistedActionItem | ActionItem;
  returnFocusTo?: HTMLElement | null;
};

export type TicketPopupState = Readonly<{
  taskId: string;
  taskRef: string | null;
  host: string;
  origin?: TicketPopupOrigin;
  outsideBoard?: boolean;
  initialTask?: PersistedActionItem | ActionItem;
  returnFocusTo?: HTMLElement | null;
}>;

let popup: TicketPopupState | null = null;
let popupVersion = 0;
const popupListeners = new Set<() => void>();
const hosts: string[] = [];

function setPopup(next: TicketPopupState | null) {
  popup = next;
  popupVersion += 1;
  for (const listener of [...popupListeners]) listener();
}

export function readTicketPopup(): TicketPopupState | null {
  return popup;
}

/** Monotonic version incremented on every popup open/close transition. */
export function readTicketPopupVersion(): number {
  return popupVersion;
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

export function openTicketPopup(
  ticket: Pick<ActionItem, "id" | "ref">,
  origin?: TicketPopupOrigin,
  options?: TicketPopupOptions,
): boolean {
  const host = hosts[hosts.length - 1];
  if (!host) return false;
  const outsideBoard = options?.outsideBoard ?? (origin ? false : Boolean(popup?.outsideBoard));
  const incomingReturnFocus = options?.returnFocusTo;
  const insidePopup = Boolean(incomingReturnFocus && incomingReturnFocus.closest(".lens-ticket-popup"));
  const returnFocusTo =
    insidePopup && popup?.returnFocusTo !== undefined
      ? popup.returnFocusTo
      : incomingReturnFocus !== undefined
        ? incomingReturnFocus
        : origin
          ? undefined
          : popup?.returnFocusTo;
  setPopup({
    taskId: ticket.id,
    taskRef: ticket.ref ?? null,
    host,
    ...(origin ? { origin } : {}),
    ...(outsideBoard ? { outsideBoard: true } : {}),
    ...(options?.initialTask ? { initialTask: options.initialTask } : {}),
    ...(returnFocusTo !== undefined ? { returnFocusTo } : {}),
  });
  return true;
}

/** Open a linked ticket in the popup and draw its cue from the activating element. */
export function openLinkedTicketPopup(ticket: Pick<ActionItem, "id" | "ref">, from: Element | null): boolean {
  if (!openTicketPopup(ticket)) return false;
  publishTicketOpenCue({ taskId: ticket.id, taskRef: ticket.ref ?? null, target: "popup", from, surfaceId: null });
  return true;
}

/** A surface-launched popup keeps its pane mounted and returns focus to it. */
export function closeTicketPopupToOrigin(current: TicketPopupState, from: Element | null = null): void {
  if (popup !== current) return;
  closeTicketPopup();
  if (current.origin) {
    current.origin.focus();
    publishTicketOpenCue({
      taskId: current.taskId, taskRef: current.taskRef,
      target: "origin", from, surfaceId: current.origin.surfaceId,
    });
  }
}

/** "Keep tab open" (the frame's menu, or double-click the tab): the next ticket opens a new tab. */
export function keepTicketTabOpen(surfaceId: string): void {
  if (railTab === surfaceId) railTab = null;
}

/** False only for the one rail tab the next ticket click would replace. */
export function isTicketTabKept(surfaceId: string): boolean {
  return railTab !== surfaceId;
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

export type OpenTicket = (id: string, target?: TicketTarget, from?: Element | null, threadId?: string) => TicketTarget | "fallback";

/**
 * `openTicket(id, target)`: the rail by default (swapping the board's rail
 * tab), the pop-up when asked; a pop-up nobody can draw opens in the rail.
 * Returns where the ticket went.
 */
export function useOpenTicket({ items, onOpened, fallback }: OpenTicketOptions): OpenTicket {
  const openInRail = useOpenTaskTabReplacing();
  // This board's rail door serves `openTicket` callers that have no layout of their own (links).
  useEffect(() => {
    if (!openInRail) return;
    railDoors.push(openInRail);
    return () => {
      const index = railDoors.lastIndexOf(openInRail);
      if (index >= 0) railDoors.splice(index, 1);
    };
  }, [openInRail]);
  return useCallback<OpenTicket>((id, target = "rail", from = null, threadId) => {
    const ticket = items.find((item) => item.id === id) ?? readActionBoardItems().find((item) => item.id === id);
    onOpened?.(id);
    if (target === "popup" && ticket && openLinkedTicketPopup(ticket, from)) return "popup";
    if (ticket?.ref && openInRail) return openInRailDoor(openInRail, id, ticket.ref, from, threadId);
    fallback?.(id);
    return "fallback";
  }, [fallback, items, onOpened, openInRail]);
}

/**
 * THE ENTRY POINT for anything that opens a ticket without a board of its own
 * (a ticket link, a decision card, the inbox): `openTicket(id, target)`.
 * Ordinary links open the rail. Explicit popup gestures use the same entry point.
 * `id` is the ticket's id or its alias (`T-25`), read from the board's store.
 * "popup" opens the dedicated pop-up where a mounted host can draw it, else
 * the rail; "rail" (the default) opens the ticket's own rail tab through a
 * mounted board's door, swapping the board's rail tab. Returns where it went;
 * "fallback" when it could open nowhere (unknown ticket, no board mounted):
 * the caller keeps its own way to open it.
 */
export function openTicket(id: string, target: TicketTarget = "rail", from: Element | null = null): TicketTarget | "fallback" {
  const items = readActionBoardItems();
  const ticket = items.find((item) => item.id === id) ?? items.find((item) => item.ref === id);
  if (!ticket) return "fallback";
  if (target === "popup" && openLinkedTicketPopup(ticket, from)) return "popup";
  const door = railDoors[railDoors.length - 1];
  if (ticket.ref && door) return openInRailDoor(door, ticket.id, ticket.ref, from);
  return "fallback";
}

// Every entry point that cannot import the board (the dashboard's Actionables) opens through it.
registerTicketOpener(openTicket, closeTicketPopup);

/** Tests only. */
export function resetTicketOpenForTest(): void {
  railTab = null;
  railDoors.length = 0;
  popup = null;
  popupVersion = 0;
  hosts.length = 0;
  cueListeners.clear();
  popupListeners.clear();
}
