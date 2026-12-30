import { isScreen, LOST, seatOf, type Plan, type Process, type Sheet } from "./story";

export type Tone = "out" | "back" | "bad";
/** From seat to seat. The two screens have no seat: `chat` and `term`. */
export type Link = Readonly<{ from: string; to: string; tone: Tone; runs?: boolean; soft?: boolean; dashed?: boolean }>;
const placeOfSeat = (key: string) => (key.includes(":") ? key.slice(0, key.indexOf(":")) as Process : null);

/** Every line of a story, also those a fault never reaches. */
export function linksOf(plan: Plan, sheets: readonly Sheet[], at: number, fault: string | null, missing: string | null): readonly Link[] {
  const links: Link[] = [], stops = plan.whole.map(({ id, back }) => ({ id, back, key: isScreen(id) ? "chat" : seatOf(sheets, id, back)! })), step = plan.steps[at], lost = missing ? LOST[missing] : null;
  let home = false;
  for (let index = 1; index < stops.length; index += 1) {
    const from = stops[index - 1], to = stops[index], ends = isScreen(from.id);
    if (ends && index > 1) home = true;
    // What follows the answer is only a receipt: it takes no way of its own.
    if (from.key === to.key || (home && (ends || from.id === "program" || to.id === "program"))) continue;
    if (lost && [from, to].some(stop => (lost.sheet ? placeOfSeat(stop.key) === lost.sheet : stop.id === lost.part))) continue;
    links.push({ from: from.key, to: to.key, tone: to.back ? "back" : "out", runs: index === at && !step.refused && !step.over, soft: Boolean(fault) });
  }
  const program = seatOf(sheets, "program", false);
  if (program) links.push({ from: program, to: "term", tone: "out", soft: true });
  if (step.over) links.push({ from: seatOf(sheets, plan.steps[at - 1].id, false)!, to: "chat", tone: "bad", dashed: true });
  return links;
}

export type Spot = Readonly<{ x: number; y: number; w: number; h: number }>;
export type Ground = Readonly<{
  spots: ReadonlyMap<string, Spot>; chat: Spot; term: Spot;
  /** The screens stand beside the sheets, not above them. */ wide: boolean;
  /** The parts of a sheet stand in pairs, on a phone. */ pairs?: boolean;
  /** Where the middle of the sheets is. */ middle: number;
  /** The sheet that lies flat in front. */ front: Process | null;
}>;
export type Curve = readonly [x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number];
export type Stroke = Readonly<{ tone: Tone; curve: Curve; width: number; alpha: number; dots?: boolean; dashed?: boolean; arrow?: boolean }>;

/** A longer line swings out further, but the longest do not leave the drawing. */
const swing = (long: number, part: number) => part * Math.min(long, 210) + .06 * Math.max(0, long - 210);

/** The lines as one draws them: a strong one and, close to it, fine ones that open and close. */
export function strokesOf(links: readonly Link[], ground: Ground): readonly Stroke[] {
  const { spots, chat, term, wide, pairs, middle, front } = ground, strokes: Stroke[] = [];
  const spotOf = (key: string): Spot | undefined => (key === "chat" ? { ...chat, w: 0, h: 0 } : key === "term" ? { ...term, w: 0, h: 0 } : spots.get(key));
  const arcs = links.filter(link => { const a = placeOfSeat(link.from), b = placeOfSeat(link.to); return a && b && a !== b; });
  /* Where several lines meet on one side of a part, they lie in the order they swing out in, so none crosses another. */
  const metAt = (key: string) => { const met = arcs.filter(arc => arc.from === key || arc.to === key); return met.length > 2 ? met : null; };
  const riseTo = (key: string, arc: Link) => (spots.get(arc.from === key ? arc.to : arc.from)?.y ?? 0) - (spots.get(key)?.y ?? 0);
  const shift = (key: string, link: Link) => {
    const met = metAt(key); if (!met) return 0;
    const order = [...met].sort((a, b) => { const p = riseTo(key, a), q = riseTo(key, b); return p < 0 && q < 0 ? q - p : p < 0 ? -1 : q < 0 ? 1 : q - p; });
    return (order.indexOf(link) - (met.length - 1) / 2) * Math.min(9, spots.get(key)!.h * .2);
  };
  const nested = (link: Link): number | null => {
    const key = metAt(link.from) ? link.from : link.to, met = metAt(key);
    return met && [...met].sort((a, b) => Math.abs(riseTo(key, a)) - Math.abs(riseTo(key, b))).indexOf(link);
  };
  for (const link of links) {
    const a = spotOf(link.from), b = spotOf(link.to); if (!a || !b) continue;
    const from = placeOfSeat(link.from), to = placeOfSeat(link.to), far = front !== null && from !== front && to !== front;
    const strong = far ? .2 : link.soft && !link.runs ? .42 : 1, fine = link.runs ? .62 : far ? .07 : link.soft ? .16 : .34;
    const add = (curve: Curve, main: boolean) => strokes.push({ tone: link.tone, curve, width: main ? (link.runs ? 3.4 : 1.5) : link.runs ? .9 : .8, alpha: main ? (link.runs ? 1 : strong) : fine, dots: main && link.runs, dashed: link.dashed, arrow: main });
    // In pairs a way may leave on one side and arrive on the other: then it goes straight.
    if (from && to && from !== to && !(pairs && (a.x < middle) !== (b.x < middle))) {
      const d1 = a.x < middle ? -1 : 1, d2 = b.x < middle ? -1 : 1, back = link.tone === "back", y1 = a.y + shift(link.from, link), y2 = b.y + shift(link.to, link);
      const x1 = a.x + d1 * a.w * .46, x2 = b.x + d2 * (b.w * .46 + 4), rank = nested(link), edge = d1 < 0 ? Math.min(x1, x2) : Math.max(x1, x2);
      const out = rank === null ? swing(Math.abs(y2 - y1), back ? .36 : .17) + (back ? 26 : 12) : 16 + rank * 30, from1 = rank === null ? x1 : edge, from2 = rank === null ? x2 : edge;
      for (let strand = -3; strand <= 3; strand += 1) { const g = strand * (rank === null ? 6 : 3 + rank); add([x1, y1, from1 + d1 * (out + g), y1 + g * .35, from2 + d2 * (out + g), y2 + g * .35, x2, y2], !strand); }
      continue;
    }
    if (wide && (from ?? to) === "outside" && (link.from === "chat" || link.to === "chat")) {
      // Over the parts beside it and down into the relay, so that it crosses none of the lines at the side.
      const relay = link.from === "chat" ? b : a, back = link.tone === "back", top = relay.y - relay.h / 2 - 3, high = Math.max(chat.y - chat.h * .34, Math.min(chat.y, top - 46)) + (back ? 13 : 0), x = relay.x + (back ? -13 : 13), start = chat.x + 2;
      for (let strand = -2; strand <= 2; strand += 1) {
        const g = strand * 2.4, there: Curve = [start, high, start + (x - start) * .5, high + g, x + g, high + g, x, top];
        add(back ? [there[6], there[7], there[4], there[5], there[2], there[3], there[0], there[1]] : there, !strand);
      }
      continue;
    }
    const dx = b.x - a.x, dy = b.y - a.y, flat = from !== null && from === to && from === front;
    const cut = ({ w, h }: Spot) => (w ? Math.min(.47, Math.abs(w * (flat ? .53 : .41) / (dx || .01)), Math.abs(h * (flat ? .55 : .43) / (dy || .01))) : 0);
    const s = cut(a), e = cut(b) + .02, x1 = a.x + dx * s, y1 = a.y + dy * s, x2 = b.x - dx * e, y2 = b.y - dy * e, nx = -(y2 - y1), ny = x2 - x1, long = Math.hypot(nx, ny) || 1, open = Math.min(5, long * .05);
    if (long > 34) for (const strand of [-2, -1, 1, 2]) { const ox = nx / long * strand * open, oy = ny / long * strand * open; add([x1, y1, x1 + (x2 - x1) * .33 + ox, y1 + (y2 - y1) * .33 + oy, x1 + (x2 - x1) * .67 + ox, y1 + (y2 - y1) * .67 + oy, x2, y2], false); }
    const half = y1 + (y2 - y1) * .5;
    add(Math.abs(dy) < Math.abs(dx) * .75 ? [x1, y1, x1 + (x2 - x1) / 3, y1 + (y2 - y1) / 3, x2 - (x2 - x1) / 3, y2 - (y2 - y1) / 3, x2, y2] : [x1, y1, x1, half, x2, half, x2, y2], true);
  }
  return strokes;
}

/** Of a bundle that opens and closes along its way: the hairlines on a plate and in a bar. */
export function hairlines(width: number, height: number, count: number, amp: number, shift = 0): readonly Readonly<{ d: string; opacity: number }>[] {
  return Array.from({ length: count }, (_, index) => {
    const off = index - (count - 1) / 2;
    let d = "";
    for (let step = 0; step <= 48; step += 1) {
      const t = step / 48, open = .5 + .5 * Math.sin(Math.PI * (t * 1.7 + .12 + shift)) ** 2;
      d += `${d ? "L" : "M"}${(t * width).toFixed(1)} ${(height / 2 + off * amp * open + Math.sin(t * Math.PI * 2.3 + .5 + shift * 4) * amp * 1.2 + Math.sin(t * Math.PI * 1.1 + index * .16) * amp * .5).toFixed(1)}`;
    }
    return { d, opacity: Number((1 - Math.abs(off) * (.9 / count)).toFixed(2)) };
  });
}
