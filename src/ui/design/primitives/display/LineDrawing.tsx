import { useLayoutEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { useMovingBackgrounds } from "@/lib/lensTheme";
import sheet from "@/ui/design/projectDeco.svg?raw";
import { moveLines, sheetOf } from "./lineMotion";
import "./lineDrawing.css";

export type LineDrawingName = "horizon" | "nerve" | "backlog" | "todo" | "active" | "review" | "watcher"
  | "script" | "reminder" | "task" | "decision" | "page";

/** x, y, turn, width, height and stroke of one line. */
type Line = [number, number, number, number, number, number];
export type Stops = readonly (readonly [number, string])[];
type Drawing = { d: string; box: DOMRect; turn: number; filled: boolean; lines: Line[]; pace: number };
const drawings = new Map<string, Drawing | null>();
let source: Document | null = null;
let metal: Stops = [];
let body: Stops = [];
const strokeOf = (element: Element) => numbers(element.getAttribute("stroke-width"))[0];
const numbers = (text: string | null) => (text?.match(/-?[\d.]+/g) ?? []).map(Number);

function corners({ x, y, width, height }: DOMRect, line: Line) {
  const m = new DOMMatrix([1, 0, 0, 1, line[0], line[1]]).rotate(line[2]).scale(line[3], line[4]);
  return [[x, y], [x + width, y], [x, y + height], [x + width, y + height]].map(([px, py]) => m.transformPoint({ x: px, y: py }));
}

/** The lines of one drawing, read out of the sheet that also gives the still pictures. */
function drawingOf(name: string): Drawing | null {
  const known = drawings.get(name);
  if (known !== undefined) return known;
  source ??= new DOMParser().parseFromString(sheet, "image/svg+xml");
  const stops = (id: string): Stops => [...source!.querySelectorAll(`#${id} stop`)].map(stop =>
    [Number(stop.getAttribute("offset") ?? 0), stop.getAttribute("stop-color")!]);
  if (!metal.length) [metal, body] = [stops("metal"), stops("body")];
  const group = source.getElementById(name);
  const uses = group ? [...group.querySelectorAll("use")] : [];
  const d = uses[0] && source.querySelector(uses[0].getAttribute("href")!)?.getAttribute("d");
  let found: Drawing | null = null;
  if (group && d) {
    const probe = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    probe.setAttribute("width", "0");
    probe.setAttribute("height", "0");
    const path = document.createElementNS(probe.namespaceURI, "path") as SVGPathElement;
    path.setAttribute("d", d);
    probe.append(path);
    document.body.append(probe);
    const box = path.getBBox();
    probe.remove();
    const width = strokeOf(group) ?? 1;
    const lines = uses.map((use): Line => {
      const [x, y, turn, sx, sy = sx] = numbers(use.getAttribute("transform"));
      return [x, y, turn, sx, sy, strokeOf(use) ?? width];
    });
    let apart = 0;
    for (let n = 1; n < lines.length; n++) {
      const next = corners(box, lines[n]);
      apart += corners(box, lines[n - 1]).reduce((sum, p, c) => sum + Math.hypot(p.x - next[c].x, p.y - next[c].y), 0) / 4;
    }
    found = {
      d, box, lines, turn: numbers(group.getAttribute("transform"))[0] ?? 0, filled: group.getAttribute("fill") !== "none",
      // Lines that lie far apart pass more slowly, so that every drawing flows equally fast to the eye.
      pace: Math.min(1.6, 10 / (apart / (lines.length - 1))),
    };
  }
  drawings.set(name, found);
  return found;
}

function gradient(ctx: CanvasRenderingContext2D, from: DOMPointReadOnly, to: DOMPointReadOnly, stops: Stops) {
  const paint = ctx.createLinearGradient(from.x, from.y, to.x, to.y);
  for (const [offset, colour] of stops) paint.addColorStop(offset, colour);
  return paint;
}

function paint(canvas: HTMLCanvasElement, drawing: Drawing, time: number, sway: number, inks: Stops, whole: boolean) {
  const page = sheetOf(canvas);
  if (!page) return;
  const { ctx, width: w, height: h, k } = page;
  const clock = time + 7;
  const flow = time * drawing.pace;
  const zoom = Math.min(w / (whole ? 460 : 370), h / (whole ? 370 : 260)) * k;
  const { box, lines, turn, filled } = drawing;
  const shape = new Path2D(drawing.d);
  const last = lines.length - 1;
  const part = flow % 1;
  // The lines stream through the figure; the first and the last keep their place.
  const order = [0];
  for (let n = 0; n < last; n++) if (n + part > 0) order.push(n + part);
  order.push(last);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.scale(zoom, zoom);
  if (!whole) {
    ctx.beginPath();
    ctx.rect(-185, -130, 370, 260);
    ctx.clip();
  }
  ctx.rotate(turn * Math.PI / 180);
  const base = ctx.getTransform();
  for (const i of order) {
    const n = Math.min(last - 1, Math.floor(i));
    const [x, y, r, sx, sy, width] = lines[n].map((v, c) => v + (lines[n + 1][c] - v) * (i - n));
    const wave = clock * .62 - i * 3.6 / last;
    const lean = sway * (7.5 * Math.sin(clock * .62 - i * 3.8 / last) + 1.6 * Math.sin(clock * .98 - i * 7 / last));
    const place = new DOMMatrix([1, 0, 0, 1, x + sway * 5 * Math.sin(wave + 2), y + sway * 5 * Math.sin(wave + .4)])
      .rotate(r + lean).scale(sx, sy);
    const at = (u: number, v: number) => new DOMPoint(box.x + u * box.width, box.y + v * box.height);
    if (filled) {
      ctx.setTransform(base.multiply(place));
      ctx.fillStyle = gradient(ctx, at(.1, .2), at(.9, .75), body);
      ctx.fill(shape);
    }
    const line = new Path2D();
    line.addPath(shape, place);
    ctx.setTransform(base);
    ctx.strokeStyle = gradient(ctx, place.transformPoint(at(.02, 0)), place.transformPoint(at(.94, .91)), inks);
    ctx.lineWidth = width * k * .92 / zoom;
    ctx.stroke(line);
  }
  ctx.restore();
}

/** One of the line drawings, softly in motion. Decoration only: never put it behind text. */
export function LineDrawing({ name, card = false, whole = false, inks, className }: {
  name: LineDrawingName;
  card?: boolean;
  /** With room around the figure, so that no line is cut off while it sways. */
  whole?: boolean;
  /** The colours along a line, in place of silver. */
  inks?: Stops;
  className?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const moving = useMovingBackgrounds();
  const worn = useRef(inks);
  const redraw = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas || typeof CanvasRenderingContext2D === "undefined") return;
    const drawing = drawingOf(name);
    if (!drawing) return;
    const lines = moveLines(canvas, (time, sway) => paint(canvas, drawing, time, sway, worn.current ?? metal, whole), {
      moving, card: card ? canvas.closest("a, button") : null,
    });
    redraw.current = lines.redraw;
    return lines.stop;
  }, [name, card, whole, moving]);
  useLayoutEffect(() => { worn.current = inks; redraw.current?.(); }, [inks]);
  return <canvas ref={ref} key={name} className={cn("lens-line-drawing", className)} aria-hidden="true" />;
}
