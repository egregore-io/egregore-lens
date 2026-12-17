// T-1765: the leader line from a docked note to its spot on the board (docked-notes-v1, variant A).
// Pure geometry so it can be tested without a layout engine. Every rect is in viewport pixels;
// the result is in the overlay's own coordinates (its origin is `origin`).

export type Box = { left: number; top: number; width: number; height: number };

export type LeaderGeometry = {
  /** The card end (left edge of the card, 16 px down, as the mock-up draws it). */
  ax: number;
  ay: number;
  /** Where the line ends: the pin, or the edge cue when the spot is off-screen. */
  ex: number;
  ey: number;
  /** The SVG path. */
  d: string;
  /** The spot is outside the visible part of the stage. */
  off: boolean;
  /** Which way the spot lies when it is off-screen. */
  dir: "up" | "down" | "left" | "right" | null;
};

const clamp = (value: number, min: number, max: number) => (min > max ? (min + max) / 2 : Math.min(max, Math.max(min, value)));

/** The intersection of two boxes (zero-sized when they do not overlap). */
export function intersect(a: Box, b: Box): Box {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.left + a.width, b.left + b.width);
  const bottom = Math.min(a.top + a.height, b.top + b.height);
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/**
 * The line from `anchor` (a docked card, peek card or rail chip) to `point` (the pin) inside
 * `visible` (the stage, less any panel lying over it, clipped to the board's frame).
 */
export function leaderGeometry(input: {
  origin: { left: number; top: number };
  anchor: Box;
  point: { x: number; y: number };
  visible: Box;
  /** The anchor is a small chip: the line leaves from its middle. */
  chip?: boolean;
}): LeaderGeometry {
  const { origin, anchor, point, visible } = input;
  const ax = anchor.left - origin.left;
  const ay = (input.chip ? anchor.top + anchor.height / 2 : anchor.top + Math.min(16, anchor.height / 2)) - origin.top;
  const px = point.x - origin.left;
  const py = point.y - origin.top;
  const v = { left: visible.left - origin.left, top: visible.top - origin.top, right: visible.left + visible.width - origin.left, bottom: visible.top + visible.height - origin.top };
  const inset = 8;
  const above = py < v.top + inset;
  const below = py > v.bottom - inset;
  const leftOf = px < v.left + inset;
  const rightOf = px > v.right - inset;
  const off = above || below || leftOf || rightOf || visible.width <= 0 || visible.height <= 0;
  let ex = px;
  let ey = py;
  let dir: LeaderGeometry["dir"] = null;
  if (off) {
    // The cue sits on the nearest edge, inside the stage, never on the spot itself.
    ex = clamp(px, v.left + 170, v.right - 170);
    ey = clamp(py, v.top + 46, v.bottom - 72);
    dir = below ? "down" : above ? "up" : rightOf ? "right" : "left";
  }
  const dx = Math.max(50, (ax - ex) * 0.42);
  const d = `M${r(ax)} ${r(ay)} C${r(ax - dx)} ${r(ay)}, ${r(ex + dx)} ${r(ey)}, ${r(ex)} ${r(ey)}`;
  return { ax, ay, ex, ey, d, off, dir };
}

const r = (n: number) => Math.round(n * 10) / 10;

/** The centre of a box. */
export const centre = (b: Box) => ({ x: b.left + b.width / 2, y: b.top + b.height / 2 });

/** A DOMRect as a Box. */
export const boxOf = (el: Element): Box => {
  const rect = el.getBoundingClientRect();
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
};
