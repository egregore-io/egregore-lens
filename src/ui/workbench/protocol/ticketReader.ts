import type { LensRuntimeContract } from "@/runtime";

/** Reads tickets before they are opened, the first one first. Gives back a way to stop. */
export type TicketReader = (refs: readonly string[], runtime: LensRuntimeContract) => () => void;

let reader: TicketReader | null = null;

/** Whoever draws tickets says how they are read. */
export function registerTicketReader(next: TicketReader): void {
  reader = next;
}

export const ticketReader = (): TicketReader | null => reader;
