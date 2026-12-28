/** The shapes of the shared bar: numbers in, SVG paths out. Nothing here reads the page. */

export type Box = Readonly<{ x: number; y: number; w: number; h: number }>;
type Point = readonly [x: number, y: number, radius: number];

const ROUND = 10;
const near = (a: number, b: number) => Math.abs(a - b) < 0.6;
const short = (value: number) => Number(value.toFixed(2));

/** Corners in order become one closed line; each corner is rounded as far as its sides allow. */
function closed(corners: readonly Point[]): string {
  const points = corners.filter((point, index) => {
    const next = corners[(index + 1) % corners.length]!;
    return !(near(point[0], next[0]) && near(point[1], next[1]));
  });
  const parts = points.map((point, index) => {
    const before = points[(index + points.length - 1) % points.length]!;
    const after = points[(index + 1) % points.length]!;
    const come = [Math.sign(short(point[0] - before[0])), Math.sign(short(point[1] - before[1]))] as const;
    const go = [Math.sign(short(after[0] - point[0])), Math.sign(short(after[1] - point[1]))] as const;
    const radius = Math.min(
      point[2],
      (Math.abs(point[0] - before[0]) + Math.abs(point[1] - before[1])) / 2,
      (Math.abs(after[0] - point[0]) + Math.abs(after[1] - point[1])) / 2,
    );
    const [x, y] = [short(point[0]), short(point[1])];
    if (radius <= 0 || (come[0] === go[0] && come[1] === go[1])) return `L${x} ${y}`;
    return `L${short(x - come[0] * radius)} ${short(y - come[1] * radius)}Q${x} ${y} ${short(x + go[0] * radius)} ${short(y + go[1] * radius)}`;
  });
  return `${parts.join("").replace("L", "M")}Z`;
}

/** A pane and its open tab as one outline. The foot is straight, and so is the outer top corner at the window's edge. */
export function paneOutline(pane: Box, tab: Box | null, edge: { left: boolean; right: boolean }): string {
  const right = pane.x + pane.w;
  const foot = pane.y + pane.h;
  const top: Point[] = [];
  if (!tab) top.push([pane.x, pane.y, edge.left ? 0 : ROUND]);
  else {
    // A tab at the very start stands on the side of the pane: one straight line down.
    if (tab.x - pane.x < ROUND * 2) top.push([pane.x, tab.y, edge.left ? 0 : ROUND]);
    else top.push([pane.x, pane.y, edge.left ? 0 : ROUND], [tab.x, pane.y, ROUND], [tab.x, tab.y, ROUND]);
    const end = Math.min(tab.x + tab.w, right);
    top.push([end, tab.y, ROUND], [end, pane.y, ROUND]);
  }
  return closed([...top, [right, pane.y, edge.right ? 0 : ROUND], [right, foot, 0], [pane.x, foot, 0]]);
}

const LINES = 8;
const STEP = 8;

/** The engraved lines: one bundle from end to end of the bar, opening and closing as it goes. */
export function barLines(width: number, height: number): { d: string; opacity: number }[] {
  return Array.from({ length: LINES }, (_, index) => {
    const off = index - (LINES - 1) / 2;
    let d = "";
    for (let x = -STEP; x <= width + STEP; x += STEP) {
      const t = x / width;
      const open = 0.56 + 0.44 * Math.sin(Math.PI * (t * 1.7 + 0.12)) ** 2;
      const y = height / 2 + 1 + off * 4.1 * open
        + Math.sin(t * Math.PI * 2.3 + 0.5) * 5.5 + Math.sin(t * Math.PI * 1.1 + index * 0.16) * 2.4;
      d += `${d ? "L" : "M"}${x} ${y.toFixed(1)}`;
    }
    return { d, opacity: short(1 - Math.abs(off) * 0.1) };
  });
}

const QUIET = 0.22;
const EASE = 26;

/** How strong the lines are along the bar: quiet under names and buttons, coming back beside them. */
export function lineStrength(width: number, busy: readonly { from: number; to: number }[]): { at: number; strength: number }[] {
  const steps = Math.max(1, Math.min(120, Math.round(width / 10)));
  return Array.from({ length: steps + 1 }, (_, index) => {
    const x = (index / steps) * width;
    let strength = 1;
    for (const { from, to } of busy) {
      const away = x < from ? from - x : x > to ? x - to : 0;
      const t = Math.min(1, away / EASE);
      strength = Math.min(strength, QUIET + (1 - QUIET) * t * t * (3 - 2 * t));
    }
    return { at: Number((index / steps).toFixed(4)), strength: short(strength) };
  });
}
