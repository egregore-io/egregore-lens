import { amber, basket, chance, coral, cream, Bit, Lines, Move, Shade } from "./shapes";

const ring = (r: number) => `M${-r} 0a${r} ${r} 0 1 1 ${r * 2} 0a${r} ${r} 0 1 1 ${-r * 2} 0Z`;
/** A round sheet with a wavy cut. */
function wavy(r: number, waves: number, deep: number) {
  let d = "";
  for (let k = 0; k < 144; k++) { const a = k / 72 * Math.PI, m = r + deep * Math.cos(a * waves); d += `${k ? "L" : "M"}${(m * Math.cos(a)).toFixed(1)} ${(m * Math.sin(a)).toFixed(1)}`; }
  return `${d}Z`;
}
/** A round paper lamp by night, a sun of cut sheets by day. The name gives it its folds and its papers. */
export function Body({ v }: { v: number }) {
  const q = chance(v), folds = 7 + Math.floor(q() * 4), waves = 11 + Math.floor(q() * 8), [band, heart] = q() < .5 ? [coral, amber] : [amber, coral];
  const rib = (k: number) => { const y = -82 + 164 * k / folds, w = Math.sqrt(99 ** 2 - y ** 2); return [`M${(-w).toFixed(1)} ${y.toFixed(1)}Q0 ${(y + 16).toFixed(1)} ${w.toFixed(1)} ${y.toFixed(1)}`, y, w] as const; };
  const all = Array.from({ length: folds + 1 }, (_, k) => rib(k)), at = Math.floor(folds / 2), [, y0, w0] = all[at]!, [, y1, w1] = all[at + 1]!;
  return <><g className="paper-rib"><path d={ring(100)} fill="var(--paper-disc)" /><path d={`M${-w0} ${y0}Q0 ${y0 + 16} ${w0} ${y0}L${w1} ${y1}Q0 ${y1 + 16} ${-w1} ${y1}Z`} fill={band} opacity=".85" />
      <Lines d={all.map(([d]) => d).join("")} color={basket} w={1.6} o={.55} /><g transform="translate(0 2)"><Lines d={all.map(([d]) => d).join("")} color="#fff" /* lens-style-allow: lit edge */ w={1.2} o={.6} /></g>
      <Shade d="M40-92A100 100 0 1 1-60 80C20 84 84 10 40-92Z" o={.09} /><Bit d="M-50-100H50L40-76Q0-66-40-76Z" fill={basket} /><Bit d="M-50 100H50L40 84Q0 94-40 84Z" fill={basket} /></g>
    <g className="paper-ray"><path d={ring(100)} fill={amber} /><Move way="turn" t={90}><Bit d={wavy(86, waves, 5)}><path d={wavy(86, waves, 5)} fill={band === coral ? cream : band} className="paper-cut" /></Bit></Move>
      <Move way="turn" t={140}><Bit d={wavy(72, waves - 3, 4)}><path d={wavy(72, waves - 3, 4)} fill={heart} className="paper-cut" /></Bit></Move><Bit d={ring(56)}><path d={ring(56)} fill="var(--paper-disc)" className="paper-cut" /></Bit></g></>;
}
