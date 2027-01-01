import { moving } from "@/ui/design/motion/moving";
import { canMove, COMES_MS, GOES, GOES_MS, LANDS } from "@/ui/design/motion/movement";

const OPENS = 280;
const SHUTS = 200;
/** The card with a question only fades when it was answered. */
const FADES = 120;
const LIGHT = 900;
/** So much of a bar is its line. */
const LINE = 2;
const ROUND = 24;
const SHELL = ":scope > .lens-composer-shell";
const FILES = ".lens-composer-attachments";
const FILE = ".lens-composer-attachment-chip";
const CARD = "[data-aux-action-card]";
const OVER = ":scope > :is(.lens-composer-frame-above, .lens-composer-strip, .lens-composer-drawer)";

/** Everything of a box from `at` down. Its corners there are round, and its shadow is whole at the sides and below. */
function from(at: number, round: number): string {
  const arc = [0, 1, 2, 3, 4, 5, 6].map((step) => {
    const angle = (step / 6) * (Math.PI / 2);
    return [round - 1 - round * Math.cos(angle), at - 1 + round - round * Math.sin(angle)].map((one) => Number(one.toFixed(2)));
  });
  // The cut through the shadow slopes: a level one is seen.
  const under = `${at - 1 + round + 60}px`;
  return `polygon(${[
    ...arc.map(([x, y]) => `${x}px ${y}px`), ...arc.toReversed().map(([x, y]) => `calc(100% - ${x}px) ${y}px`),
    `calc(100% + 1px) ${at - 1 + round}px`, `calc(100% + 60px) ${under}`, "calc(100% + 60px) calc(100% + 60px)", "-60px calc(100% + 60px)", `-60px ${under}`, `-1px ${at - 1 + round}px`,
  ].join(", ")})`;
}

/** Where the upper part of a box ends that comes from `by` further down: never as low as the round foot. */
const above = (by: number) => `max(50%, ${by + ROUND}px)`;

/** Told when the box takes or gives back room at once: the chat gives it that room before the next picture. */
export const BOX_MOVES = "lens-box-moves";
const PLACE = ".lens-chat-shell-bottom-chrome";
const CHAT = "[data-lens-copilot-messages]";
const COLUMN = ":scope > .lens-copilot__column";
/** Nearer than this one stands at the end of a chat. */
const AT_END = 6;

const elements = (nodes: Iterable<Node>) => [...nodes].filter((node): node is HTMLElement => node instanceof HTMLElement);
const found = (nodes: HTMLElement[], what: string) => nodes.flatMap((node) => node.matches(what) ? [node] : [...node.querySelectorAll<HTMLElement>(what)]);

/** Whoever follows the end of the chat glides along with the edge of the box. */
function chatGlides(frame: HTMLElement): Animation | null {
  const chat = frame.closest(".lens-chat-shell-root")?.querySelector<HTMLElement>(CHAT);
  const column = chat?.querySelector<HTMLElement>(COLUMN);
  const follows = Boolean(chat) && chat!.scrollHeight - chat!.scrollTop - chat!.clientHeight <= AT_END;
  const before = column?.getBoundingClientRect().bottom ?? 0;
  // Told also while there is no list yet: what stands there instead needs the same room in the same picture.
  frame.closest(PLACE)?.dispatchEvent(new CustomEvent(BOX_MOVES));
  if (!chat || !column || !follows) return null;
  chat.scrollTop = chat.scrollHeight;
  const by = before - column.getBoundingClientRect().bottom;
  if (Math.abs(by) < 1) return null;
  return moving(column.animate([{ translate: `0px ${by}px` }, { translate: "0px 0px" }], { duration: COMES_MS, easing: GOES, composite: "add" }));
}

/** What comes and goes over the message box and in it. The frame has its new height at once; what is seen
 * of it opens from a line on top of the box, or closes into one. */
export function watchBoxMoves(frame: HTMLElement): { changed(records: readonly MutationRecord[]): void; stop(): void } {
  // Read once the browser has laid the page out anyway. Asked for here, it would lay out a chat that is just being built.
  let stood = typeof ResizeObserver === "undefined" ? frame.offsetHeight : null;
  let running: Animation[] = [];
  let ghost: HTMLElement | null = null;
  let edges: HTMLElement[] = [];
  const settle = () => {
    for (const move of running) move.cancel();
    running = [];
    ghost?.remove();
    ghost = null;
    for (const edge of edges) edge.remove();
    edges = [];
  };
  const play = (element: Element, frames: Keyframe[], timing: KeyframeAnimationOptions) => {
    const move = moving(element.animate(frames, timing));
    running.push(move);
    return move;
  };
  /** The line something opens from or closes into is bright. */
  const lit = (box: HTMLElement, top: string, frames: Keyframe[], duration: number) => {
    const line = document.createElement("i");
    line.setAttribute("aria-hidden", "true");
    Object.assign(line.style, { position: "absolute", insetInline: "0", top, height: `${LINE}px`, zIndex: "1", background: "var(--lens-text-secondary)", pointerEvents: "none" });
    box.append(line);
    edges.push(line);
    play(line, frames, { duration, fill: "both" });
  };
  /** Its upper edge comes from `by` further down, with the line around it: cut off, it would have none. */
  const uncover = (box: HTMLElement, by: number, round: number, line: boolean) => {
    const timing = { duration: line ? OPENS : COMES_MS, easing: line ? LANDS : GOES };
    const start = line ? by - LINE : by;
    const [cut, stands] = [(at: number) => ({ clipPath: from(at, round) }), (at: number) => ({ translate: `0px ${at}px` })];
    const steps = <Step,>(step: (at: number) => Step) => line ? [step(start), { ...step(start), offset: 0.22 }, step(0)] : [step(start), step(0)];
    const edge = document.createElement("i");
    edge.setAttribute("aria-hidden", "true");
    const look = getComputedStyle(box);
    Object.assign(edge.style, { position: "absolute", inset: "0", pointerEvents: "none", borderRadius: look.borderRadius, boxShadow: look.boxShadow, clipPath: `inset(-1px -1px ${above(by)} -1px)` });
    box.append(edge);
    edges.push(edge);
    if (line) lit(box, `${start}px`, [{ opacity: 1 }, { opacity: 1, offset: 0.22 }, { opacity: 0, offset: 0.4 }, { opacity: 0 }], OPENS);
    play(edge, steps(stands), timing);
    play(box, steps(cut), timing).onfinish = settle;
  };
  /** What went away, in what it stood in: its look depends on that. */
  const picture = (records: readonly MutationRecord[]) => records.flatMap(({ target, removedNodes }) => {
    const gone = elements(removedNodes);
    if (!gone.length || !(target instanceof HTMLElement)) return [];
    let whole = target.cloneNode(false) as HTMLElement;
    whole.append(...gone.map((node) => node.cloneNode(true)));
    for (let around = target.parentElement; target !== frame && around && around !== frame; around = around.parentElement) {
      const next = around.cloneNode(false) as HTMLElement;
      next.append(whole);
      whole = next;
    }
    return target === frame ? [...whole.children] : [whole];
  });
  /** The edge of the whole plate is lit for a moment, all the way around. Its upper half comes along with the plate. */
  const lightsUp = (by: number) => {
    const lower = (at: number) => `inset(calc(100% - ${above(by)} + ${at}px) 0 0 0)`;
    for (const upper of [true, false]) {
      const light = document.createElement("i");
      light.setAttribute("aria-hidden", "true");
      Object.assign(light.style, { position: "absolute", inset: "0", zIndex: "1", borderRadius: "inherit", pointerEvents: "none", clipPath: upper ? `inset(0 0 ${above(by)} 0)` : lower(0), boxShadow: "inset 0 0 0 1.5px var(--lens-text-primary)" });
      frame.append(light);
      const comes = upper ? [{ translate: `0px ${by}px` }, { translate: "0px 0px" }] : [{ clipPath: lower(by) }, { clipPath: lower(0) }];
      if (by > 0) light.animate(comes, { duration: COMES_MS, easing: GOES });
      const move = light.animate([{ opacity: 0 }, { opacity: 1, offset: 0.2 }, { opacity: 0 }], { duration: LIGHT, easing: GOES });
      move.onfinish = move.oncancel = () => light.remove();
    }
  };
  const shuts = (by: number, records: readonly MutationRecord[]) => {
    ghost = document.createElement("div");
    ghost.className = "lens-composer-frame-goes";
    ghost.setAttribute("aria-hidden", "true");
    ghost.inert = true;
    ghost.style.height = `${by}px`;
    ghost.append(...picture(records));
    frame.append(ghost);
    if (found([...ghost.children] as HTMLElement[], CARD).length) {
      play(ghost, [{ opacity: 1 }, { opacity: 0 }], { duration: FADES, easing: GOES, fill: "forwards" }).onfinish = () => ghost?.remove();
      return;
    }
    const end = `calc(100% - ${LINE}px)`;
    lit(ghost, end, [{ opacity: 0 }, { opacity: 0, offset: 0.2 }, { opacity: 1, offset: 0.4 }, { opacity: 1 }], SHUTS);
    play(ghost, [{ clipPath: "inset(0 0 0 0)" }, { clipPath: `inset(${end} 0 0 0)`, offset: 0.8 }, { clipPath: `inset(${end} 50% 0 50%)` }], { duration: SHUTS, easing: GOES, fill: "forwards" }).onfinish = settle;
  };
  const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => { stood = frame.offsetHeight; });
  sizes?.observe(frame);
  return {
    changed(records) {
      const [added, removed] = [elements(records.flatMap((record) => [...record.addedNodes])), elements(records.flatMap((record) => [...record.removedNodes]))];
      if (!added.length && !removed.length) return;
      const cards = found(added, CARD).filter((card) => card.isConnected);
      const files = found(added, FILE).filter((file) => file.isConnected);
      const inBox = files.length > 0 || found(removed, FILE).length > 0 || found(removed, FILES).length > 0;
      const shell = frame.querySelector<HTMLElement>(SHELL);
      if (!inBox && records.every(({ target }) => shell?.contains(target))) return;
      const now = frame.offsetHeight;
      const by = now - (stood ?? now);
      stood = now;
      if (!canMove(frame)) return;
      for (const card of cards) card.animate([{ opacity: 0 }, { opacity: 1 }], { duration: GOES_MS, easing: GOES });
      if (cards.length) lightsUp(by);
      for (const file of files) file.animate([{ opacity: 0, translate: "0 -30px" }, { opacity: 1, translate: "0 0" }], { duration: COMES_MS, easing: LANDS });
      if (Math.abs(by) < LINE) return;
      settle();
      const glide = chatGlides(frame);
      if (glide) running.push(glide);
      if (by > 0) uncover(frame, by, ROUND, !inBox && !cards.length);
      // What stands over the box goes up with its edge.
      if (inBox && by > 0 && shell && getComputedStyle(shell).position !== "static") uncover(shell, by, 21, false);
      if (inBox) for (const over of frame.querySelectorAll(OVER)) play(over, [{ translate: `0 ${by}px` }, { translate: "0 0" }], { duration: COMES_MS, easing: GOES });
      else if (by < 0) shuts(-by, records);
    },
    stop() {
      sizes?.disconnect();
      settle();
    },
  };
}
