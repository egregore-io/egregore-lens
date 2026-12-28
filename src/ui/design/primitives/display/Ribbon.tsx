import { useLayoutEffect, useRef, type MutableRefObject } from "react";
import { cn } from "@/lib/utils";
import { useMovingBackgrounds } from "@/lib/lensTheme";
import { activityTone } from "../../tokens/activityTone";
import { moveLines, sheetOf } from "./lineMotion";
import "./ribbon.css";

/** Where one part of the ribbon stands along its way (in pixels from its start), how much it carries, and the stage that gives its colour. */
export type RibbonPart = { at: number; amount: number; stage: string };
/** `from`: how far the drawing's own start lies before the canvas, so that a ribbon beside a list moves with it. */
export type RibbonPlan = { from: number; parts: readonly RibbonPart[] };

const LAY = {
  down: { lines: 44, step: 8, middle: .46, base: 5, each: 4.3, most: .4, turn: 170, wave: 210, rest: .6, lean: 6 },
  across: { lines: 40, step: 7, middle: .5, base: 3, each: 2.25, most: .42, turn: 210, wave: 250, rest: .62, lean: 4 },
} as const;
/** The width a falling ribbon is drawn for; a narrower place gets a thinner one with fewer lines. */
const FULL = 230;

function paint(canvas: HTMLCanvasElement, way: keyof typeof LAY, { from, parts: beside }: RibbonPlan, inks: ReadonlyMap<string, string>, time: number) {
  const sheet = sheetOf(canvas);
  if (!sheet) return;
  const { ctx, width, height, k } = sheet;
  ctx.setTransform(k, 0, 0, k, 0, 0);
  ctx.clearRect(0, 0, width, height);
  // Two that change places cross each other on the way: what counts is where each of them is seen now.
  const parts = [...beside].sort((a, b) => a.at - b.at);
  if (!parts.length) return;
  const down = way === "down", lay = LAY[way];
  const [long, broad] = down ? [height, width] : [width, height];
  const small = down ? Math.min(1, broad / FULL) : 1;
  const wide = ({ amount }: RibbonPart) => Math.min(broad * lay.most, (lay.base + Math.sqrt(amount) * lay.each) * small);
  const first = parts[0], last = parts[parts.length - 1];
  const widths: number[] = [];
  for (let at = 0, next = 0; at < long + lay.step; at += lay.step) {
    while (next < parts.length && parts[next].at <= at) next += 1;
    if (!next || next === parts.length) { widths.push(wide(next ? last : first)); continue; }
    const a = parts[next - 1], b = parts[next], f = (at - a.at) / (b.at - a.at);
    widths.push(wide(a) + (wide(b) - wide(a)) * f * f * (3 - 2 * f));
  }
  const ink = (part: RibbonPart) => inks.get(part.stage) ?? "transparent";
  const span = last.at - first.at;
  let colour: string | CanvasGradient = ink(first);
  if (span > 0) {
    const run = colour = down ? ctx.createLinearGradient(0, first.at, 0, last.at) : ctx.createLinearGradient(first.at, 0, last.at, 0);
    parts.forEach(part => run.addColorStop(Math.min(1, (part.at - first.at) / span), ink(part)));
  }
  ctx.strokeStyle = colour;
  ctx.lineWidth = .8;
  const lines = down ? Math.round(20 + (lay.lines - 20) * small) : lay.lines;
  for (let line = 0; line < lines; line++) {
    const v = line / (lines - 1) - .5;
    ctx.globalAlpha = .1 + .42 * (v + .5) ** 1.4;
    ctx.beginPath();
    widths.forEach((half, n) => {
      const at = n * lay.step, own = at + from;
      const turn = lay.rest + (1 - lay.rest) * Math.cos(own / lay.turn - time * .16);
      const off = broad * lay.middle + v * 2 * half * turn + Math.sin(own / lay.wave + time * .22 + v * 1.6) * lay.lean * small;
      if (down) ctx.lineTo(off, at);
      else ctx.lineTo(at, off);
    });
    ctx.stroke();
  }
}

/**
 * One ribbon of lines along a page, as wide beside each part as that part carries.
 * `plan` is asked every time it is drawn, so the ribbon follows whatever it stands beside.
 * Decoration only: the numbers it shows always stand as words too.
 */
export function Ribbon({ way, stages, plan, beside, draws, className }: {
  way: keyof typeof LAY;
  /** Every stage the plan can name. */
  stages: readonly string[];
  plan(canvas: HTMLCanvasElement): RibbonPlan;
  /** What it stands beside, when that can change its size without being drawn anew. */
  beside?(): readonly Element[];
  /** Filled with a way to draw it again, for whoever moves what it stands beside. */
  draws?: MutableRefObject<(() => void) | null>;
  className?: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const colours = useRef<HTMLSpanElement>(null);
  const latest = useRef(plan);
  latest.current = plan;
  const around = useRef(beside);
  around.current = beside;
  const motion = useRef<ReturnType<typeof moveLines> | null>(null);
  const moving = useMovingBackgrounds();
  const names = [...new Set(stages)].sort().join(" ");
  useLayoutEffect(() => {
    const sheet = canvas.current;
    if (!sheet || typeof CanvasRenderingContext2D === "undefined") return;
    let inks = new Map<string, string>();
    const readInks = () => {
      inks = new Map([...colours.current?.children ?? []].map(mark => [(mark as HTMLElement).dataset.workStatus!, getComputedStyle(mark).color]));
    };
    readInks();
    const run = moveLines(sheet, time => paint(sheet, way, latest.current(sheet), inks, time), { moving });
    motion.current = run;
    if (draws) draws.current = run.redraw;
    const sizes = new ResizeObserver(run.redraw);
    around.current?.().forEach(part => sizes.observe(part));
    const theme = new MutationObserver(() => { readInks(); run.redraw(); });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-lens-theme"] });
    // Whatever scrolls around it takes the ribbon along, also while it stands still.
    const scrolled = (event: Event) => { if (event.target instanceof Node && event.target.contains(sheet)) run.redraw(); };
    document.addEventListener("scroll", scrolled, { capture: true, passive: true });
    return () => {
      run.stop();
      theme.disconnect();
      sizes.disconnect();
      document.removeEventListener("scroll", scrolled, { capture: true });
      motion.current = null;
      if (draws) draws.current = null;
    };
  }, [way, moving, names, draws]);
  // What stands beside it was laid out anew.
  useLayoutEffect(() => { motion.current?.redraw(); });
  return (
    <span className={cn("lens-ribbon", className)} aria-hidden="true">
      <canvas ref={canvas} />
      <span ref={colours} hidden>{names.split(" ").map(stage => <i key={stage} data-work-status={stage} data-activity-tone={activityTone(stage)} />)}</span>
    </span>
  );
}
