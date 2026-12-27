import type { LineSheet } from "@/ui/design/primitives";
import type { GateKind } from "./changesStore";

/** One stage on the rings, from the outermost one inwards. */
export type RingStage = Readonly<{ id: string; kind: GateKind; count: number }>;
/** Where one ring runs. Its points lie at `x - cos(turn) * across` and `y - sin(turn) * up`. */
export type Ring = Readonly<{ id: string; kind: GateKind; count: number; x: number; y: number; across: number; up: number }>;
export type RingsSize = "wide" | "middle" | "small";

/** The room the names of the stages take below the rings. */
const NAMES = 48;
const LAY = {
  wide: { x: .965, outer: .445, inner: .085, up: 1.02, face: 30, most: 1.62 },
  middle: { x: .965, outer: .445, inner: .085, up: 1.02, face: 21, most: 1.62 },
  small: { x: .9, outer: .78, inner: .15, up: 1, face: 24, most: 1.4 },
} as const;
/** Lines end a little inside the reach of their ring. */
const REACH = .94;

export const ringsSizeOf = (width: number): RingsSize => (width < 620 ? "small" : width < 900 ? "middle" : "wide");
export const faceSizeOf = (size: RingsSize) => LAY[size].face;

/** The nearer to the middle, the nearer to being released. */
export function placeRings(stages: readonly RingStage[], width: number, height: number, size: RingsSize): readonly Ring[] {
  const { x, outer, inner, up } = LAY[size];
  const step = stages.length > 1 ? (outer - inner) / (stages.length - 1) : 0;
  return stages.map(({ id, kind, count }, n) => {
    const across = (outer - step * n) * width * REACH;
    return { id, kind, count, x: x * width, y: height - NAMES, across, up: across * up };
  });
}

/** A few stay on each ring. The number beside its name counts them all, and the list shows them. */
export const FACES_SHOWN = 3;

/** The places of the faces on one ring, as many as stand side by side without touching. */
export function placeFaces(ring: Ring, size: RingsSize, width: number): readonly Readonly<{ left: number; top: number }>[] {
  const { face, most } = LAY[size];
  const turnAt = (rise: number) => Math.asin(Math.min(1, Math.max(0, rise) / ring.up));
  const highest = ring.y - face - 4;
  // Neither over the upper edge of the card nor over the right one.
  const right = Math.acos(Math.min(1, Math.max(0, (ring.x - width + face) / ring.across)));
  const to = Math.min(right, highest < ring.up ? turnAt(highest) : most);
  const from = Math.min(to, Math.max(.2, turnAt(face * 1.2)));
  const room = Math.max(1, Math.floor(((to - from) * Math.min(ring.across, ring.up)) / (face + 8)) + 1);
  const shown = Math.min(ring.count, room, FACES_SHOWN);
  return Array.from({ length: shown }, (_, n) => {
    const turn = shown === 1 ? from + (to - from) * .55 : from + ((to - from) * n) / (shown - 1);
    return { left: ring.x - Math.cos(turn) * ring.across, top: ring.y - Math.sin(turn) * ring.up };
  });
}

const smooth = (f: number) => f * f * (3 - 2 * f);

export function drawRings({ ctx, time }: LineSheet, rings: readonly Ring[], open: string | null, size: RingsSize, inkOf: (kind: GateKind) => string) {
  ctx.lineWidth = .8;
  rings.forEach((ring, n) => {
    const some = ring.count > 0, chosen = ring.id === open;
    const lines = some ? 13 : 5;
    const broad = (some ? (size === "wide" ? 34 : 20) : 8) * (chosen ? 1.25 : 1);
    ctx.strokeStyle = inkOf(ring.kind);
    for (let line = 0; line < lines; line++) {
      const v = line / (lines - 1) - .5;
      ctx.globalAlpha = Math.min(1, (some ? .2 + .4 * (v + .5) : .16) * (chosen ? 1.6 : .6));
      ctx.beginPath();
      for (let i = 0; i <= 90; i++) {
        const f = i / 90, turn = Math.PI * f * .62;
        const off = v * broad * (.35 + .65 * Math.abs(Math.sin(f * Math.PI * 2.5 + time * .1 + n)));
        ctx.lineTo(ring.x - Math.cos(turn) * (ring.across + off), ring.y - Math.sin(turn) * (ring.up + off));
      }
      ctx.stroke();
    }
  });
}

export type BranchesDrawing = "gathering" | "fading" | "opening";

/** Loose lines that find together, lines that end one after the other, lines that go on. */
export function drawBranches({ ctx, width, height, time, ink }: LineSheet, name: BranchesDrawing) {
  const lines = 30;
  ctx.lineWidth = .8;
  ctx.strokeStyle = ink;
  for (let line = 0; line < lines; line++) {
    const v = line / (lines - 1) - .5;
    const end = name === "fading" ? width * (.24 + .76 * Math.abs(Math.sin(line * 2.4))) : width;
    ctx.globalAlpha = (.1 + .36 * (v + .5) ** 1.4) * (name === "fading" ? .7 : 1);
    ctx.beginPath();
    for (let x = 0; x <= end + 4; x += 5) {
      const f = Math.min(1, x / width);
      const open = name === "gathering" ? 1 - smooth(f) * .93 : name === "opening" ? .07 + smooth(f) * .93 : .62;
      ctx.lineTo(x, height * .73 + v * height * .86 * open * (.7 + .3 * Math.cos(f * 3.4 + v * 2 - time * .12)) + Math.sin(f * 4 + v * 2) * 5);
    }
    ctx.stroke();
  }
}
