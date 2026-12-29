import { useCallback, type RefObject } from "react";
import { LineFigure, type LineSheet } from "@/ui/design/primitives/display/LineFigure";
export type Link = { from: string; to: string; many?: number; faint?: boolean; gone?: boolean; word?: string; /** Only to be seen while something travels on it. */ only?: boolean };
export type Hop = { from: string; to: string; since: number; ms: number; word: string };
/** The connectors of the Jobs page. What travels carries its word with it. */
export function Lines({ box, links, hop }: { box: RefObject<HTMLElement | null>; links: readonly Link[]; hop: Hop | null }) {
  const draw = useCallback(({ ctx, time, ink, canvas }: LineSheet) => {
    const root = box.current; if (!root) return;
    const origin = root.getBoundingClientRect(), look = getComputedStyle(canvas), ground = look.backgroundColor === "rgba(0, 0, 0, 0)" ? getComputedStyle(document.documentElement).getPropertyValue("--lens-bg-primary") : look.backgroundColor;
    const rectOf = (id: string) => root.querySelector(`[data-node="${id}"]`)?.getBoundingClientRect();
    const labels: (() => void)[] = [];
    const pill = (text: string, x: number, y: number, bright: boolean) => { ctx.font = `${bright ? 560 : 400} 13px ${look.fontFamily}`; const wide = ctx.measureText(text).width + 18; ctx.globalAlpha = bright ? 1 : .92; ctx.fillStyle = bright ? ink : ground; ctx.beginPath(); ctx.roundRect(x - wide / 2, y - 12, wide, 24, 8); ctx.fill(); ctx.fillStyle = bright ? ground : ink; ctx.globalAlpha = bright ? 1 : .62; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(text, x, y + .5); };
    links.forEach((link, index) => {
      const a = rectOf(link.from), b = rectOf(link.to); if (!a || !b || a.width < 4 || b.width < 4) return;
      const apart = Math.max(b.left - a.right, a.left - b.right), across = apart > 8;
      let x0 = (across ? (b.left >= a.left ? a.right + 2 : a.left - 2) : a.left + a.width / 2) - origin.left, x1 = (across ? (b.left >= a.left ? b.left - 2 : b.right + 2) : b.left + b.width / 2) - origin.left; const y0 = (across ? a.top + a.height / 2 : b.top > a.top ? a.bottom + 2 : a.top - 2) - origin.top;
      const y1 = (across ? b.top + b.height / 2 : b.top > a.top ? b.top - 2 : b.bottom + 2) - origin.top;
      // Two that stand over each other are joined straight, where both are.
      if (!across) { const l = Math.max(a.left, b.left), r = Math.min(a.right, b.right), wide = Math.min(a.width, b.width); if (r - l > 24) { const x = (r - l < wide - 2 ? (l + r) / 2 : (a.width <= b.width ? a.left + a.width / 2 : b.left + b.width / 2)) - origin.left; x0 = x1 = x; } }
      const long = Math.hypot(x1 - x0, y1 - y0); if (long < 5) return;
      const lean = (y1 - y0) / long, upright = (x1 - x0) / long, mx = across ? (x0 + x1) / 2 : x0, my = across ? y0 : (y0 + y1) / 2, nx = across ? (x0 + x1) / 2 : x1, ny = across ? y1 : (y0 + y1) / 2;
      const spread = Math.min(3.2, long / 26);
      const at = (u: number, off: number): [number, number] => { const q = 1 - u, sway = off * Math.sin(u * Math.PI) * (1 + .25 * Math.sin(time * .35 + index)) + Math.sin(u * 7 + time * .3 + off) * .6; return [q * q * q * x0 + 3 * q * q * u * mx + 3 * q * u * u * nx + u * u * u * x1 - sway * lean, q * q * q * y0 + 3 * q * q * u * my + 3 * q * u * u * ny + u * u * u * y1 + sway * upright]; };
      const runs = hop && !link.gone && ((hop.from === link.from && hop.to === link.to) || (hop.from === link.to && hop.to === link.from)) ? hop : null, many = link.many ?? 7; if (link.only && !runs) return;
      ctx.strokeStyle = ctx.fillStyle = ink; ctx.setLineDash(link.gone ? [2, 7] : []); ctx.lineWidth = runs ? 1.25 : .85; ctx.globalAlpha = link.gone ? .08 : runs ? .72 : link.faint ? .1 : .27;
      for (let strand = 0; strand < many; strand += 1) { ctx.beginPath(); for (let step = 0; step <= 30; step += 1) { const [x, y] = at(step / 30, (strand - (many - 1) / 2) * spread); if (step) ctx.lineTo(x, y); else ctx.moveTo(x, y); } ctx.stroke(); }
      ctx.setLineDash([]);
      const dot = (u: number, size: number, alpha: number) => { const [x, y] = at(u, 0); ctx.globalAlpha = alpha; ctx.beginPath(); ctx.arc(x, y, size, 0, 7); ctx.fill(); };
      if (runs) {
        const part = Math.min(1, (performance.now() - runs.since) / runs.ms), eased = part * part * (3 - 2 * part), back = runs.from !== link.from, seat = (u: number) => (back ? 1 - u : u);
        for (let tail = 3; tail >= 0; tail -= 1) { const u = eased - tail * .07; if (u >= 0) dot(seat(u), tail ? 3.2 - tail * .55 : 4.4, tail ? .7 - tail * .17 : 1); }
        const [x, y] = at(seat(Math.max(.2, Math.min(.72, eased))), 0); if (runs.word && long > 88) labels.push(() => pill(runs.word, x, y, true));
      } else if (!link.faint && !link.gone) dot((time * .06 + index * .37) % 1, 1.8, .5);
      if (link.word && Math.abs(x1 - x0) > 30 + link.word.length * 7 && !link.gone) { const [x, y] = at(.5, 0); if (!runs) labels.unshift(() => pill(link.word!, x, y, false)); }
    });
    labels.forEach(draw => draw()); ctx.globalAlpha = 1;
  }, [box, links, hop]);
  return <LineFigure draw={draw} follows className="kb-strands kb-draw-lines" />;
}
