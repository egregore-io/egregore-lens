import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { Plus, X } from "lucide-react";
import { EDIT_STEP, folderOutline, tabSlot } from "./pileMeasures";
import type { WindowEntry } from "./windowEntry";

/** How much of a folder can be seen while the page is arranged. */
const SEEN = 88;
/** Far enough to be a drag and not a press. */
const DRAG_FROM = 5;
/** A folder that has just made room is not asked again at once. */
const MOVE_EVERY = 120;

type Held = Readonly<{ id: string; left: number; top: number; width: number }>;

type Props = {
  shown: readonly WindowEntry[];
  rest: readonly WindowEntry[];
  width: number;
  narrow: boolean;
  onMove(id: string, to: string): void;
  onAdd(id: string): void;
  onTakeAway(id: string): void;
  onReset(): void;
  onDone(): void;
};

export function FolderEditor({ shown, rest, width, narrow, onMove, onAdd, onTakeAway, onReset, onDone }: Props) {
  const page = useRef<HTMLDivElement>(null);
  const hand = useRef<HTMLDivElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  const [held, setHeld] = useState<Held | null>(null);
  const [said, setSaid] = useState("");
  const dragged = useRef(false);
  const stop = useRef<(() => void) | null>(null);
  /** What gets the focus once the folders are drawn anew. */
  const focusNext = useRef<string | null>(null);
  const move = useRef(onMove);
  move.current = onMove;

  useEffect(() => {
    done.current?.focus({ preventScroll: true });
    return () => stop.current?.();
  }, []);
  const tabOf = (id: string) => page.current?.querySelector<HTMLButtonElement>(`[data-arranged="${CSS.escape(id)}"]`);
  useLayoutEffect(() => {
    if (focusNext.current === null) return;
    tabOf(focusNext.current)?.focus();
    focusNext.current = null;
  });

  const step = (event: KeyboardEvent, index: number) => {
    if (!event.key.startsWith("Arrow")) return;
    event.preventDefault();
    const { id, title } = shown[index]!;
    const to = index + (event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1);
    const other = shown[to];
    if (!other) return;
    focusNext.current = id;
    setSaid(`${title}, ${to + 1} of ${shown.length}`);
    onMove(id, other.id);
  };
  const takeAway = (index: number) => {
    // The press that ends a drag takes nothing away, and the last one stays.
    if (dragged.current || shown.length < 2) return;
    focusNext.current = (shown[index + 1] ?? shown[index - 1])!.id;
    onTakeAway(shown[index]!.id);
  };
  const grab = (event: PointerEvent<HTMLButtonElement>, id: string) => {
    if (event.button !== 0 || !page.current) return;
    dragged.current = false;
    stop.current?.();
    const from = { x: event.clientX, y: event.clientY };
    const frame = page.current.getBoundingClientRect();
    const tab = event.currentTarget.getBoundingClientRect();
    let last = 0;
    const follow = (now: globalThis.PointerEvent) => {
      const x = now.clientX - from.x;
      const y = now.clientY - from.y;
      if (!dragged.current) {
        if (Math.hypot(x, y) < DRAG_FROM) return;
        dragged.current = true;
        setHeld({ id, left: tab.left - frame.left, top: tab.top - frame.top, width: tab.width });
      }
      if (hand.current) hand.current.style.transform = `translate(${x}px, ${y}px)`;
      const over = document.elementFromPoint(now.clientX, now.clientY)?.closest<HTMLElement>("[data-arranged]")?.dataset.arranged;
      if (!over || over === id || now.timeStamp - last < MOVE_EVERY) return;
      last = now.timeStamp;
      move.current(id, over);
    };
    const end = () => {
      window.removeEventListener("pointermove", follow);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      stop.current = null;
      setHeld(null);
      // The click of this press comes right after it.
      setTimeout(() => { dragged.current = false; });
    };
    stop.current = end;
    window.addEventListener("pointermove", follow);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };
  const inHand = held && shown.find(({ id }) => id === held.id);

  return (
    <div ref={page} className="lens-new-pane-editor" onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onDone();
    }}>
      <header className="lens-new-pane-head">
        <h1>What stands here</h1>
        <button type="button" onClick={onReset}>Reset</button>
        <button ref={done} type="button" data-main="" onClick={onDone}>Done</button>
      </header>
      <div className="lens-new-pane-folders" style={{ height: (shown.length - 1) * EDIT_STEP + SEEN }}>
        {shown.map((entry, index) => {
          const slot = tabSlot(index, width, narrow);
          return (
            <div key={entry.id} className="lens-new-pane-folder" data-hue={entry.hue} style={{ transform: `translateY(${index * EDIT_STEP}px)`, height: SEEN }}>
              <svg className="lens-new-pane-outline" width={width} height={SEEN} aria-hidden="true"><path d={folderOutline(slot, width, SEEN)} /></svg>
              <button
                type="button"
                className="lens-new-pane-tab"
                data-arranged={entry.id}
                data-held={held?.id === entry.id || undefined}
                style={{ left: slot.left, width: slot.width }}
                aria-label={`Take away ${entry.title}`}
                title={entry.title}
                onPointerDown={(event) => grab(event, entry.id)}
                onKeyDown={(event) => step(event, index)}
                onClick={() => takeAway(index)}
              >
                <entry.Sign className="lens-new-pane-icon" />
                <b>{entry.title}</b>
                <i className="lens-new-pane-take"><X /></i>
              </button>
            </div>
          );
        })}
      </div>
      {rest.length ? (
        <section className="lens-new-pane-rest" aria-label="Not on this page">
          <h2>Not on this page</h2>
          <div>
            {rest.map((entry) => (
              <button key={entry.id} type="button" aria-label={`Add ${entry.title}`} onClick={() => { focusNext.current = entry.id; onAdd(entry.id); }}>
                <Plus /><span>{entry.title}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
      {held && inHand ? (
        <div ref={hand} className="lens-new-pane-tab lens-new-pane-hand" data-hue={inHand.hue} aria-hidden="true" style={{ left: held.left, top: held.top, width: held.width } as CSSProperties}>
          <inHand.Sign className="lens-new-pane-icon" /><b>{inHand.title}</b>
        </div>
      ) : null}
      <span className="lens-new-pane-said" role="status">{said}</span>
    </div>
  );
}
