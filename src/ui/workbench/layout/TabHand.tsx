/**
 * The chats of a tab strip, held like a hand of cards. Closed, the one in front is whole and of the
 * others one sees the face and the dot, so somebody who waits is never hidden. Pointing at the hand
 * opens it, so that every name can be read. Only the tabs lie like this, never the chats themselves.
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { GOES, canMove } from "@/ui/design/motion/movement";
import { drawAlong } from "./edgeMoves";
import { isPaneTabDragActive, subscribePaneTabDrag } from "./paneTabStripModel";
import { layHand } from "./tabHandShape";
import "./tabHand.css";

const OPENS_AFTER = 140;
const CLOSES_AFTER = 260;
const MOVES = 260;

const cardOf = (hand: HTMLElement | null, id: string) =>
  [...hand?.children ?? []].find((card): card is HTMLElement => card instanceof HTMLElement && card.dataset.card === id);

/** The strip and everything in it that is not this hand, in the order it stands. */
function around(hand: HTMLElement): { strip: HTMLElement | null; others: HTMLElement[]; after: HTMLElement[] } {
  const strip = hand.closest<HTMLElement>("[data-hand-strip]");
  const others: HTMLElement[] = [];
  const after: HTMLElement[] = [];
  for (let inner = hand, passed = false; strip && inner !== strip; inner = inner.parentElement!) {
    passed = false;
    for (const element of inner.parentElement!.children) {
      if (element === inner) passed = true;
      else if (element instanceof HTMLElement) { others.push(element); if (passed) after.push(element); }
    }
  }
  return { strip, others, after };
}

export function TabHand({ ids, active, onSelect, children }: {
  ids: readonly string[];
  /** The open tab of the strip; it need not be one of the chats. */
  active: string | null;
  onSelect(id: string): void;
  children(id: string): ReactNode;
}) {
  const own = useRef<HTMLDivElement>(null);
  const [pointed, setPointed] = useState(false);
  const [room, setRoom] = useState(Infinity);
  const waits = useRef<ReturnType<typeof setTimeout>>();
  // While a tab is carried, the hand lies open, so one sees between which cards it goes.
  const carrying = useSyncExternalStore(subscribePaneTabDrag, isPaneTabDragActive, () => false);
  const open = pointed || carrying;

  // Another kind of tab is open: the chat that was in front stays there.
  const last = useRef<string | null>(null);
  if (active && ids.includes(active)) last.current = active;
  const front = Math.max(0, last.current && ids.includes(last.current) ? ids.indexOf(last.current) : ids.length - 1);
  const hand = layHand({ count: ids.length, front, open, room });

  const spread = (next: boolean, after: number) => {
    clearTimeout(waits.current);
    waits.current = setTimeout(() => setPointed(next), after);
  };
  useEffect(() => () => clearTimeout(waits.current), []);

  useLayoutEffect(() => {
    const element = own.current;
    if (!element) return;
    const { strip, others } = around(element);
    if (!strip) return;
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const taken = others.reduce((sum, other) => sum + (other.isConnected ? other.getBoundingClientRect().width : 0), 0);
      const whole = strip.getBoundingClientRect().width;
      if (whole) setRoom(Math.max(0, Math.floor((whole - taken) / rem * 8) / 8 - 0.5));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(measure);
    for (const other of [strip, ...others]) sizes.observe(other);
    return () => sizes.disconnect();
  }, [ids.length, open]);

  // The strip takes the new width at once; what stands behind the hand glides there, and the outline of the open tab with it.
  const laid = `${ids.join()}/${front}/${open}/${hand.width}`;
  const before = useRef({ laid, width: hand.width, ids });
  useLayoutEffect(() => {
    const was = before.current;
    before.current = { laid, width: hand.width, ids };
    const element = own.current;
    // More cards than the strip has room for: it goes to the one in front, once the page has its places anyway.
    const strip = element?.parentElement;
    if (strip && was.laid !== laid) requestAnimationFrame(() => {
      if (strip.scrollWidth > strip.clientWidth) own.current?.querySelector('[data-side="front"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    });
    // A tab that is carried measures where the others stand, so then they stand there at once.
    if (was.laid === laid || isPaneTabDragActive() || !canMove(element)) return;
    const moved = was.width - hand.width;
    if (moved) for (const other of around(element).after) {
      other.animate([{ translate: `${moved}rem 0` }, { translate: "0 0" }], { duration: MOVES, easing: GOES });
    }
    for (const id of ids) if (!was.ids.includes(id)) {
      cardOf(element, id)?.animate([{ opacity: 0, translate: "2.875rem 0.875rem" }, { opacity: 1, translate: "0 0" }], { duration: MOVES, easing: GOES });
    }
    const stop = drawAlong();
    const over = setTimeout(stop, MOVES + 40);
    return () => { clearTimeout(over); stop(); };
  // What changes the picture is in `laid`; a new render alone must not cut a movement short.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laid]);

  const step = (event: KeyboardEvent) => {
    const by = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!by || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    const next = ids[(front + by + ids.length) % ids.length]!;
    onSelect(next);
    requestAnimationFrame(() => cardOf(own.current, next)?.querySelector<HTMLElement>('[role="tab"]')?.focus());
  };

  return (
    <div ref={own} className="lens-tab-hand" role="presentation" data-open={open || undefined} data-tight={hand.tight || undefined}
      style={{ width: `${hand.width}rem`, "--card": `${hand.card}rem` } as CSSProperties}
      onPointerEnter={(event) => { if (event.pointerType !== "touch") spread(true, OPENS_AFTER); }}
      onPointerLeave={() => spread(false, CLOSES_AFTER)}
      onFocus={(event) => { if (event.target.matches(":focus-visible")) spread(true, 0); }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) spread(false, CLOSES_AFTER); }}
      onKeyDown={step}>
      {ids.map((id, index) => {
        const card = hand.cards[index]!;
        return (
          <div key={id} className="lens-tab-card" role="presentation" data-card={id} data-side={card.side} data-on={id === active || undefined}
            style={{ zIndex: card.z, transform: `translate(${card.x}rem, ${card.y}rem) rotate(${card.turn}deg)` }}>
            {children(id)}
          </div>
        );
      })}
    </div>
  );
}
