import type { CSSProperties, ReactNode } from "react";

/** A colour of the place, named in pictures.css for night and morning. */
export const ink = (name: string) => `var(--sl-${name})`;
/** The colour of a cover, let into its darkest one. */
export const toned = (share: number) => `color-mix(in srgb, ${ink("tint")} ${share}%, ${ink("ink")})`;

type Movement = "twinkle" | "glint" | "drift" | "water" | "sway" | "breathe" | "turn" | "fly" | "flicker";
/** Lets a part move: which way, seconds for one round, how far into the round it begins, and what the movement needs besides. */
export function moves(kind: Movement, seconds: number, into = 0, more: Record<string, string | number> = {}): { className: string; style: CSSProperties } {
  const own = Object.fromEntries(Object.entries(more).map(([name, value]) => [name === "at" ? "transformOrigin" : `--sl-${name}`, value]));
  return { className: `sl-${kind}`, style: { ...own, "--sl-t": `${seconds}s`, "--sl-d": `${-seconds * into}s` } as CSSProperties };
}

export const times = <T,>(count: number, make: (at: number) => T): T[] => Array.from({ length: count }, (_, at) => make(at));
/** Makes a drawing once, however many pictures show it. */
export function kept<K, T>(make: (key: K) => T): (key: K) => T {
  const all = new Map<K, T>();
  return (key) => { if (!all.has(key)) all.set(key, make(key)); return all.get(key)!; };
}

export type Three = readonly [number, number, number];
export const six = (text: string): Three[] => (text.match(/.{6}/g) ?? []).map((part) => [0, 2, 4].map((at) => parseInt(part.slice(at, at + 2), 36)) as unknown as Three);
/** An outline from outlines.ts, closed below at `floor`. */
export function ridge(text: string, from: number, step: number, floor: number): string {
  const [first, letters] = text.split(" ") as [string, string];
  let y = Number(first), d = `M${from} ${floor}V${y}`;
  for (const letter of letters) d += `l${step} ${letter.charCodeAt(0) - 109}`, y += letter.charCodeAt(0) - 109;
  return `${d}V${floor}Z`;
}
/** Many trees of one shape as one path. */
export function trees(at: readonly Three[], shape: readonly number[]): string {
  return at.map(([x, y, percent]) => `M${x} ${y}l${shape.map((v) => +(v * percent / 100).toFixed(2)).join(" ")}z`).join("");
}
export const box = (x: number, y: number, width: number, height: number) => `M${+x.toFixed(1)} ${+y.toFixed(1)}h${+width.toFixed(1)}v${height}h${-width.toFixed(1)}z`;
const disc = (x: number, y: number, r: number) => `M${+(x - r).toFixed(1)} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;

export type Star = readonly [x: number, y: number, r: number, bright: number];
/** The number for size and brightness in outlines.ts. */
export const star = ([x, y, both]: Three): Star => [x, y, Math.floor(both / 20) / 10, both % 20 / 10];
const LEVELS = [0.4, 0.6, 0.85];
/** Stars by how bright they are; every sixth belongs to one of four groups that twinkle. */
export function starPaths(stars: readonly Star[]): { still: string[]; twinkling: string[] } {
  const still = ["", "", ""], twinkling = ["", "", "", ""];
  stars.forEach(([x, y, r, bright], at) => {
    const d = disc(x, y, +r.toFixed(2));
    if (at % 6 === 0) twinkling[at / 6 % 4] += d; else still[bright <= 0.5 ? 0 : bright <= 0.72 ? 1 : 2] += d;
  });
  return { still, twinkling };
}
export const Stars = ({ of: { still, twinkling }, share = 1 }: { of: ReturnType<typeof starPaths>; share?: number }) => <g className="sl-night" fill={ink("star")}>
  {still.map((d, at) => <path key={at} d={d} opacity={LEVELS[at]! * share}/>)}
  {twinkling.map((d, at) => <path key={at + 3} d={d} fillOpacity={0.7 * share} {...moves("twinkle", 2.9 + at * 0.9, at * 0.27)}/>)}
</g>;
/** Large stars with four points, each in its own time. */
export const Glints = ({ d, fill, opacity }: { d: readonly string[]; fill: string; opacity?: number }) => <g className="sl-night" fill={fill} opacity={opacity}>
  {d.map((one, at) => <path key={one} d={one} {...moves("glint", 4.4 + at * 0.9, at * 0.43)}/>)}
</g>;

/** One of three equal shares, so that light on water or clouds do not move as one. */
export const third = <T,>(all: readonly T[], which: number) => all.filter((_, at) => at % 3 === which);
export const Water = ({ d, ...paint }: { d: readonly string[]; fill?: string; stroke?: string; opacity: number }) => <g {...paint}>
  {[0, 1, 2].map((at) => <path key={at} d={third(d, at).join("")} {...moves("water", 4.2 + at * 0.8, at / 3)}/>)}
</g>;

type Stops = readonly (readonly [offset: number, colour: string, opacity?: number | string])[];
export const stops = (all: Stops) => all.map(([offset, stopColor, stopOpacity]) => <stop key={offset} offset={offset} style={{ stopColor, stopOpacity }}/>);
/** The sky keeps its colours at other heights by night than in the morning. */
export const Sky = ({ id, night, day, width, height }: { id: string; night: Stops; day: Stops; width: number; height: number }) => <>
  <linearGradient id={`${id}n`} x2="0" y2="1">{stops(night)}</linearGradient><linearGradient id={`${id}d`} x2="0" y2="1">{stops(day)}</linearGradient>
  {["night", "day"].map((side) => <rect key={side} className={`sl-${side}`} width={width} height={height} fill={`url(#${id}${side[0]})`}/>)}
</>;
export const Canvas = ({ view, children }: { view: string; children: ReactNode }) => <svg viewBox={view} preserveAspectRatio="xMidYMid slice" aria-hidden="true">{children}</svg>;
