import { memo } from "react";
import { cn } from "@/lib/utils";
import { Picture } from "@/ui/theme-views/Picture";

const pt = (x: number, y: number) => `${x.toFixed(1)} ${y.toFixed(1)}`;

function poly(sides: number, cx: number, cy: number, radius: number, angle: number): string {
  const parts: string[] = [];
  for (let k = 0; k < sides; k += 1) {
    const a = angle + (k * 2 * Math.PI) / sides;
    parts.push(pt(cx + radius * Math.cos(a), cy + radius * Math.sin(a)));
  }
  return `M${parts.join("L")}Z`;
}

const COVER_PATHS: readonly ((k: number) => string)[] = [
  // Observatory
  (k) => {
    const r = 26 + k * 9.5;
    return `M${pt(270 - r, 262)}A${r} ${(r * (1.02 - k * 0.004)).toFixed(1)} 0 0 1 ${pt(270 + r, 262)}`;
  },
  // Relay
  (k) => {
    const t = k / 27;
    return `M-10 ${(60 + t * 150).toFixed(1)}C110 ${(250 - t * 230).toFixed(1)} 210 ${(10 + t * 210).toFixed(1)} 300 ${(128 + t * 10).toFixed(1)}S380 ${(90 + t * 70).toFixed(1)} 420 ${(70 + t * 110).toFixed(1)}`;
  },
  // Sail
  (k) => {
    const t = k / 27;
    const x = 262 - t * 150;
    const y = 16 + t * 30;
    return `M${pt(x, y)}L${pt(330 + t * 56, 226 - t * 14)}L${pt(196 - t * 190, 226 + t * 34)}Z`;
  },
  // Forest
  (k) => {
    const y = -70 + k * 15;
    const a = 62 + k * 1.2;
    return `M-20 ${y + a}L${pt(90, y + 8)}L170 ${y + a}L${pt(262, y - 18)}L354 ${y + a}L${pt(430, y + 14)}`;
  },
  // Skyline
  (k) => poly(4, 272, 132, 176 * Math.pow(0.918, k), 0.785 + k * 0.06),
  // Peaks
  (k) => {
    const t = k / 27;
    return `M-10 ${(236 - t * 70).toFixed(1)}L${pt(86, 150 - t * 64)}L${pt(150, 196 - t * 92)}L${pt(256, 60 + t * 8)}L${pt(330, 150 - t * 52)}L420 ${(110 - t * 66).toFixed(1)}`;
  },
];

/**
 * Obsidian Deco line-figure covers corresponding one-to-one with the stored
 * cover names (Observatory, Relay, Sail, Forest, Skyline, Peaks). Draws using
 * `currentColor` so every cover follows the project's colour token cleanly.
 */
export function DecoProjectCover({ className, ...cover }: { index: number; small?: boolean; className?: string }) {
  const name = cn("lens-deco-cover-art", className);
  return <Picture kind="project" index={cover.index} className={name}><Lines {...cover} className={name} /></Picture>;
}

const Lines = memo(function Lines({ index, small = false, className }: { index: number; small?: boolean; className: string }) {
  const safeIndex = ((index % COVER_PATHS.length) + COVER_PATHS.length) % COVER_PATHS.length;
  const builder = COVER_PATHS[safeIndex];
  const step = small && (safeIndex === 0 || safeIndex === 3) ? 2 : 1;
  const count = Math.ceil(28 / step);
  const paths: { d: string; opacity: string }[] = [];
  for (let j = 0; j < count; j += 1) {
    const k = j * step;
    paths.push({
      d: builder(k),
      opacity: ((small ? 0.4 : 0.22) + 0.6 * Math.abs(Math.sin(k * 0.12 + 0.25))).toFixed(2),
    });
  }

  return (
    <svg
      className={className}
      viewBox="0 0 400 250"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <rect width="400" height="250" fill="color-mix(in srgb, currentColor 9%, var(--lens-bg-primary))" />
      {paths.map((item, idx) => (
        <path
          key={idx}
          d={item.d}
          fill="none"
          stroke="currentColor"
          strokeWidth={small ? 2.2 : 1.1}
          opacity={item.opacity}
        />
      ))}
    </svg>
  );
});
