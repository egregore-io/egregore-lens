// The reference cap, enforced at the OUTPUT: a chat row (one turn) holds one
// budget shared by every Markdown instance inside it (a turn's notification
// cards each render their own). The first `limit` reference links in
// document order are live; every later one renders as its plain text. The
// assignment is recomputed from document order after every change, so it is
// the same whatever renders first, however the text is split into blocks or
// formatted, and across rerenders. No parse-time count is trusted for it.
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { REFERENCE_LINK_LIMIT } from "./references";

type Slot = { element(): Element | null; grant(live: boolean): void };

function documentOrder(a: Element, b: Element): number {
  if (a === b) return 0;
  return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
}

class Budget {
  private readonly slots = new Set<Slot>();
  private scheduled = false;

  constructor(private readonly limit: number) {}

  add(slot: Slot) {
    this.slots.add(slot);
    this.schedule();
  }

  remove(slot: Slot) {
    this.slots.delete(slot);
    this.schedule();
  }

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.assign();
    });
  }

  private assign() {
    const placed: Array<{ slot: Slot; element: Element }> = [];
    for (const slot of this.slots) {
      const element = slot.element();
      if (element?.isConnected) placed.push({ slot, element });
    }
    placed.sort((a, b) => documentOrder(a.element, b.element));
    placed.forEach(({ slot }, index) => slot.grant(index < this.limit));
  }
}

const BudgetContext = createContext<Budget | null>(null);

/**
 * One reference budget for everything inside (a chat row). An inner boundary
 * inside an outer one opens nothing: the outer budget is the row's.
 */
export function ReferenceBudget({ children, limit = REFERENCE_LINK_LIMIT }: { children: ReactNode; limit?: number }) {
  const outer = useContext(BudgetContext);
  const [budget] = useState(() => new Budget(limit));
  if (outer) return <>{children}</>;
  return <BudgetContext.Provider value={budget}>{children}</BudgetContext.Provider>;
}

/**
 * Whether this reference link is live in its budget, and the element that
 * places it in document order. Outside any budget it is always live; inside
 * one it starts as plain text and goes live when granted.
 */
export function useReferenceSlot<T extends Element>(): [boolean, RefObject<T>] {
  const budget = useContext(BudgetContext);
  const ref = useRef<T>(null);
  const [live, setLive] = useState(!budget);
  useLayoutEffect(() => {
    if (!budget) return;
    const slot: Slot = { element: () => ref.current, grant: setLive };
    budget.add(slot);
    return () => budget.remove(slot);
  }, [budget]);
  return [live, ref];
}
