/**
 * The one door to open a ticket from anywhere that cannot import the Action
 * Board (the projects dashboard's Actionables, other extensions): the board
 * registers its `openTicket(id, target)` here when it loads, and callers go
 * through `openTicketAnywhere`, so every entry point opens a ticket the same
 * way (the rail by default, swapping the board's rail tab; Earl 2026-11-25).
 * "fallback" when no board is loaded or none could take it: the caller keeps
 * its own way.
 */
export type TicketOpenTarget = "rail" | "popup";
export type TicketOpener = (id: string, target?: TicketOpenTarget, from?: Element | null) => TicketOpenTarget | "fallback";

let opener: TicketOpener | null = null;

export function registerTicketOpener(next: TicketOpener): () => void {
  opener = next;
  return () => {
    if (opener === next) opener = null;
  };
}

export function openTicketAnywhere(id: string, target: TicketOpenTarget = "rail", from: Element | null = null): TicketOpenTarget | "fallback" {
  return opener ? opener(id, target, from) : "fallback";
}
