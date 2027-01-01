import type { Inks } from "./FilmSheet";
import { between } from "./easing";

type Point = readonly [number, number];
/** What every shape needs: the canvas, its colours, how much one pixel is, and the size of the letters. */
export type Pen = Readonly<{ g: CanvasRenderingContext2D; inks: Inks; px: number; letters: number; font: string }>;

export function stroke({ g, px }: Pen, colour: string, alpha: number, width = 1) {
  g.globalAlpha = Math.max(0, Math.min(1, alpha)); g.strokeStyle = colour; g.lineWidth = px * width; g.stroke();
}
export function fill({ g }: Pen, colour: string, alpha: number) {
  g.globalAlpha = Math.max(0, Math.min(1, alpha)); g.fillStyle = colour; g.fill();
}
export function write({ g, font }: Pen, text: string, x: number, y: number, look: { size: number; colour: string; alpha?: number; weight?: number; align?: CanvasTextAlign; base?: CanvasTextBaseline }) {
  g.font = `${look.weight ?? 560} ${look.size}px ${font}`; g.textAlign = look.align ?? "center"; g.textBaseline = look.base ?? "top";
  g.globalAlpha = Math.max(0, Math.min(1, look.alpha ?? 1)); g.fillStyle = look.colour; g.fillText(text, x, y);
}
export function outline(g: CanvasRenderingContext2D, points: readonly Point[]) {
  g.beginPath(); points.forEach(([x, y], at) => (at ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath();
}
export function polygon(g: CanvasRenderingContext2D, x: number, y: number, reach: number, sides: number, turn: number, wide = 1) {
  outline(g, Array.from({ length: sides }, (_, side): Point => { const angle = turn + side * Math.PI * 2 / sides; return [x + Math.cos(angle) * reach * wide, y + Math.sin(angle) * reach]; }));
}

export type Somebody = Readonly<{ x: number; y: number; sides: number; reach: number; name: string; wide?: number; tone: "yours" | "agent" | "outside" }>;
/** Somebody who sends or receives: rings of a figure of their own, and the name below. */
export function somebody(pen: Pen, one: Somebody, { alpha = 1, turn = 0, bad = false }) {
  if (alpha < .01) return;
  const { g, inks, letters } = pen, { x, y, sides, reach, wide = 1 } = one;
  for (let ring = 0; ring < 13; ring += 1) {
    const out = ring / 12, last = ring === 12;
    polygon(g, x, y, reach * (.22 + .78 * out), sides, -Math.PI / 2 + (sides === 4 ? Math.PI / 4 : 0) + turn * (1 - out) * 1.4 + (1 - out) * .35, wide);
    if (last) fill(pen, bad ? inks.badGround : inks.ground, alpha * .55);
    stroke(pen, bad ? inks.bad : inks[one.tone], alpha * (bad ? .2 + .6 * out : last ? .9 : .16 + .4 * Math.abs(Math.sin(ring * .8 + turn * 2))), last ? 1.5 : .9);
  }
  write(pen, one.name, x, y + reach + letters * .65, { size: letters, colour: bad ? inks.badWord : inks.ink, alpha: alpha * .92 });
}

/** A way between two: fine strands beside each other. `pull` draws their middle towards a point. */
export function rope(pen: Pen, [ax, ay]: Point, [bx, by]: Point, { alpha = 1, spread = 9, middle = null as Point | null, pull = 0 }) {
  if (alpha < .01) return;
  const long = Math.hypot(bx - ax, by - ay) || 1, across = -(by - ay) / long, along = (bx - ax) / long, mx = (ax + bx) / 2, my = (ay + by) / 2;
  const cx = between(mx, middle?.[0] ?? mx, pull * 2), cy = between(my, middle?.[1] ?? my, pull * 2);
  for (let strand = 0; strand < 9; strand += 1) {
    const off = (strand / 4 - 1) * spread * 2.1;
    pen.g.beginPath(); pen.g.moveTo(ax, ay); pen.g.quadraticCurveTo(cx + across * off, cy + along * off, bx, by);
    stroke(pen, pen.inks.line, alpha * (.14 + .34 * Math.abs(Math.sin(strand * 1.1 + 1))), .9);
  }
}

/** A word on a small plate. */
export function tag(pen: Pen, x: number, y: number, text: string, { alpha = 1, quiet = false } = {}) {
  if (alpha < .01 || !text) return;
  const { g, inks, letters, font } = pen;
  g.font = `560 ${letters}px ${font}`;
  const wide = g.measureText(text).width + letters * 1.2, high = letters * 1.85;
  g.beginPath(); g.roundRect(x - wide / 2, y - high / 2, wide, high, letters * .42);
  fill(pen, quiet ? inks.raised : inks.ink, alpha);
  write(pen, text, x, y + letters * .05, { size: letters, colour: quiet ? inks.ink : inks.ground, alpha, base: "middle" });
}

/** A parcel. Open, one sees what is inside; as an outline only its place is left. */
export function parcel(pen: Pen, x: number, y: number, size: number, { alpha = 1, inside = 0, open = 0, place = false }) {
  if (alpha < .01) return;
  const { g, inks, px } = pen, wide = Math.cos(Math.PI / 6) * size, half = size / 2, shut = 1 - open;
  const top: Point[] = [[x, y - size], [x + wide, y - half], [x, y], [x - wide, y - half]], left: Point[] = [[x - wide, y - half], [x, y], [x, y + size], [x - wide, y + half]], right: Point[] = [[x, y], [x + wide, y - half], [x + wide, y + half], [x, y + size]];
  if (place) {
    g.setLineDash([px * 4, px * 4]);
    for (const side of [top, left, right]) { outline(g, side); stroke(pen, inks.line, .6 * alpha); }
    g.setLineDash([]);
    return;
  }
  for (const [side, colour] of [[left, inks.shade], [right, inks.side], [top, inks.top]] as const) {
    outline(g, side);
    fill(pen, colour, alpha * (side === top ? .96 * shut + .04 : .35 + .63 * shut));
    stroke(pen, inks.ink, alpha * .9, 1.3);
    for (let line = 1; line < 6; line += 1) {
      const k = line / 6;
      g.beginPath(); g.moveTo(between(side[0][0], side[3][0], k), between(side[0][1], side[3][1], k)); g.lineTo(between(side[1][0], side[2][0], k), between(side[1][1], side[2][1], k));
      stroke(pen, inks.line, alpha * .15 * shut, .8);
    }
  }
  if (inside && open > .02) for (let ring = 0; ring < 7; ring += 1) { polygon(g, x, y, size * (.14 + .055 * ring), inside, -Math.PI / 2 + ring * .1); stroke(pen, inks.ink, alpha * open * (.35 + .1 * ring), 1.1); }
}
