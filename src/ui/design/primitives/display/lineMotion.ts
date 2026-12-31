import { isLayoutResizeActive, subscribeLayoutResizeActive } from "@/ui/workbench/routing/panelDragSignals";

/** Time between two pictures, in ms. It lies between the frames of the usual screens, so the pictures
 * come evenly: every frame at 60 Hz, every second at 120 and 144, every third at 165 and 180. */
const APART = 12.9;
export const pictureDue = (now: number, before: number) => now - before >= APART;

/** Draws a figure with a clock of its own for as long as somebody can see it. */
export function drawWhileSeen(canvas: Element, paint: (now: number) => void) {
  let frame = 0;
  let painted = 0;
  let over = false;
  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    if (!pictureDue(now, painted)) return;
    painted = now;
    paint(now);
  };
  const see = (seen: boolean) => {
    cancelAnimationFrame(frame);
    // What the browser saw before the end can still be told after it.
    if (seen && !over) frame = requestAnimationFrame(tick);
  };
  const sight = typeof IntersectionObserver === "undefined" ? null
    : new IntersectionObserver((entries) => see(entries.at(-1)!.isIntersecting));
  if (sight) sight.observe(canvas);
  else see(true);
  return () => {
    over = true;
    sight?.disconnect();
    cancelAnimationFrame(frame);
  };
}

/** The one loop behind every drawing made of lines, and none while nothing has to move. */
export type LinePainter = (time: number, sway: number) => void;
type Figure = {
  canvas: HTMLCanvasElement;
  paint: LinePainter;
  /** A figure on a card moves while its card is pointed at. */
  card: Element | null;
  moving: boolean;
  seen: boolean;
  time: number;
  sway: number;
  pace: number;
  /** Something around it changed: it is painted anew once, in the next frame. */
  stale: boolean;
};

const figures = new Set<Figure>();
let frame = 0;
let painted = 0;
/** While something changes its size nothing else moves: the drawings stand still, and take their new size once at the end. */
const calm = () => document.hidden || isLayoutResizeActive() || !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
const wanted = (f: Figure) => f.moving && f.seen && (!f.card || f.card.matches(":hover, :focus-visible"));

function paintStale() {
  if (isLayoutResizeActive()) return;
  for (const f of figures) if (f.stale) { f.stale = false; f.paint(f.time, f.sway); }
}
function tick(now: number) {
  frame = 0;
  const gap = now - painted;
  if (!pictureDue(now, painted)) { paintStale(); wake(false); return; }
  painted = now;
  const dt = Math.min(gap, 60) / 1000;
  const rest = calm();
  let more = false;
  for (const f of figures) {
    const run = wanted(f);
    if (!run && !f.pace) continue;
    if (!f.seen || rest) { f.pace = 0; continue; }
    f.pace += (Number(run) - f.pace) * Math.min(1, (run ? 14 : 7) * dt);
    if (!run && f.pace < .02) f.pace = 0;
    f.sway += (1 - f.sway) * Math.min(1, 3 * dt * f.pace);
    f.time += dt * f.pace;
    f.stale = false;
    f.paint(f.time, f.sway);
    more = true;
  }
  paintStale();
  if (more) frame = requestAnimationFrame(tick);
}
function wake(anew = true) {
  if (frame || calm() || ![...figures].some(f => wanted(f) || f.pace)) return;
  if (anew) painted = performance.now();
  frame = requestAnimationFrame(tick);
}

/** The canvas at the size it is shown in, and how many of its dots make one pixel. */
export function sheetOf(canvas: HTMLCanvasElement) {
  const { clientWidth: width, clientHeight: height } = canvas;
  const ctx = canvas.getContext("2d");
  if (!ctx || !width || !height) return null;
  const k = Math.min(window.devicePixelRatio || 1, 1.5);
  if (canvas.width !== Math.round(width * k)) canvas.width = Math.round(width * k);
  if (canvas.height !== Math.round(height * k)) canvas.height = Math.round(height * k);
  return { ctx, width, height, k };
}

/** Keeps one drawing in motion while it may move and somebody can see it. It is painted once in any case. */
export function moveLines(canvas: HTMLCanvasElement, paint: LinePainter, { moving, card = null }: { moving: boolean; card?: Element | null }) {
  const running = moving && !card && !calm();
  const figure: Figure = { canvas, paint, card, moving, seen: true, time: 0, sway: Number(running), pace: Number(running), stale: false };
  const redraw = () => {
    figure.stale = true;
    if (!isLayoutResizeActive()) frame ||= requestAnimationFrame(tick);
  };
  const rested = subscribeLayoutResizeActive((active) => { if (!active) { if (figure.stale) redraw(); wake(); } });
  const start = () => wake();
  figures.add(figure);
  // Also called once for the size it starts with.
  const size = new ResizeObserver(redraw);
  const sight = new IntersectionObserver(([entry]) => { figure.seen = entry.isIntersecting; wake(); });
  size.observe(canvas);
  sight.observe(canvas);
  const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  motion?.addEventListener("change", start);
  document.addEventListener("visibilitychange", start);
  card?.addEventListener("pointerenter", start);
  card?.addEventListener("focus", start);
  wake();
  return {
    redraw,
    stop() {
      figures.delete(figure);
      rested();
      size.disconnect();
      sight.disconnect();
      motion?.removeEventListener("change", start);
      document.removeEventListener("visibilitychange", start);
      card?.removeEventListener("pointerenter", start);
      card?.removeEventListener("focus", start);
    },
  };
}
