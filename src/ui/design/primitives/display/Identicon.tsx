/**
 * Kernel-owned identicon presentation primitive (C36, surface header
 * descriptor). Pure presentation: a deterministic mark drawn from an opaque
 * seed string. No context, state, network, authority or grant. Its home is
 * the design layer; `src/plugin/presentation/identicon.tsx` re-exports it
 * unchanged for the public `@lens/plugin` door and existing importers, and
 * the host header draws descriptor avatars with it.
 *
 * Extracted verbatim from the Nexus plugin (ID-1, Threads & Agents route
 * spec): FNV-1a seed, LCG bit stream, 5x5 cell matrix mirrored around the center
 * column, hue from the hash. The same seed gives the same mark everywhere.
 * Callers own seed derivation (which identity, which override).
 *
 * The two seed-derived colours are a documented algorithmic-colour exception
 * to the token rule (C36), kept so the golden output stays byte-identical;
 * they are not a theme palette.
 */

/** FNV-1a over the seed; an empty seed reads as "?". */
export function identiconSeed(seed: string): number {
  let h = 2166136261;
  const s = seed || "?";
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h * 16777619) >>> 0;
  }
  return h;
}

export type IdenticonMark = {
  /** Filled cells as [x, y] on the 5x5 matrix, mirror included. */
  cells: readonly (readonly [number, number])[];
  /** Foreground/background, hue derived from the seed. */
  color: string;
  bg: string;
};

export function identiconMark(seed: string): IdenticonMark {
  const h = identiconSeed(seed);
  const hue = h % 360;
  let x = h >>> 0;
  // A plain `x * 1103515245` overflows the double mantissa (the product tops
  // 2^61) and rounds the low bits to zero; Math.imul is the 32-bit LCG.
  const nextBit = () => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return (x >>> 5) & 1;
  };
  const cells: (readonly [number, number])[] = [];
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 3; c++) {
      if (nextBit()) {
        cells.push([c, r]);
        if (c < 2) cells.push([4 - c, r]);
      }
    }
  }
  return {
    cells,
    color: `hsl(${hue} 60% 62%)`, // lens-style-allow: seed-derived identicon colour (C36)
    bg: `hsl(${hue} 24% 15%)`, // lens-style-allow: seed-derived identicon colour (C36)
  };
}

/**
 * The mark as a decorative SVG (always `aria-hidden`); sized by its parent or
 * the caller's class. `className` is applied as given; the kernel adds none.
 */
export function Identicon({ seed, className, tone = "identity" }: { seed: string; className?: string; tone?: "identity" | "neutral" }) {
  const mark = identiconMark(seed);
  return (
    <svg
      className={className}
      viewBox="-0.6 -0.6 6.2 6.2"
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      <rect x="-0.6" y="-0.6" width="6.2" height="6.2" rx="1.1" fill={tone === "neutral" ? "var(--lens-surface-muted)" : mark.bg} />
      <g fill={tone === "neutral" ? "var(--lens-text-secondary)" : mark.color}>
        {mark.cells.map(([cx, cy]) => (
          <rect key={`${cx}-${cy}`} x={cx} y={cy} width="1" height="1" />
        ))}
      </g>
    </svg>
  );
}
