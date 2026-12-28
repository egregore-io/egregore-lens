/**
 * The canvas of a design run as a flow chart. A direction is a frame around its versions; a round
 * line joins every version to the one it grew from. Versions flow like a river, to the right and
 * then back to the left, and so do the frames, which keeps every line short.
 *
 * Everything scales together, so zooming is one factor. No DOM: the view only draws the result.
 */
export type FlowDirection = { id: string; revisions: string[] };
export type FlowTile = { revision: string; direction: string; col: number; row: number; x: number; y: number };
export type FlowFrame = { direction: string; x: number; y: number; width: number; height: number };
export type FlowWire = { from: string; to: string; d: string; tip: { x: number; y: number; turn: number } };
export type FlowMoves = Record<string, { x: number; y: number }>;
export type FlowLayout = {
  /** Stage pixels per unit of the flow. */
  unit: number;
  tileWidth: number;
  tileHeight: number;
  originX: number;
  originY: number;
  tiles: FlowTile[];
  frames: FlowFrame[];
  wires: FlowWire[];
  /** Tile width over the board's natural width. */
  scale: number;
};

type Side = "r" | "l" | "b" | "t";
type Frame = { id: string; revisions: string[]; cols: number; w: number; h: number; x: number; y: number; mirrored: boolean };

const TILE = 270;
const GAP_X = 64;
const GAP_Y = 78;
/** The label below a tile, inside GAP_Y. */
const LABEL = 30;
const PAD = 42;
/** The middle of the free lane below a row's labels. */
const LANE = 24;
const FRAME_GAP = 128;
const STACK_GAP = 150;
const ROW_GAP = 210;
/** The name above a frame. */
const TITLE = 44;
/** Room for the path and the frame names at the top of the stage, in pixels. */
const TOP = 64;
/** A run of a few versions is not blown up beyond this tile width. */
const MAX_TILE = 514;

const NORMAL: Record<Side, [number, number]> = { r: [1, 0], l: [-1, 0], b: [0, 1], t: [0, -1] };
const TURN: Record<Side, number> = { l: 0, r: 180, t: 90, b: -90 };

export function flowColumns(count: number): number {
  return count <= 3 ? Math.max(1, count) : Math.min(4, Math.ceil(Math.sqrt(count)));
}

/** Directions in the order they grew: those from the same direction share a step. */
function growthSteps(directions: FlowDirection[], parents: Record<string, string | null>): string[][] {
  const owner = new Map(directions.flatMap((d) => d.revisions.map((r) => [r, d.id] as const)));
  const source = new Map(directions.map((d) => {
    const from = d.revisions.map((r) => parents[r]).map((p) => (p ? owner.get(p) : undefined)).find((o) => o && o !== d.id);
    return [d.id, from ?? null] as const;
  }));
  const steps: string[][] = [];
  const placed = new Set<string>();
  const grow = (root: string) => {
    let level = [root];
    while (level.length) {
      for (const id of level) placed.add(id);
      steps.push(level);
      const parentsOfNext = new Set(level);
      level = directions.map((d) => d.id).filter((id) => !placed.has(id) && parentsOfNext.has(source.get(id) ?? ""));
    }
  };
  for (const d of directions) if (!source.get(d.id)) grow(d.id);
  // A loop has no root; its directions still show, in their own order.
  for (const d of directions) if (!placed.has(d.id)) grow(d.id);
  return steps;
}

function place(frames: Map<string, Frame>, steps: string[][], full: number) {
  const rows: { ids: string[]; x: number; w: number; h: number }[][] = [[]];
  let at = 0;
  for (const ids of steps) {
    const own = ids.map((id) => frames.get(id)!);
    const w = Math.max(...own.map((f) => f.w));
    const h = own.reduce((sum, f) => sum + f.h + STACK_GAP, -STACK_GAP);
    if (at && at + w > full) {
      rows.push([]);
      at = 0;
    }
    rows.at(-1)!.push({ ids, x: at, w, h });
    at += w + FRAME_GAP;
  }
  const width = Math.max(0, ...rows.map((row) => (row.at(-1) ? row.at(-1)!.x + row.at(-1)!.w : 0)));
  let top = TITLE;
  rows.forEach((row) => {
    const height = Math.max(0, ...row.map((cell) => cell.h));
    for (const cell of row) {
      let y = top + (height - cell.h) / 2;
      for (const id of cell.ids) {
        const frame = frames.get(id)!;
        frame.mirrored = false;
        frame.x = cell.x;
        frame.y = y;
        y += frame.h + STACK_GAP;
      }
    }
    top += height + ROW_GAP;
  });
  return { width, height: Math.max(0, top - ROW_GAP) };
}

function cellOf(frame: Frame, index: number) {
  const row = Math.floor(index / frame.cols);
  const n = index % frame.cols;
  return { row, col: (row % 2 === 1) !== frame.mirrored ? frame.cols - 1 - n : n };
}

export function flowLayout(input: {
  directions: FlowDirection[];
  parents: Record<string, string | null>;
  width: number;
  height: number;
  board: { width: number; height: number };
  compact: boolean;
  /** 1 shows the whole flow. */
  zoom: number;
  /** How far the person moved a direction from its place, in the flow's own units. */
  moved?: FlowMoves;
}): FlowLayout {
  const { width, height, board, zoom } = input;
  const tall = TILE * (board.height / board.width);
  const directions = input.directions.filter((d) => d.revisions.length > 0);
  const frames = new Map<string, Frame>(directions.map((d) => {
    const cols = flowColumns(d.revisions.length);
    const rows = Math.ceil(d.revisions.length / cols);
    return [d.id, {
      id: d.id, revisions: d.revisions, cols, x: 0, y: 0, mirrored: false,
      w: PAD * 2 + cols * TILE + (cols - 1) * GAP_X,
      h: PAD * 2 + rows * (tall + LABEL) + (rows - 1) * (GAP_Y - LABEL),
    }] as const;
  }));
  const steps = growthSteps(directions, input.parents);
  const roomX = Math.max(120, width - 48);
  const roomY = Math.max(120, height - TOP - (input.compact ? 100 : 76));
  const fits = (size: { width: number; height: number }) =>
    Math.min(MAX_TILE / TILE, roomX / Math.max(1, size.width), roomY / Math.max(1, size.height));
  // Choose row breaks from the run's own structure so opening a drawer or
  // folding a rail scales the canvas without rearranging or reversing boards.
  const canonicalX = input.compact ? 560 : 1800;
  const canonicalY = input.compact ? 760 : 900;
  const canonicalFits = (size: { width: number; height: number }) =>
    Math.min(MAX_TILE / TILE, canonicalX / Math.max(1, size.width), canonicalY / Math.max(1, size.height));
  let chosenFull = Infinity;
  if (steps.length > 2 || input.compact) {
    const lengths = [...new Set(steps.map((_, i) => steps.slice(0, i + 1)
      .reduce((sum, ids) => sum + Math.max(...ids.map((id) => frames.get(id)!.w)) + FRAME_GAP, 0)))];
    let bestCanonical = 0;
    for (const full of [...lengths, Infinity]) {
      const score = canonicalFits(place(frames, steps, full));
      if (score > bestCanonical + 1e-6) {
        bestCanonical = score;
        chosenFull = full;
      }
    }
  }
  const size = place(frames, steps, chosenFull);
  const fit = fits(size);
  const k = (fit || 1) * zoom;
  for (const frame of frames.values()) {
    const by = input.moved?.[frame.id];
    frame.x += by?.x ?? 0;
    frame.y += by?.y ?? 0;
  }

  const where = new Map<string, { x: number; y: number; col: number; row: number; index: number; frame: Frame }>();
  for (const frame of frames.values()) {
    frame.revisions.forEach((revision, index) => {
      const { col, row } = cellOf(frame, index);
      where.set(revision, {
        col, row, index, frame,
        x: frame.x + PAD + col * (TILE + GAP_X),
        y: frame.y + PAD + row * (tall + GAP_Y),
      });
    });
  }

  const port = (p: { x: number; y: number }, side: Side): [number, number] =>
    side === "r" ? [p.x + TILE, p.y + tall / 2]
      : side === "l" ? [p.x, p.y + tall / 2]
        : side === "b" ? [p.x + TILE / 2, p.y + tall + LABEL]
          : [p.x + TILE / 2, p.y];
  const wires: FlowWire[] = [];
  for (const [to, q] of where) {
    const from = input.parents[to];
    const p = from ? where.get(from) : undefined;
    if (!from || !p || from === to) continue;
    const dx = q.x - p.x;
    const dy = q.y - p.y;
    let out: Side;
    let into: Side;
    let pullOut: number | null = null;
    let pullIn: number | null = null;
    if (p.frame === q.frame && p.row === q.row) {
      [out, into] = dx > 0 ? ["r", "l"] : ["l", "r"];
      pullOut = pullIn = Math.abs(p.col - q.col) === 1 ? GAP_X * 0.4 : null;
    } else if (p.frame === q.frame) {
      // The bend at the end of a row. A line past other versions takes the opposite side.
      const next = Math.abs(p.row - q.row) === 1;
      const right = next && (p.frame.cols > 1 ? p.col === p.frame.cols - 1 : !p.frame.mirrored);
      out = into = right ? "r" : "l";
      pullOut = pullIn = next ? 58 : 72;
    } else {
      const right = dx > 0;
      // A side is free when no version of the same row stands on it.
      const free = (at: typeof p, side: 1 | -1) =>
        !at.frame.revisions.some((_, index) => {
          const cell = cellOf(at.frame, index);
          return cell.row === at.row && (cell.col - at.col) * side > 0;
        });
      const open = free(p, right ? 1 : -1) && free(q, right ? -1 : 1);
      const sideways = Math.abs(dx) > TILE && (open || Math.abs(dx) >= Math.abs(dy));
      const leave = right ? "r" : "l";
      const enter = right ? "l" : "r";
      out = sideways && free(p, right ? 1 : -1) ? leave : dy >= 0 || sideways ? "b" : "t";
      into = Math.abs(dx) > TILE && free(q, right ? -1 : 1) ? enter : dy >= 0 ? "t" : "b";
      if (into === "t" || into === "b") pullOut = pullIn = Math.max(70, Math.min(260, Math.abs(dy) * 0.4));
    }
    const a = port(p, out);
    const b = port(q, into);
    const n = (value: number) => Math.round(value * k * 10) / 10;
    const curve = (one: [number, number], two: [number, number], end: [number, number]) =>
      `C${n(one[0])} ${n(one[1])} ${n(two[0])} ${n(two[1])} ${n(end[0])} ${n(end[1])}`;
    const [u, v] = [NORMAL[out], NORMAL[into]];
    // Out below or above, and not straight on: the line first runs in the lane beside the row to the
    // edge of the frame, so it never crosses the versions standing there.
    const beyond = (out === "b" || out === "t") && p.frame !== q.frame && (into === "l" || into === "r"
      || p.frame.revisions.some((_, index) => {
        const cell = cellOf(p.frame, index);
        const pastRow = out === "b" ? cell.row > p.row : cell.row < p.row;
        return pastRow && (cell.col === p.col || (cell.col - p.col) * dx >= 0);
      }));
    let d = `M${n(a[0])} ${n(a[1])}`;
    if (beyond) {
      const side = dx >= 0 ? 1 : -1;
      const lane = a[1] + u[1] * LANE;
      const edge = side > 0 ? p.frame.x + p.frame.w : p.frame.x;
      const turn = (edge - a[0]) * 0.35;
      const onward = Math.max(48, Math.min(200, (b[0] - edge) * side * 0.5));
      const pull = into === "l" || into === "r" ? onward : Math.max(70, Math.min(200, Math.abs(b[1] - lane) * 0.4));
      d += curve([a[0], lane], [a[0] + turn, lane], [edge, lane]);
      d += curve([edge + side * onward, lane], [b[0] + v[0] * pull, b[1] + v[1] * pull], b);
    } else {
      const reach = Math.max(26, Math.min(Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.5, 340));
      const one = pullOut ?? reach;
      const two = pullIn ?? reach;
      d += curve([a[0] + u[0] * one, a[1] + u[1] * one], [b[0] + v[0] * two, b[1] + v[1] * two], b);
    }
    wires.push({
      from, to, d,
      tip: { x: n(b[0]), y: n(b[1]), turn: TURN[into] },
    });
  }

  const tileWidth = TILE * k;
  return {
    unit: k,
    tileWidth,
    tileHeight: tall * k,
    // At rest the whole flow stands in the middle; zooming keeps this corner and moves the camera.
    originX: (width - size.width * fit) / 2,
    originY: Math.max(TOP, (height - (input.compact ? 90 : 60) - size.height * fit) / 2),
    tiles: [...where].map(([revision, p]) => ({ revision, direction: p.frame.id, col: p.col, row: p.row, x: p.x * k, y: p.y * k })),
    frames: [...frames.values()].map((f) => ({ direction: f.id, x: f.x * k, y: f.y * k, width: f.w * k, height: f.h * k })),
    wires,
    scale: tileWidth / board.width,
  };
}

/** The camera that keeps the point of the flow under `point` (stage pixels) in place while zooming. */
export function flowZoomCamera(
  before: Pick<FlowLayout, "tileWidth" | "originX" | "originY">,
  after: Pick<FlowLayout, "tileWidth" | "originX" | "originY">,
  camera: { dx: number; dy: number },
  point: { x: number; y: number },
): { dx: number; dy: number } {
  const ratio = after.tileWidth / before.tileWidth;
  return {
    dx: point.x - after.originX - (point.x - before.originX - camera.dx) * ratio,
    dy: point.y - after.originY - (point.y - before.originY - camera.dy) * ratio,
  };
}

/** A version and all it grew from, back to the first. */
export function lineage(revision: string, parents: Record<string, string | null>): Set<string> {
  const line = new Set<string>();
  let at: string | null | undefined = revision;
  while (at && !line.has(at)) {
    line.add(at);
    at = parents[at];
  }
  return line;
}
