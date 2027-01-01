import { draw, canMove, putAway, type Inks, type Sight } from "./pen";

type Hung = {
  canvas: HTMLCanvasElement; to: CanvasRenderingContext2D; sight: Sight;
  /** How fast it goes: now, and where to. A small one only goes while the pointer is on its card. */
  pace: number; goal: number;
  t: number; width: number; height: number; seen: boolean; stale: boolean;
};
/** Where a sculpture was when its canvas was let go: it goes on from there, also when only its pace changes. */
const left = new WeakMap<HTMLCanvasElement, number>();
export type Moves = "always" | "touched" | "never";

/** It turns so slowly that nobody sees more pictures a second than these. */
const APART = 30;
/** What is left of a frame belongs to the page; further pictures wait for the next one. */
const SHARE = 6;
const MOST_PIXELS = 2.4e6;
const KEEP_CARD = 20_000;

const all = new Map<Element, Hung>();
let inks: Inks | null = null, still = false, frame = 0, last = 0, away = 0;

const goes = (one: Hung) => one.seen && !still && (one.goal > 0 || one.pace > .01);
function ask() {
  if (!frame && [...all.values()].some(one => one.seen && one.stale || goes(one))) frame = requestAnimationFrame(step);
}
function step(now: number) {
  frame = 0;
  const past = now - last, due = past >= APART;
  if (due) last = now;
  for (const one of all.values()) {
    if (due && goes(one)) {
      const dt = Math.min(past, 80) / 1000;
      one.pace += (one.goal - one.pace) * (1 - Math.exp(-dt * 3));
      one.t += dt * one.pace;
      one.stale = true;
    }
    if (one.seen && one.stale && performance.now() - now < SHARE) paint(one);
  }
  ask();
}
function paint(one: Hung) {
  const { canvas, to, width, height } = one;
  one.stale = false;
  if (!width || !height) return;
  const scale = Math.min(2, window.devicePixelRatio || 1, Math.sqrt(MOST_PIXELS / (width * height)));
  const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const again = draw(to, { sight: one.sight, t: one.t, width, height, scale, inks: inks ??= readInks() });
  if (!again) still = true;
}
function readInks(): Inks {
  const said = getComputedStyle(document.documentElement);
  const read = (name: string) => (said.getPropertyValue(name).match(/[\d.]+/g) ?? []).map(part => Number(part) / 255);
  return { lines: read("--sea-lines"), body: read("--sea-body") };
}

/** Not every place that loads a theme can answer this. */
const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)");
function lookAgain() {
  inks = null;
  still = Boolean(calm?.matches) || document.documentElement.dataset.movingBackgrounds === "false" || !canMove();
  for (const one of all.values()) one.stale = true;
  ask();
}
const theme = new MutationObserver(lookAgain);
const sight = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) { const one = all.get(target); if (one) one.seen = isIntersecting; }
  ask();
}, { rootMargin: "100px" });
const sizes = new ResizeObserver(entries => {
  for (const { target, contentRect } of entries) {
    const one = all.get(target);
    if (one) Object.assign(one, { width: contentRect.width, height: contentRect.height, stale: true });
  }
  ask();
});

/** Hangs a sculpture into its canvas; the answer takes it down. */
export function hang(canvas: HTMLCanvasElement, of: Sight, moves: Moves): () => void {
  const to = canvas.getContext("2d");
  if (!to) return () => {};
  window.clearTimeout(away);
  const one: Hung = { canvas, to, sight: of, pace: 0, goal: moves === "always" ? 1 : 0, t: left.get(canvas) ?? of.at, width: 0, height: 0, seen: false, stale: true };
  if (!all.size) {
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-lens-look", "data-moving-backgrounds"] });
    calm?.addEventListener("change", lookAgain);
    lookAgain();
  }
  all.set(canvas, one);
  sight.observe(canvas);
  sizes.observe(canvas);
  const card = moves === "touched" ? canvas.closest("a, button, article, li, [role='button'], [role='link'], [role='option']") ?? canvas.parentElement?.parentElement : null;
  const touch = () => { one.goal = 1.6; ask(); }, leave = () => { one.goal = 0; };
  card?.addEventListener("pointerenter", touch);
  card?.addEventListener("pointerleave", leave);
  return () => {
    card?.removeEventListener("pointerenter", touch);
    card?.removeEventListener("pointerleave", leave);
    sight.unobserve(canvas);
    sizes.unobserve(canvas);
    all.delete(canvas);
    left.set(canvas, one.t);
    if (all.size) return;
    theme.disconnect();
    calm?.removeEventListener("change", lookAgain);
    away = window.setTimeout(putAway, KEEP_CARD);
  };
}
