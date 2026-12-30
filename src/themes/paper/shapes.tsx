import { createContext, useContext, useId, type CSSProperties, type ReactNode } from "react";

/** Everything is cut on a sheet of 1050 x 440. A large picture shows more sky and more land to the left. */
export const Large = createContext(false);
/** Steady chance: the same seed gives the same numbers. */
export const chance = (seed: number) => () => {
  let s = seed = Math.imul(seed ^ seed >>> 15, 2246822519) + 0x6d2b79f5 | 0;
  return ((s ^= s >>> 13) >>> 0) / 4294967296;
};
const paint = (name: string) => `var(--paper-${name})`;
export const [coral, amber, blue, cream, cloudy, lamp, basket] = ["coral", "amber", "blue", "cream", "cloud", "window", "basket"].map(paint) as [string, string, string, string, string, string, string];
export const hill = (i: number) => paint(`hill-${i}`);
const n1 = (n: number) => n.toFixed(1);

type Way = "slide" | "hang" | "lean" | "rock" | "drift" | "flap" | "lit" | "turn" | "veer" | "beam";
export function Move({ way, t, late = 0, by, children }: { way: Way; /** Seconds from one side to the other. */ t: number; late?: number; by?: number; children: ReactNode }) {
  return <g className={`paper-move paper-${way}`} style={{ "--t": `${t * 2}s`, "--d": `${-late}s`, "--by": `${by}px` } as CSSProperties}>{children}</g>;
}
export const At = ({ x, y, s, children }: { x: number; y: number; s?: number; children: ReactNode }) => <g transform={`translate(${x} ${y})${s ? ` scale(${s})` : ""}`}>{children}</g>;

/** A soft shadow without a filter: wide faint strokes around the edge, how far out and how strong. */
const FEW = [[1.9, .065], [1.15, .145], [.5, .2]] as const, MANY = [[2.6, .012], [2.1, .02], [1.7, .04], [1.3, .065], [.95, .09], [.6, .12], [.25, .12]] as const;
function Shadow({ d, soft, sheet }: { d: string; soft: number; sheet?: boolean }) {
  return <g className={sheet ? "paper-shadow paper-shadow-sheet" : "paper-shadow"}>{(useContext(Large) ? MANY : FEW).map(([far, strength], i, all) =>
    <path key={i} d={d} strokeWidth={far * 2 * soft} strokeOpacity={strength} {...(!sheet && i === all.length - 1 && { fill: "var(--paper-shade)", fillOpacity: .5 })} />)}</g>;
}
/** A large sheet: its shadow, its face and the lit edge of the cut. */
export const Sheet = ({ d, fill, hole }: { d: string; fill: string; hole?: boolean }) => <><Shadow d={d} soft={8} sheet /><path d={d} fill={fill} className="paper-cut" fillRule={hole ? "evenodd" : undefined} /></>;
/** A small piece. `d` is its outline, for the shadow; without children it is also its face. `s`: how much it is scaled. */
export const Bit = ({ d, fill, s = 1, children }: { d: string; fill?: string; s?: number; children?: ReactNode }) => <><Shadow d={d} soft={3.5 / s} />{fill && <path d={d} fill={fill} />}{children}</>;
/** The side of a fold that lies away from the light. */
export const Shade = ({ d, o = .1 }: { d: string; o?: number }) => <path d={d} opacity={o} />;
export const Lines = ({ d, w, o, color }: { d: string; w?: number; o?: number; color?: string }) => <path d={d} className="paper-line" style={{ strokeWidth: w, opacity: o, stroke: color }} />;

/* ---- Land, sea and sky ---- */
function ridge(from: number, seed: number, y: number, a: number, w: number) {
  const r = chance(seed), p = [r() * 6, r() * 6, r() * 6] as const;
  let d = `M${from} 520`;
  for (let x = from; x <= 1110; x += 15) d += `L${x} ${n1(y - a * (Math.sin(x * .0052 * w + p[0]) * .6 + Math.sin(x * .0127 * w + p[1]) * .3 + Math.sin(x * .031 * w + p[2]) * .12))}`;
  return `${d}V520Z`;
}
export const Hill = ({ i, seed, y, a }: { i: number; seed: number; y: number; a: number }) => <Move way="slide" t={16 + i * 4} late={i * 5} by={3 + i * 1.5}>
  <Sheet d={ridge(useContext(Large) ? -420 : -150, seed, y, a, .8 + i * .2)} fill={hill(i)} /></Move>;
/** A round hill with its top where it is wanted. */
export const mound = (x: number, y: number, w: number) => `M${x - w} 520C${x - w * .5} 520 ${x - w * .4} ${y} ${x} ${y}S${x + w * .5} 520 ${x + w} 520Z`;
export function Wave({ i, y }: { i: number; y: number }) {
  const from = useContext(Large) ? -456 : -204;
  let d = `M${from} 520V${y}`;
  for (let x = from; x < 1160; x += 84) d += `q21-${26 - i * 2} 42-8t42 8`;
  return <Move way="slide" t={9 + i * 2} late={i * 2.5} by={i % 2 ? 16 : -16}><Sheet d={`${d}V520Z`} fill={paint(`sea-${i}`)} /></Move>;
}
export function Disc({ x, y, r }: { x: number; y: number; r: number }) {
  const id = useId();
  const round = `M${x - r} ${y}a${r} ${r} 0 1 1 ${r * 2} 0a${r} ${r} 0 1 1 ${-r * 2} 0Z`;
  return <><radialGradient id={id}><stop stopColor="var(--paper-glow)" /><stop offset=".5" stopColor="var(--paper-halo)" /><stop offset="1" stopColor="var(--paper-halo)" stopOpacity="0" /></radialGradient>
    <circle cx={x} cy={y} r={r * 3.2} fill={`url(#${id})`} /><Bit d={round}><path d={round} fill="var(--paper-disc)" className="paper-cut" /></Bit></>;
}
const CLOUD = "M-78 24A24 24 0 0 1-60-16A34 34 0 0 1-4-32A30 30 0 0 1 48-16A21 21 0 0 1 76 24Z";
/** Hangs on two threads, unless it is loose. */
export function Cloud({ x, y, s, i = 0, loose, fill = cloudy }: { x: number; y: number; s: number; i?: number; loose?: boolean; fill?: string }) {
  const top = useContext(Large) ? -260 : -60;
  return <At x={x} y={top}><Move way="hang" t={9 + i * 2} late={i * 3}>{!loose && <Lines d={`M${-26 * s} ${y - top - 20 * s}V0M${30 * s} ${y - top - 20 * s}V0`} />}
    <At x={0} y={y - top} s={s}><Bit d={CLOUD} s={s}><path d={CLOUD} fill={fill} className="paper-cut" /></Bit></At></Move></At>;
}

/* ---- What stands on it ---- */
const outline = (points: readonly number[], x: number, y: number, s: number) => {
  let d = "";
  for (let i = 0; i < points.length; i += 2) d += `${i ? "L" : "M"}${n1(x + points[i]! * s)} ${n1(y + points[i + 1]! * s)}`;
  return `${d}Z`;
};
const PINE = [0, -130, 30, -82, 16, -82, 44, -38, 22, -38, 56, 10, 6, 10, 6, 34, -6, 34, -6, 10, -56, 10, -22, -38, -44, -38, -16, -82, -30, -82], HALF = [0, -130, 30, -82, 16, -82, 44, -38, 22, -38, 56, 10, 0, 10];
/** Trees of one paper, as [x, y, size]. They lean together. */
export function Pines({ at, fill, late = 0 }: { at: readonly (readonly [number, number, number])[]; fill: string; late?: number }) {
  const foot = Math.max(...at.map(([, y, s]) => y + 30 * s)), cut = (points: readonly number[]) => at.map(([x, y, s]) => outline(points, x, y - foot, s)).join("");
  return <At x={0} y={foot}><Move way="lean" t={9 + late % 4} late={late}><Bit d={cut(PINE)} fill={fill} /><Shade d={cut(HALF)} /></Move></At>;
}
export const House = ({ x, y, s, roof, door }: { x: number; y: number; s: number; roof: string; door: string }) => <At x={x} y={y} s={s}><Bit s={s} d="M-40-38L0-74L40-38H30V0H-30V-38Z">
  <path d="M-30 0V-40H30V0Z" fill={cream} /><path d="M-40-38L0-74L40-38Z" fill={roof} /><path d="M-18-27h13v14h-13Z" fill={lamp} /><path d="M6-27h13V0H6Z" fill={door} /></Bit></At>;
export const Boat = ({ x, y, s, hull = coral, late = 1 }: { x: number; y: number; s: number; hull?: string; late?: number }) => <At x={x} y={y + 40 * s} s={s}><Move way="rock" t={7} late={late}><g transform="translate(0 -40)">
  <Bit s={s} d="M0-92L-52-9L-116-10L-70 48H70L116-10L52-9Z"><path d="M0-92L-58 0H0Z" fill="var(--paper-sail)" /><path d="M0-92L58 0H0Z" fill="var(--paper-sail-far)" />
    <path d="M-116-10L-58 0H58L116-10L70 48H-70Z" fill={hull} /><path d="M-116-10L-58 0H0V48H-70Z" fill="#fff" /* lens-style-allow: light on paper */ opacity=".2" /></Bit></g></Move></At>;
/** A folded bird on a thread. */
export function Crane({ x, y, s, i, fill = "#fff" /* lens-style-allow: white paper */ }: { x: number; y: number; s: number; i: number; fill?: string }) {
  return <At x={x} y={y} s={s}><Move way="drift" t={9 + i * 2} late={i * 2.7}><Lines d="M0-12V-620" w={1 / s} o={.35} />
    <Bit s={s} fill={fill} d="M-16 6L-112-26L-96-52L-52-22L-20 0ZM16 4L104-60L62-6ZM-22 10L22 2L4 40ZM-24 8L-10-104L26 4Z" /><Shade d="M-22 10L4 40L-8 4Z" o={.12} />
    <Move way="flap" t={5 + i} late={i * 1.3}><path d="M-24 8L-10-104L26 4Z" fill={fill} /><Shade d="M-10-104L26 4L2 6Z" o={.11} /></Move></Move></At>;
}
export const Balloon = ({ x, y, s, i, a = coral, b = amber }: { x: number; y: number; s: number; i: number; a?: string; b?: string }) => <At x={x} y={y} s={s}><Move way="drift" t={12 + i * 3} late={i * 4}>
  <Bit s={s} fill={a} d="M0-110C-70-110-92-50-76-8C-64 24-34 46-22 66H22C34 46 64 24 76-8C92-50 70-110 0-110Z"><path d="M0-110C-32-104-44-50-36-8C-30 24-16 46-10 66H10C16 46 30 24 36-8C44-50 32-104 0-110Z" fill={b} />
    <path d="M0-110C-10-100-14-50-11-8C-9 26-5 46-3 66H3C5 46 9 26 11-8C14-50 10-100 0-110Z" fill={a} /><Shade d="M0-110C70-110 92-50 76-8C64 24 34 46 22 66H12C40 20 60-60 0-110Z" /></Bit>
  <Lines d="M-20 66L-13 92M20 66L13 92" w={1.8} o={1} /><Bit s={s} fill={basket} d="M-16 92H16L12 114H-12Z" /></Move></At>;

/** A street of houses with lit windows, from one side to the other; `from` leaves the left of it open. */
export function Street({ i, y, seed, from = -20 }: { i: number; y: number; seed: number; from?: number }) {
  const q = chance(seed);
  let x = from, walls = "", lit = "", winking = "";
  while (x < 1070) {
    const w = 48 + q() * 56, h = Math.round(60 + q() * (170 - i * 24)), left = Math.round(x), wide = Math.round(w), p = chance(seed + x | 0);
    walls += `M${left} 520V${y - h}h${wide}V520Z`;
    for (let a = 0; a < Math.floor((wide - 12) / 18); a++) for (let b = 0; b < Math.floor((h - 20) / 24); b++) if (p() > .42) {
      const pane = `M${left + 10 + a * 18} ${y - h + 14 + b * 24}h9v13h-9Z`;
      if (b % 4 === 1 && a === 0) { winking += pane; p(); p(); } else lit += pane;
    }
    x += w + (q() > .7 ? 14 : 0);
  }
  return <><Shadow d={walls} soft={8} sheet /><path d={walls} fill={hill(i + 1)} className="paper-cut" style={{ stroke: "var(--paper-edge-faint)" }} /><path d={lit} fill={lamp} /><Move way="lit" t={7 + i * 2} late={i * 5 + 3}><path d={winking} fill={lamp} /></Move></>;
}
/** Three sheets with a hole, one behind the other. */
export function Frames() {
  return <>{[0, 1, 2].map((i) => {
    const q = chance(21 + i * 9), p = [q() * 6, q() * 6, q() * 6] as const, bend = (v: number, by: number) => Math.sign(v) * Math.abs(v) ** by;
    let d = "M-40-40H1090V480H-40Z";
    for (let k = 0; k <= 72; k++) {
      const a = k / 72 * Math.PI * 2, m = 1 + .075 * (Math.sin(a * 3 + p[0]) * .5 + Math.sin(a * 5 + p[1]) * .33 + Math.sin(a * 2 + p[2]) * .4);
      d += `${k ? "L" : "M"}${n1(525 + bend(Math.cos(a), .62) * (448 + i * 46) * m)} ${n1(222 + bend(Math.sin(a), .72) * (178 + i * 24) * m)}`;
    }
    return <Move key={i} way="slide" t={19 + i * 3} late={i * 4} by={-2 - i}><Sheet d={`${d}Z`} fill={paint(`frame-${i}`)} hole /></Move>;
  })}</>;
}
