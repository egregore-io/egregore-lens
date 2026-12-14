/**
 * The one door to open a ticket from anywhere that cannot import the Action
 * Board (the projects dashboard's Actionables, other extensions): the board
 * registers its `openTicket(id, target)` here when it loads, and callers go
 * through `openTicketAnywhere`, so every entry point opens a ticket the same
 * way (the rail by default, swapping the board's rail tab; Owner 2026-11-25).
 * "fallback" when no board is loaded or none could take it: the caller keeps
 * its own way.
 */
export type TicketOpenTarget = "rail" | "popup";
export type TicketOpener = (id: string, target?: TicketOpenTarget, from?: Element | null, source?: "board") => TicketOpenTarget | "fallback";

type Registration = { open: TicketOpener; onRailOpened?(): void };
let current: Registration | null = null;

export function registerTicketOpener(open: TicketOpener, onRailOpened?: () => void): () => void {
  const registration = { open, onRailOpened };
  current = registration;
  return () => {
    if (current === registration) current = null;
  };
}

export function openTicketAnywhere(id: string, target: TicketOpenTarget = "rail", from: Element | null = null, source?: "board"): TicketOpenTarget | "fallback" {
  return current?.open(id, target, from, source) ?? "fallback";
}

/** The layout has revealed a ticket. Its owner can now dismiss the source popup. */
export function notifyTicketRailOpened(): void {
  current?.onRailOpened?.();
}
