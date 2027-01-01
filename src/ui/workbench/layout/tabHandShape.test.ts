import { expect, it } from "vitest";
import { CARD, EDGE, closedWidth, dealTabs, layHand } from "./tabHandShape";

it("shows one card whole and of the others the edge that faces away from it", () => {
  const { cards, width } = layHand({ count: 4, front: 1, open: false, room: 40 });
  expect(width).toBe(closedWidth(4));
  expect(cards.map((card) => card.side)).toEqual(["before", "front", "after", "after"]);
  expect(cards.map((card) => card.x)).toEqual([0, EDGE, 2 * EDGE, 3 * EDGE]);
  expect(cards[1]).toMatchObject({ turn: 0, y: 0 });
  expect(Math.max(...cards.map((card) => card.z))).toBe(cards[1].z);
  // The nearer to the front, the higher it lies, so every edge is seen.
  expect(cards[2].z).toBeGreaterThan(cards[3].z);
});

it("never turns a card so far that its face is lost", () => {
  const { cards } = layHand({ count: 12, front: 0, open: false, room: 80 });
  expect(Math.max(...cards.map((card) => Math.abs(card.turn)))).toBe(4.5);
});

it("shows every face and dot also where there is too little room for it, and lets the strip scroll", () => {
  const { cards, card, width } = layHand({ count: 9, front: 8, open: false, room: 11 });
  expect(card).toBe(6.5);
  expect(cards[1].x - cards[0].x).toBe(1.875);
  expect(width).toBe(21.5);
});

it("lies straight and side by side when open, and closer where there is little room", () => {
  const wide = layHand({ count: 3, front: 2, open: true, room: 60 });
  expect(wide.tight).toBe(false);
  expect(wide.cards.every((card) => card.turn === 0 && card.y === 0)).toBe(true);
  expect(wide.cards[1].x).toBeGreaterThan(CARD);
  const less = layHand({ count: 4, front: 0, open: true, room: 30 });
  expect(less.tight).toBe(false);
  expect(less.width).toBeLessThanOrEqual(30);
  const narrow = layHand({ count: 9, front: 2, open: true, room: 30 });
  expect(narrow.tight).toBe(true);
  expect(narrow.width).toBeCloseTo(30);
  // The start of every name is seen.
  expect(narrow.cards.every((card, index) => !index || card.z > narrow.cards[index - 1].z)).toBe(true);
});

it("keeps the chats together where the first of them stands, and leaves everything else in its order", () => {
  const chat = (tab: string) => tab.startsWith("chat");
  expect(dealTabs(["file", "chat a", "ticket", "chat b"], chat)).toEqual([{ tab: "file" }, { hand: ["chat a", "chat b"] }, { tab: "ticket" }]);
  expect(dealTabs(["file", "chat a"], chat)).toEqual([{ tab: "file" }, { tab: "chat a" }]);
});
