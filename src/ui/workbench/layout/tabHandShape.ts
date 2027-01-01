/** Where the cards of a hand lie: numbers in, places out. Nothing here reads the page. All lengths are in rem. */
export const CARD = 9.25;
/** So much of a card is seen while it lies behind another one: a face and its dot. */
export const EDGE = 2.125;
/** Where there is little room: a front card with a few letters, and still every face with its dot. Beyond that the strip scrolls. */
const LEAST_CARD = 6.5;
const LEAST_EDGE = 1.875;
const APART = 0.1875;
const MOST_TURN = 4.5;

export type Card = Readonly<{ x: number; y: number; turn: number; z: number; side: "front" | "before" | "after" }>;
export type Hand = Readonly<{ width: number; card: number; /** Open, and still not every name has its room. */ tight: boolean; cards: readonly Card[] }>;

const between = (low: number, value: number, high: number) => Math.min(high, Math.max(low, value));

/** Closed, a hand is a fan: one card whole, of the others the edge that faces away from it. Open, they lie side by side and share the room. */
export function layHand({ count, front, open, room }: { count: number; front: number; open: boolean; room: number }): Hand {
  const card = between(LEAST_CARD, open ? room / count - APART : room - EDGE * (count - 1), CARD);
  const step = between(LEAST_EDGE, (room - card) / Math.max(1, count - 1), open ? card + APART : EDGE);
  return {
    width: step * (count - 1) + card,
    card,
    tight: open && step < card,
    cards: Array.from({ length: count }, (_, index): Card => {
      const off = index - front;
      return {
        x: index * step,
        y: open || !off ? 0 : Math.min(0.375, 0.125 + Math.abs(off) * 0.0375),
        turn: open ? 0 : between(-MOST_TURN, off * 1.5, MOST_TURN),
        // Open with little room, each one leaves the start of its name to be read.
        z: open ? index + 1 : count - Math.abs(off),
        side: !off ? "front" : off < 0 ? "before" : "after",
      };
    }),
  };
}

/** What a closed hand takes of a strip that has room for it. */
export const closedWidth = (count: number) => CARD + EDGE * (count - 1);

export type Dealt<T> = Readonly<{ hand: readonly T[] } | { hand?: undefined; tab: T }>;

/** The chats of a strip lie together, where the first of them stands. One chat alone is a tab like any other. */
export function dealTabs<T>(tabs: readonly T[], isChat: (tab: T) => boolean): Dealt<T>[] {
  const hand = tabs.filter(isChat);
  if (hand.length < 2) return tabs.map((tab) => ({ tab }));
  return tabs.flatMap((tab): Dealt<T>[] => tab === hand[0] ? [{ hand }] : isChat(tab) ? [] : [{ tab }]);
}
