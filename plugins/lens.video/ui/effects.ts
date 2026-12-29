import type { CSSProperties } from "react";
export const defaults = { x: 0, y: 0, scale: 100, opacity: 100, volume: 100 };
export type Key = keyof typeof defaults;
export type Effects = {
  follow?: boolean;
  track?:"Mix"|"Voice"|"Music"|"Effects"; duck?:boolean; reduceNoise?:boolean;
  groups: ("Picture" | "Sound" | "Captions")[];
  values: typeof defaults;
  keys: Partial<Record<Key, { frame: number; value: number }[]>>;
  brightness: number; contrast: number; saturation: number; filter: string;
  speed: number; crop?: string; transition: number;
  fadeIn: number; fadeOut: number; beats: number[];
  captionMode:string; caption: string; captionStart: number; captionEnd: number | null; preset: string;
};
export const emptyEffects = (): Effects => ({
  groups: [], values: { ...defaults }, keys: {}, brightness: 100, contrast: 100, saturation: 100,
  filter: "Original", speed: 1, transition: 0,
  fadeIn: 0, fadeOut: 0, beats: [], caption: "", captionStart: 0, captionEnd: null, preset: "Quiet title", captionMode:"Two lines",
});

export function valueAt(e: Effects, key: Key, f: number) {
  const points = e.keys[key];
  if (!points?.length) return e.values[key];
  const i = points.findIndex(p => p.frame >= f);
  if (i < 0) return points[points.length - 1].value;
  if (!i) return points[0].value;
  const a = points[i-1], b = points[i];
  return a.value + (b.value - a.value) * (f - a.frame) / (b.frame - a.frame);
}

export function keyAt(e: Effects, key: Key, frame: number, value?: number) {
  const points = (e.keys[key] ?? []).filter(p => p.frame !== frame);
  if (value !== undefined) points.push({ frame, value });
  return { ...e, keys: { ...e.keys, [key]: points.sort((a,b) => a.frame - b.frame) } };
}

export function cropRatioOf(crop?: string): number | null {
  if (crop === "9:16") return 9 / 16;
  if (crop === "1:1") return 1;
  if (crop === "16:9") return 16 / 9;
  return null;
}

/** Per-side crop insets (%) when an explicit crop differs from the container aspect ratio. */
export function cropInsetsPct(
  crop: string | undefined,
  containerRatio: number,
  follow?: boolean,
): { x: number; y: number } {
  if (follow || !Number.isFinite(containerRatio) || containerRatio <= 0) return { x: 0, y: 0 };
  const target = cropRatioOf(crop);
  if (!target) return { x: 0, y: 0 };
  if (containerRatio > target + 0.01) {
    return { x: ((1 - target / containerRatio) / 2) * 100, y: 0 };
  }
  if (containerRatio < target - 0.01) {
    return { x: 0, y: ((1 - containerRatio / target) / 2) * 100 };
  }
  return { x: 0, y: 0 };
}

/** Per-side horizontal inset percentage only when the crop is narrower than the container. */
export function cropInsetPct(crop: string | undefined, containerRatio: number, follow?: boolean): number {
  return cropInsetsPct(crop, containerRatio, follow).x;
}

export function evaluate(e: Effects, frame: number, duration: number) {
  const read = (key: Key) => valueAt(e, key, frame);
  const fade = (n: number, d: number) => d ? Math.min(1, Math.max(0, n / d)) : 1;
  const remaining = duration - frame - 1;
  const amount=e.transition<0?fade(frame,Math.min(8,duration)):1;
  const slide=e.transition===-2?100*(1-amount):0;
  const gain=read("volume") / 100 * fade(frame,e.fadeIn) * fade(remaining,e.fadeOut);
  const style: CSSProperties = {
    transform: `translate(${read("x")+slide}%,${read("y")}%) scale(${read("scale") / 100})`,
    opacity: read("opacity") / 100 * (e.transition>0?fade(Math.min(frame, remaining), e.transition):amount),
    filter: `brightness(${e.brightness}%) contrast(${e.contrast}%) saturate(${e.saturation}%)` +
      (e.filter === "Monochrome" ? " grayscale(1)" : e.filter === "Warm" ? " sepia(.45)" : ""),
  };
  const captionStyle: CSSProperties = e.preset === "Chapter" ? {bottom: "40%", fontSize:"6cqw",fontWeight:700} :
    e.preset === "Lower third" ? { textAlign:"left", bottom:"15%" } : {};
  const words=e.caption.trim().split(/\s+/);
  const count=(e.captionEnd ?? duration)-e.captionStart;
  const caption=e.captionMode==="Word by word" ? words[Math.floor((frame-e.captionStart)*words.length/count)] ?? "" : e.caption;
  if(e.captionMode==="Single line") Object.assign(captionStyle,{whiteSpace:"nowrap",fontSize:Math.min(3.6,135/Math.max(1,e.caption.length))+"cqw"});
  return { style, crop: e.crop, framing:{follow:!!e.follow}, dissolve:e.transition===-1?1-amount:0,
    mix:{track:e.track??"Mix",duck:!!e.duck,reduceNoise:!!e.reduceNoise,gain}, speed: e.speed, captionStyle,
    volume: !e.track||e.track==="Mix"?gain:1,
    caption: frame >= e.captionStart && frame < (e.captionEnd ?? duration) ? caption : "" };
}
