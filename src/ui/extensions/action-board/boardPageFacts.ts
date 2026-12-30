import type { RailPageFacts, RailPageSource } from "@/ports";
import { countActionBoardItems } from "./ActionBoardRail";
import { readActionBoardItems, subscribeActionBoardItems } from "./actionBoardStore";

let of: ReturnType<typeof readActionBoardItems> | null = null;
let facts: RailPageFacts = { count: null, waiting: false };

/** What the page of the board says about itself in the rail: how much lies in the inbox, as its list there says it. */
export const boardPageFacts: RailPageSource = {
  read() {
    const items = readActionBoardItems();
    if (items === of) return facts;
    of = items;
    const count = items.length ? countActionBoardItems(items, true).inbox : null;
    if (count !== facts.count) facts = { count, waiting: false };
    return facts;
  },
  subscribe: subscribeActionBoardItems,
};
