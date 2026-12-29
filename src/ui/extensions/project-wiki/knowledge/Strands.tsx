import { useCallback, type RefObject } from "react";
import { LineFigure, type LineSheet } from "@/ui/design/primitives/display/LineFigure";

/** From one part to another, both named by their `data-node`. `many`: how many strands; a way that is used has more than one that is only there. */
export type Link = Readonly<{ from: string; to: string; many?: number; faint?: boolean }>;
/** Something on its way: the link lights up and its dots run from `from` to `to`. */
export type Hop = Readonly<{ from: string; to: string; since: number; ms: number }>;

/** The connectors of the Jobs page: a bundle of fine strands from part to part, with dots for what travels. */
export function Strands({ box, links, hop }: { box: RefObject<HTMLElement | null>; links: readonly Link[]; hop: Hop | null }) {
  const draw = useCallback(({ ctx, time, ink }: LineSheet) => {
    const root = box.current;
    if (!root) return;
    const origin = root.getBoundingClientRect();
    const rectOf = (id: string) => root.querySelector(`[data-node="${id}"]`)?.getBoundingClientRect();
    ctx.strokeStyle = ctx.fillStyle = ink;
    links.forEach((link, index) => {
      const a = rectOf(link.from), b = rectOf(link.to);
      if (!a || !b || !a.width || !b.width) return;
      const across = Math.abs(b.left + b.width / 2 - a.left - a.width / 2) > Math.abs(b.top + b.height / 2 - a.top - a.height / 2) * .6;
      const x0 = (across ? (b.left >= a.left ? a.right + 3 : a.left - 3) : a.left + a.width / 2) - origin.left, y0 = (across ? a.top + a.height / 2 : b.top > a.top ? a.bottom + 3 : a.top - 3) - origin.top;
      const x1 = (across ? (b.left >= a.left ? b.left - 3 : b.right + 3) : b.left + b.width / 2) - origin.left, y1 = (across ? b.top + b.height / 2 : b.top > a.top ? b.top - 3 : b.bottom + 3) - origin.top;
      const mx = across ? (x0 + x1) / 2 : x0, my = across ? y0 : (y0 + y1) / 2, nx = across ? (x0 + x1) / 2 : x1, ny = across ? y1 : (y0 + y1) / 2;
      const runs = hop && ((hop.from === link.from && hop.to === link.to) || (hop.from === link.to && hop.to === link.from)) ? hop : null;
      // The strands lie beside each other across the way they go, also where it is steep.
      const long = Math.hypot(x1 - x0, y1 - y0) || 1, lean = (y1 - y0) / long, upright = (x1 - x0) / long;
      const at = (u: number, offset: number): [number, number] => {
        const q = 1 - u, sway = offset * Math.sin(u * Math.PI) * (1 + .25 * Math.sin(time * .35 + index)) + Math.sin(u * 7 + time * .3 + offset) * .8;
        const x = q * q * q * x0 + 3 * q * q * u * mx + 3 * q * u * u * nx + u * u * u * x1, y = q * q * q * y0 + 3 * q * q * u * my + 3 * q * u * u * ny + u * u * u * y1;
        return [x - sway * lean, y + sway * upright];
      };
      const many = link.many ?? 7;
      ctx.lineWidth = runs ? 1.25 : .85;
      ctx.globalAlpha = link.faint && !runs ? .13 : runs ? .72 : .27;
      for (let strand = 0; strand < many; strand += 1) {
        ctx.beginPath();
        for (let step = 0; step <= 36; step += 1) { const [x, y] = at(step / 36, (strand - (many - 1) / 2) * 3.2); if (step) ctx.lineTo(x, y); else ctx.moveTo(x, y); }
        ctx.stroke();
      }
      const dot = (u: number, size: number, alpha: number) => { const [x, y] = at(u, 0); ctx.globalAlpha = alpha; ctx.beginPath(); ctx.arc(x, y, size, 0, Math.PI * 2); ctx.fill(); };
      if (runs) {
        const part = Math.min(1, (performance.now() - runs.since) / runs.ms), eased = part * part * (3 - 2 * part), back = runs.from !== link.from;
        for (let tail = 0; tail < 4; tail += 1) { const u = eased * 1.12 - tail * .085; if (u >= 0 && u <= 1) dot(back ? 1 - u : u, tail ? 3.2 - tail * .55 : 4.2, tail ? .75 - tail * .17 : 1); }
      } else if (!link.faint) for (let one = 0; one < 2; one += 1) dot((time * .05 + one / 2 + index * .37) % 1, 1.8, .5);
    });
    ctx.globalAlpha = 1;
  }, [box, links, hop]);
  return <LineFigure draw={draw} follows className="kb-strands" />;
}
