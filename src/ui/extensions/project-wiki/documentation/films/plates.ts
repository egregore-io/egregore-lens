import type { Sheet } from "./FilmSheet";
import { fill, outline, stroke, write, type Pen } from "./shapes";

/** A plate of Nexus: its page, the level it lies on, where, and what it stands for. */
export type Plate = Readonly<{ page: string; name: string; says: string; level: number; x: number; z: number; size?: readonly [number, number]; tone?: "yours" | "agent" | "outside" | "check" | "plugin" | "kept" }>;
export const PLATES: readonly Plate[] = [
  { page: "sdk", name: "Your programs", says: "Scripts, watchers, apps", level: 0, x: -1.25, z: 0, tone: "yours" },
  { page: "harness", name: "Agent programs", says: "claude, codex, agy, opencode", level: 0, x: 0, z: 0, tone: "agent" },
  { page: "links", name: "Other computers", says: "Linked Nexus, phones", level: 0, x: 1.3, z: 0, tone: "outside" },
  { page: "identity", name: "Identity", says: "Everybody passes here", level: 1, x: 0, z: 0, size: [1.35, .72], tone: "check" },
  { page: "daemon", name: "The daemon", says: "One program, in the middle", level: 2, x: 0, z: 0, size: [1.75, .95] },
  { page: "life", name: "Messages", says: "Agent to agent, with hooks", level: 3, x: -1.45, z: 0 },
  { page: "transport", name: "Transport", says: "Anything to anyone", level: 3, x: 0, z: 0 },
  { page: "plugins", name: "Plugins", says: "Proxy, accounts, recorder, tools", level: 3, x: 1.45, z: 0, tone: "plugin" },
  { page: "data", name: "Data", says: "What stays", level: 4, x: 0, z: 0, size: [1.1, .6], tone: "kept" },
];
export const FIRST_PLATE = "daemon";
const WAYS = [["sdk", "identity"], ["harness", "identity"], ["links", "identity"], ["identity", "daemon"], ["daemon", "life"], ["daemon", "transport"], ["daemon", "plugins"], ["daemon", "data"]] as const;
const LEVELS = 4, THICK = .075, sizeOf = (plate: Plate) => plate.size ?? [.56, .6] as const, plateOf = (page: string) => PLATES.find(plate => plate.page === page)!;

type Point = readonly [number, number];
/** `turn` in radians, `open` from 0 to 1, and how far each plate is lifted. */
export type Pose = Readonly<Record<string, number>>;
export const POSE: Pose = { turn: -.62, open: .05, ...Object.fromEntries(PLATES.map(({ page }) => [`lift ${page}`, page === FIRST_PLATE ? 1 : 0])) };

/** From which width on the words stand beside the plates. The same number is in films.css. */
const BESIDE = 980;
/** Draws all plates, and says where each one lies, so that a press can find it. */
export function drawPlates({ g, width, height, inks, font, em }: Sheet, pose: Pose, chosen: string, over: string | null, keyed: boolean): ReadonlyMap<string, readonly Point[]> {
  const beside = width > BESIDE, left = beside ? 340 : 0, right = beside ? 330 : 0, { turn, open } = pose, cos = Math.cos(turn), sin = Math.sin(turn);
  const scale = Math.min((width - left - right) / (beside ? 4.5 : 4.3), height / (2.75 + open * 2.75)), middle = left + (width - left - right) / 2;
  const pen: Pen = { g, inks, font, px: 1, letters: em * (beside ? .906 : .75) };
  const spot = (x: number, y: number, z: number): Point => [middle + (x * cos - z * sin) * scale, height * .55 + (x * sin + z * cos) * scale * .46 - y * scale];
  const heightOf = (plate: Plate) => (LEVELS / 2 - plate.level) * (.17 + open * .72) + pose[`lift ${plate.page}`] * .16;
  const lies = new Map<string, readonly Point[]>();

  const ways = (level: number) => {
    for (const [from, to] of WAYS) {
      const upper = plateOf(from), lower = plateOf(to), on = from === chosen || to === chosen, many = on ? 7 : 4;
      if (upper.level !== level) continue;
      const reach = sizeOf(lower)[0] * .8, end = Math.max(lower.x - reach, Math.min(lower.x + reach, upper.x * .8 + lower.x * .2));
      for (let strand = 0; strand < many; strand += 1) {
        const off = (strand - (many - 1) / 2) * .045;
        g.beginPath(); g.moveTo(...spot(upper.x + off, heightOf(upper), upper.z + .2)); g.lineTo(...spot(end + off, heightOf(lower) + THICK, lower.z + .2));
        stroke(pen, inks.line, on ? .62 : .17, .75);
      }
    }
  };
  const lay = (plate: Plate) => {
    const { x, z, page, level } = plate, [w, d] = sizeOf(plate), y = heightOf(plate), on = page === chosen, hot = page === over, ink = plate.tone ? inks[plate.tone] : inks.line;
    const corners = [[x - w, z - d], [x + w, z - d], [x + w, z + d], [x - w, z + d]] as const, top = corners.map(([cx, cz]) => spot(cx, y + THICK, cz)), low = corners.map(([cx, cz]) => spot(cx, y, cz));
    lies.set(page, top);
    for (let side = 0; side < 4; side += 1) {
      const next = (side + 1) % 4, face = [top[side], top[next], low[next], low[side]];
      // Only the sides that look this way.
      if ((face[1][0] - face[0][0]) * (face[2][1] - face[0][1]) - (face[1][1] - face[0][1]) * (face[2][0] - face[0][0]) > 0) continue;
      outline(g, face); fill(pen, side % 2 ? inks.side : inks.shade, .98); stroke(pen, inks.line, .2, .75);
    }
    outline(g, top);
    const light = g.createLinearGradient(...top[0], ...top[2]);
    light.addColorStop(0, on ? inks.top : inks.side);
    light.addColorStop(1, inks.ground);
    g.globalAlpha = 1; g.fillStyle = light; g.fill();
    // Every level has a figure of its own engraved.
    const lines = page === FIRST_PLATE ? 46 : 26;
    for (let line = 0; line < lines; line += 1) {
      const f = line / (lines - 1);
      g.beginPath();
      for (let step = 0; step <= 30; step += 1) { const [px, pz] = engraved(level, page === "plugins" ? 5 : 8, f, step / 30), [sx, sy] = spot(x + px * w, y + THICK, z + pz * d); if (step) g.lineTo(sx, sy); else g.moveTo(sx, sy); }
      stroke(pen, ink, (plate.tone ? .2 : .05) + (on ? .5 : hot || plate.tone ? .46 : .2) * Math.abs(Math.sin(f * Math.PI * 1.1 + turn)), .75);
    }
    // Whoever goes from plate to plate with the keyboard sees where they are.
    outline(g, top);
    if (hot && keyed) stroke(pen, inks.ink, 1, 3);
    else stroke(pen, ink === inks.line ? inks.ink : ink, on ? .95 : hot ? .85 : .45, on ? 1.4 : hot ? 1.3 : 1);
  };
  const name = (plate: Plate) => {
    const on = plate.page === chosen, [w, d] = sizeOf(plate), aside = on && plate.page === FIRST_PLATE ? .62 : 0, [x, y] = spot(plate.x - w * aside, heightOf(plate) + THICK, plate.z + d * aside), { letters } = pen;
    g.font = `560 ${letters}px ${font}`;
    const wide = g.measureText(plate.name).width + letters, high = letters * 1.65;
    g.globalAlpha = .84; g.fillStyle = inks.ground; g.fillRect(x - wide / 2, y - high / 2, wide, high);
    write(pen, plate.name, x, y + letters * .04, { size: letters, colour: inks.ink, alpha: on ? 1 : .88, base: "middle" });
  };
  for (let level = LEVELS; level >= 0; level -= 1) {
    ways(level);
    const here = PLATES.filter(plate => plate.level === level).sort((a, b) => (a.x - b.x) * sin);
    here.forEach(lay);
    here.forEach(name);
  }
  // The name of the chosen one is never covered.
  name(plateOf(chosen));
  g.globalAlpha = 1;
  return lies;
}

function engraved(level: number, sides: number, f: number, u: number): Point {
  let x = u * 2 - 1, z = 0;
  if (level === 0) z = (f * 2 - 1) * .92 * Math.cos(u * Math.PI * .92 + f * .4);
  else if (level === 1) z = (f * 2 - 1) * (.18 + .78 * Math.sin(Math.PI * u) ** 1.3);
  else if (level === 2) { const reach = .14 + f * .84, angle = u * Math.PI * 2, square = 1 / Math.max(Math.abs(Math.cos(angle)), Math.abs(Math.sin(angle))), far = reach * (reach * square + 1 - reach) * .96; x = Math.cos(angle + f * .5) * far; z = Math.sin(angle + f * .5) * far; }
  else if (level === 3) { const angle = Math.round(u * sides) / sides * Math.PI * 2 + f * .9; x = Math.cos(angle) * (1 - f) * .95; z = Math.sin(angle) * (1 - f) * .95; }
  else { x *= .94; z = (f * 2 - 1) * .92 + Math.sin(u * Math.PI * 2) * .03; }
  return [Math.max(-1, Math.min(1, x)), Math.max(-1, Math.min(1, z))];
}

/** The plate under a point. The upper ones lie over the lower ones. */
export function plateAt(lies: ReadonlyMap<string, readonly Point[]>, x: number, y: number): string | null {
  const inside = (corners: readonly Point[]) => corners.reduce((is, [ax, ay], at) => { const [bx, by] = corners[(at + 3) % 4]; return (ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax ? !is : is; }, false);
  return PLATES.find(({ page }) => { const corners = lies.get(page); return corners && inside(corners); })?.page ?? null;
}
