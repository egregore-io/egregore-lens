import { useSyncExternalStore } from "react";

/** How much of the window's lower right an open card of the corner button covers, in pixels; 0 while none is open. */
let room = 0;
const listeners = new Set<() => void>();

export function tellCornerRoom(next: number): void {
  if (next === room) return;
  room = next;
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const readCornerRoom = () => room;

/** For a list that stands under that corner. Only who asks is drawn again: said to the whole page, all of it would be styled anew. */
export const useRoomOfCorner = () => useSyncExternalStore(subscribe, readCornerRoom, () => 0);
