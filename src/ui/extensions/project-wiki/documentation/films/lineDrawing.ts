import type { Sheet } from "./FilmSheet";
import { PLACES, type Hooks, type Outcome, type Tool } from "./messageLine";

const LINES = 46, STEP = 6, MIDDLE = .57, BROAD = .115;
/** What eases: how far each tool stands on each place, where the message is, and whether one is on its way. */
export const LINE_AT_REST: Readonly<Record<string, number>> = Object.fromEntries([["message", 0], ["travels", 0], ...PLACES.flatMap((_, at) => (["look", "change", "stop", "ask", "crash"] as const).map(tool => [tool + at, 0] as const))]);
export const lineWith = (hooks: Hooks): Record<string, number> => Object.fromEntries(Object.keys(LINE_AT_REST).filter(name => name !== "message" && name !== "travels").map(name => [name, hooks[Number(name.slice(-1))]?.tool === name.slice(0, -1) ? 1 : 0]));

/** The line of one message, made of strands. What stands on it pulls it up, and what stops it lets it fray. */
export function drawLine({ g, width, height, inks }: Sheet, now: Readonly<Record<string, number>>, hooks: Hooks, chosen: number | null, { cut, cutBy }: Pick<Outcome, "cut" | "cutBy">) {
  const frayed = cutBy === "crash" && cut === 2 ? inks.warn : inks.bad, mixed = new Map<string, string>();
  const mix = (colour: string, share: number) => {
    const tenth = Math.round(Math.max(0, Math.min(1, share)) * 10), name = colour + tenth;
    if (!mixed.has(name)) mixed.set(name, `color-mix(in srgb, ${colour} ${tenth * 10}%, ${inks.line})`);
    return mixed.get(name)!;
  };
  // What is the same for all strands is worked out once for each step along the line.
  const steps = Array.from({ length: Math.ceil(width / STEP) + 1 }, (_, step) => {
    const x = step * STEP, u = x / width, twist = Math.PI * (u * 2.7 + .15);
    let look = 0, pull = 0, ask = 0, change = 0;
    PLACES.forEach(({ at: along }, at) => {
      const far = u - along, near = Math.exp(-((far / .027) ** 2));
      look += near * now[`look${at}`] * .2;
      pull += near * (now[`change${at}`] * .2 + (now[`stop${at}`] + now[`ask${at}`]) * .15);
      if (near > .05) ask = Math.max(ask, near * now[`ask${at}`]);
      if (far > 0) change += now[`change${at}`] * .02;
    });
    const torn = cut === undefined ? 0 : Math.max(0, u - PLACES[cut].at);
    return {
      x, u, twist, look, pull, change, torn, broad: height * BROAD * Math.cos(twist) * (1 + .25 * Math.sin(u * 7)), middle: height * MIDDLE + Math.sin(u * 5.2 + .4) * height * .035,
      bright: (torn ? Math.max(.04, 1 - torn * 4.5) : 1) + Math.exp(-(((u - now.message) / .035) ** 2)) * now.travels * 2.6, edge: Math.max(0, Math.min(1, u * 14 + .02, (1 - u) * 14 + .02)),
      ink: torn ? mix(frayed, 1 - torn * 7) : ask > .01 ? mix(inks.warn, ask) : inks.line,
    };
  });
  g.lineWidth = .8;
  for (let line = 0; line < LINES; line += 1) {
    const v = line / (LINES - 1) * 2 - 1;
    let alpha = -1, colour = "", beforeX = 0, beforeY = 0;
    const finish = () => { if (alpha > .012) { g.globalAlpha = alpha; g.strokeStyle = colour; g.stroke(); } };
    for (const { x, u, twist, look, pull, change, torn, broad, middle, bright, edge, ink } of steps) {
      const lift = (v < -.3 ? look * v : 0) - pull * (1 - v * .5) + (change ? change * Math.sin(v * 3 + u * 16) : 0) + (torn ? torn * v * v * v * .9 + Math.sin(v * 21) * torn * .16 : 0);
      const y = middle + v * broad + lift * height, seen = Math.round(Math.min(1, (.13 + .42 * Math.abs(Math.sin(twist + v * .9))) * bright * edge) * 25) / 25;
      // As long as a strand looks the same it is one stroke.
      if (x > 0) {
        if (seen !== alpha || ink !== colour) { finish(); alpha = seen; colour = ink; g.beginPath(); g.moveTo(beforeX, beforeY); }
        g.lineTo(x, y);
      }
      beforeX = x; beforeY = y;
    }
    finish();
  }
  PLACES.forEach(({ at: along }, at) => {
    const x = width * along, of = (tool: Tool) => now[tool + at], there = of("look") + of("change") + of("stop") + of("ask"), tool = hooks[at]?.tool;
    if (of("crash") > .02) {
      g.globalAlpha = of("crash"); g.strokeStyle = inks.ink; g.lineWidth = 1.8;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, height * .86); g.stroke();
    }
    if (there < .02) return;
    const y = height * MIDDLE - (of("look") * .17 + of("change") * .27 + (of("stop") + of("ask")) * .21) * height * there - 6;
    g.globalAlpha = Math.min(1, there); g.strokeStyle = tool === "stop" ? inks.bad : tool === "ask" ? inks.warn : inks.ink; g.lineWidth = chosen === at ? 2.2 : 1.4;
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, y); g.arc(x - 8, y, 8, 0, Math.PI * .95); g.stroke();
  });
  g.globalAlpha = 1;
}
