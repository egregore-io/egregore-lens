// Opening a ticket (Owner 2026-11-25, mock-ups v3 and v4): ONE action,
// `openTicket(id, target)`, called by the list, the board and the Overview
// widget. The default target is the right rail (fixed, as ruled: no
// remembered preference); Ctrl+click, a middle click or a double-click (v27,
// C-118) asks for the pop-up.
// In the rail, the board keeps one ticket tab and swaps it as another ticket
// is clicked; a ticket's row or card stays collapsed and is outlined as the
// open one. The pop-up renders through the single centralized OverlayHost
// (kind: "ticket-popup", one at a time, centered dimmed-backdrop modal).
import { useCallback, useEffect, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from "react";
import {
  closeOverlayKind,
  getOverlay,
  isOverlayHostMounted,
  openOverlay,
  registerTicketOpener,
  subscribeOverlayHostMount,
  useLayoutPortOptional,
  useOpenTaskTabReplacing,
  type CloseOverlayOptions,
  type PersistedActionItem,
} from "@/ui/extensions/host";
import { alternateLinkTarget } from "@/ui/design/utils/linkActivation";
import type { ActionItem } from "./actionBoardModel";
import { readActionBoardItems } from "./actionBoardStore";

export type TicketTarget = "rail" | "popup";

/** Where a click asks to open: Ctrl (or Cmd) or the middle button ask for the pop-up. */
export function ticketTargetOf(event: Pick<ReactMouseEvent, "ctrlKey" | "metaKey" | "button">): TicketTarget {
  return alternateLinkTarget(event) ? "popup" : "rail";
}

/**
 * The second click of a double-click: the first already opened the rail tab,
 * so this one opens nothing (the double-click that follows opens the pop-up).
 */
export function isRepeatTicketClick(event: Pick<ReactMouseEvent, "detail">): boolean {
  return event.detail > 1;
}

/** The ticket a double-click is opening right now (read by `useOpenTicket`). */
let doubleClickTicket: string | null = null;

/**
 * A double-click on a ticket row or card (v27, C-118): open the ticket as the
 * pop-up dialog. The single click before it opened the ticket's rail tab; the
 * pop-up takes that tab as its origin, so Close, Esc or Dock return to it.
 */
export function openTicketOnDoubleClick(
  id: string,
  onOpen: (id: string, target: TicketTarget, from: Element | null) => void,
  from: Element | null,
): void {
  doubleClickTicket = id;
  try {
    onOpen(id, "popup", from);
  } finally {
    doubleClickTicket = null;
  }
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
/** The ticket that tab shows. */
let railTicket: string | null = null;

type RailDoor = (taskRef: string, replacing: string | null, threadId?: string) => string | null;
/** The rail doors of the mounted boards (each bound to the workbench layout); the latest opens. */
const railDoors: RailDoor[] = [];

function openInRailDoor(door: RailDoor, id: string, taskRef: string, from: Element | null, threadId?: string): "rail" | "fallback" {
  const surfaceId = threadId ? door(taskRef, railTab, threadId) : door(taskRef, railTab);
  if (!surfaceId) return "fallback";
  closeTicketPopup({ restoreFocus: false });
  railTab = surfaceId;
  railTicket = id;
  publishTicketOpenCue({ taskId: id, taskRef, target: "rail", from, surfaceId });
  return "rail";
}

// --- The pop-up (hosted by the centralized OverlayHost) ---------------------

type TicketPopupOrigin = {
  surfaceId: string;
  threadRef?: string;
  focus(): void;
};

export type TicketPopupOptions = {
  threadRef?: string;
  outsideBoard?: boolean;
  initialTask?: PersistedActionItem | ActionItem;
  returnFocusTo?: HTMLElement | null;
};

export type TicketPopupState = Readonly<{
  threadRef?: string;
  taskId: string;
  taskRef: string | null;
  origin?: TicketPopupOrigin;
  outsideBoard?: boolean;
  initialTask?: PersistedActionItem | ActionItem;
  returnFocusTo?: HTMLElement | null;
}>;

let popup: TicketPopupState | null = null;
let popupVersion = 0;
const popupListeners = new Set<() => void>();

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

/** True when the centralized OverlayHost is mounted and can draw the ticket pop-up. */
export function hasTicketPopupHost(): boolean {
  return isOverlayHostMounted() && getOverlay("ticket-popup") !== null;
}

/** Reactive hook returning whether the centralized modal host can draw the ticket pop-up. */
export function useHasTicketPopupHost(): boolean {
  return useSyncExternalStore(
    subscribeOverlayHostMount,
    hasTicketPopupHost,
    hasTicketPopupHost,
  );
}

export function openTicketPopup(
  ticket: Pick<ActionItem, "id" | "ref">,
  origin?: TicketPopupOrigin,
  options?: TicketPopupOptions,
): boolean {
  if (!hasTicketPopupHost()) return false;
  const outsideBoard = options?.outsideBoard ?? (origin ? false : Boolean(popup?.outsideBoard));
  const incomingReturnFocus = options?.returnFocusTo;
  const insidePopup = Boolean(incomingReturnFocus && incomingReturnFocus.closest(".lens-ticket-popup"));
  const activeOutsidePopup =
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body &&
    document.activeElement !== document.documentElement &&
    !document.activeElement.closest(".lens-ticket-popup")
      ? document.activeElement
      : null;
  const returnFocusTo =
    insidePopup && popup?.returnFocusTo !== undefined
      ? popup.returnFocusTo
      : incomingReturnFocus !== undefined
        ? incomingReturnFocus
        : origin
          ? undefined
          : popup?.returnFocusTo ?? activeOutsidePopup;
  const nextPopup: TicketPopupState = {
    taskId: ticket.id,
    taskRef: ticket.ref ?? null,
    ...(origin ? { origin } : {}),
    ...(options?.threadRef ? { threadRef: options.threadRef } : {}),
    ...(outsideBoard ? { outsideBoard: true } : {}),
    ...(options?.initialTask ? { initialTask: options.initialTask } : {}),
    ...(returnFocusTo !== undefined ? { returnFocusTo } : {}),
  };
  setPopup(nextPopup);
  openOverlay(
    {
      kind: "ticket-popup",
      taskId: nextPopup.taskId,
      taskRef: nextPopup.taskRef,
      version: popupVersion,
    },
    {
      replace: true,
      returnFocusTo: nextPopup.origin ? null : (nextPopup.returnFocusTo ?? null),
      onClose: () => {
        if (popup !== nextPopup) return;
        setPopup(null);
        if (nextPopup.origin) {
          nextPopup.origin.focus();
          publishTicketOpenCue({
            taskId: nextPopup.taskId,
            taskRef: nextPopup.taskRef,
            target: "origin",
            from: null,
            surfaceId: nextPopup.origin.surfaceId,
          });
        }
      },
    },
  );
  return true;
}

/** Open a linked ticket in the popup and draw its cue from the activating element. */
export function openLinkedTicketPopup(
  ticket: Pick<ActionItem, "id" | "ref">,
  from: Element | null,
  options: Pick<TicketPopupOptions, "outsideBoard" | "initialTask"> = {},
): boolean {
  const fromEl = from instanceof HTMLElement ? from : undefined;
  if (!openTicketPopup(ticket, undefined, { ...options, returnFocusTo: fromEl })) return false;
  publishTicketOpenCue({ taskId: ticket.id, taskRef: ticket.ref ?? null, target: "popup", from, surfaceId: null });
  return true;
}

/** A surface-launched popup keeps its pane mounted and returns focus to it. */
export function closeTicketPopupToOrigin(current: TicketPopupState, from: Element | null = null): void {
  if (popup !== current) return;
  setPopup(null);
  closeOverlayKind("ticket-popup", {
    skipOnClose: true,
    restoreFocus: !current.origin,
  });
  if (current.origin) {
    current.origin.focus();
    publishTicketOpenCue({
      taskId: current.taskId, taskRef: current.taskRef,
      target: "origin", from, surfaceId: current.origin.surfaceId,
    });
  }
}

/** True when the pop-up can go to the right rail: back to its tab, or into the board's rail tab. */
export function canDockTicketPopup(current: TicketPopupState): boolean {
  return Boolean(current.origin) || Boolean(current.taskRef && railDoors.length > 0);
}

/**
 * Dock in right rail (v27, C-119): a pop-up opened from a rail tab goes back
 * to it; one with no tab of its own opens in the board's rail tab (swapping
 * it, as a click does) and the pop-up closes. False when there is no rail.
 */
export function dockTicketPopup(current: TicketPopupState, from: Element | null = null): boolean {
  if (popup !== current) return false;
  if (current.origin) {
    closeTicketPopupToOrigin(current, from);
    return true;
  }
  const door = railDoors[railDoors.length - 1];
  if (!door || !current.taskRef) return false;
  return openInRailDoor(door, current.taskId, current.taskRef, from) === "rail";
}

/** "Keep tab open" (the frame's menu, or double-click the tab): the next ticket opens a new tab. */
export function keepTicketTabOpen(surfaceId: string): void {
  if (railTab === surfaceId) {
    railTab = null;
    railTicket = null;
  }
}

/** False only for the one rail tab the next ticket click would replace. */
export function isTicketTabKept(surfaceId: string): boolean {
  return railTab !== surfaceId;
}

export function closeTicketPopup(options?: Pick<CloseOverlayOptions, "restoreFocus">): void {
  if (!popup) return;
  setPopup(null);
  closeOverlayKind("ticket-popup", {
    skipOnClose: true,
    ...(options?.restoreFocus !== undefined ? { restoreFocus: options.restoreFocus } : {}),
  });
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
  const layout = useLayoutPortOptional();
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
    // A double-click: the click before it put this ticket in the rail tab, which the pop-up returns to.
    const tab = railTab;
    if (target === "popup" && ticket && doubleClickTicket === id && tab && railTicket === id && layout) {
      if (openTicketPopup(ticket, { surfaceId: tab, focus: () => layout.focusSurface(tab) })) {
        publishTicketOpenCue({ taskId: ticket.id, taskRef: ticket.ref ?? null, target: "popup", from, surfaceId: null });
        return "popup";
      }
    }
    if (target === "popup" && ticket && openLinkedTicketPopup(ticket, from, { outsideBoard: false })) return "popup";
    if (ticket?.ref && openInRail) return openInRailDoor(openInRail, id, ticket.ref, from, threadId);
    fallback?.(id);
    return "fallback";
  }, [fallback, items, layout, onOpened, openInRail]);
}

/**
 * THE ENTRY POINT for anything that opens a ticket without a board of its own
 * (a ticket link, a decision card, the inbox): `openTicket(id, target)`.
 * Ordinary links open the rail. Explicit popup gestures use the same entry point.
 * `id` is the ticket's id or its alias (`T-25`), read from the board's store.
 * "popup" opens the dedicated pop-up where the centralized modal host is mounted,
 * else the rail; "rail" (the default) opens the ticket's own rail tab through a
 * mounted board's door, swapping the board's rail tab. Returns where it went;
 * "fallback" when it could open nowhere (unknown ticket, no board mounted):
 * the caller keeps its own way to open it.
 */
export function openTicket(
  id: string, target: TicketTarget = "rail", from: Element | null = null, source?: "board",
): TicketTarget | "fallback" {
  const items = readActionBoardItems();
  const ticket = items.find((item) => item.id === id) ?? items.find((item) => item.ref === id);
  if (!ticket) return "fallback";
  if (target === "popup") {
    // Only nested links inherit the current popup. A fresh Board or project
    // activation must not pick up the previous ticket's navigation policy.
    const nested = popup && from?.closest(".lens-ticket-popup");
    const outsideBoard = nested ? Boolean(popup?.outsideBoard) : source !== "board";
    if (openLinkedTicketPopup(ticket, from, { outsideBoard, initialTask: ticket })) return "popup";
  }
  const door = railDoors[railDoors.length - 1];
  if (ticket.ref && door) return openInRailDoor(door, ticket.id, ticket.ref, from);
  return "fallback";
}

// Every entry point that cannot import the board (the dashboard's Actionables) opens through it.
registerTicketOpener(openTicket, () => closeTicketPopup({ restoreFocus: false }));

/** Tests only. */
export function resetTicketOpenForTest(): void {
  railTab = null;
  railTicket = null;
  doubleClickTicket = null;
  railDoors.length = 0;
  popup = null;
  popupVersion = 0;
  closeOverlayKind("ticket-popup", { skipOnClose: true, restoreFocus: false });
  cueListeners.clear();
  popupListeners.clear();
}
